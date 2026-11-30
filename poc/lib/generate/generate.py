#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# dependencies = [
#   "numpy==2.3.4",
#   "pyarrow==22.0.0",
# ]
# ///
"""Deterministic synthetic data for Hapsu PoC 1-3: `events` and `identity_edges` rows in the
canonical schema, as the ingest Worker and Basin Pipelines would have written them.

  generate.py --rows 1000000 --users 20000 --out poc/.state/gen-1m      # generate
  generate.py --validate poc/.state/gen-1m                              # check files vs schema
  generate.py --profile poc/.state/gen-1m                               # bytes/row per protocol

Columns, types, required flags and enum values come from packages/schema/tables/*.json at
runtime. Output is Parquet, one directory per day(__ingest_ts), plus ground_truth.json computed
during generation. Definitions of every ground-truth number are in README.md next to this file.
"""

from __future__ import annotations

import argparse
import datetime as dt
import hashlib
import json
import multiprocessing as mp
import os
import shutil
import sys
import time
from collections import defaultdict
from concurrent.futures import ProcessPoolExecutor
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any

import numpy as np
import pyarrow as pa
import pyarrow.compute as pc
import pyarrow.parquet as pq

GENERATOR_VERSION = 1
NORMALIZATION_VERSION = 1
DEFAULT_SCHEMA_DIR = Path(__file__).resolve().parents[3] / "packages" / "schema" / "tables"
PARTITION_DIR = "__ingest_ts_day"  # Iceberg partition field name seen in Day 0 (day(__ingest_ts))

MS = 1_000
SEC = 1_000_000
MIN = 60 * SEC
HOUR = 60 * MIN
DAY = 24 * HOUR
NEVER = np.iinfo(np.int64).max

# Brief 6.3 invariants.
OCCURRED_PAST_LIMIT = 30 * DAY  # occurred_at >= received_at - 30 days
OCCURRED_FUTURE_LIMIT = 5 * MIN  # occurred_at <= received_at + 5 minutes
# Implied by the pruning rule `__ingest_ts >= a - 5min AND __ingest_ts < b + 30d + 10min`:
# 0 <= __ingest_ts - received_at < 10 minutes.
INGEST_LAG_LIMIT = 10 * MIN

SLICES_PER_DAY = 48
SLICE_US = DAY // SLICES_PER_DAY

# ---------------------------------------------------------------------------------------------
# Vocabulary. Every value used here is checked against the schema JSON enums at startup.
# ---------------------------------------------------------------------------------------------

TIME_BASES = ["corrected", "client", "received", "reset_future", "reset_past", "invalid"]
TB_CORRECTED, TB_CLIENT, TB_RECEIVED, TB_RESET_FUTURE, TB_RESET_PAST, TB_INVALID = range(6)

EVENT_KINDS = ["track", "screen", "page", "identify", "group", "alias"]
EK_TRACK, EK_SCREEN, EK_PAGE, EK_IDENTIFY, EK_GROUP, EK_ALIAS = range(6)
# Fixed event_name per non-track kind (brief 6.3 mapping table).
KIND_EVENT_NAME = {
    EK_SCREEN: "$screen",
    EK_PAGE: "$pageview",
    EK_IDENTIFY: "$identify",
    EK_GROUP: "$groupidentify",
    EK_ALIAS: "$create_alias",
}

DISTINCT_KINDS = ["user", "anonymous", "unknown"]
DK_USER, DK_ANON, DK_UNKNOWN = range(3)

PLATFORMS = ["ios", "android", "web", "server", "unknown"]
PL_IOS, PL_ANDROID, PL_WEB, PL_SERVER, PL_UNKNOWN = range(5)

PROTOCOLS = ["segment", "posthog"]
SEG, PH = range(2)

EDGE_TYPES = ["identify", "observed", "alias"]
ET_IDENTIFY, ET_OBSERVED, ET_ALIAS = range(3)

# Row classes (generator-internal).
CLS_MOBILE, CLS_WEB, CLS_SERVER, CLS_DIRECT = range(4)

# Special rows (generator-internal).
SP_NONE, SP_IDENTIFY, SP_GROUP, SP_ALIAS = range(4)

# Brief 6.3 "폐기" list: these IDs must never appear in identity_edges.
MEANINGLESS_IDS = [
    "anonymous", "guest", "distinct_id", "undefined", "null", "true", "false", "0",
    "[object Object]", "NaN", "None", "",
]

SDK = {
    (SEG, CLS_MOBILE): ("analytics-react-native", "2.20.3"),
    (SEG, CLS_WEB): ("analytics-react-native", "2.20.3"),
    (SEG, CLS_SERVER): ("analytics-python", "2.3.4"),
    (PH, CLS_MOBILE): ("posthog-react-native", "4.10.2"),
    (PH, CLS_WEB): ("posthog-react-native", "4.10.2"),
    (PH, CLS_SERVER): ("posthog-python", "7.91.4"),
}

# Behaviour knobs (not flags: they shape realism, not scale).
SERVER_SHARE = 0.15  # of rows from users whose backend sends events
DIRECT_SHARE_OF_SERVER = 0.03  # direct HTTP calls without an SDK (sdk_name NULL, h1:/r1: ids)
SCREEN_SHARE = 0.18
GROUP_SHARE = 0.002
PAGE_SHARE = 0.25
RETRY_SHARE = 0.6  # of duplicates: client retry (new received_at); rest: pipeline replay
FUNNEL_TIE_SHARE = 0.1  # of funnel step-1 rows that get a product_added at the same occurred_at
# time_basis probabilities per (class, protocol), order = TIME_BASES.
BASIS_P = {
    (CLS_MOBILE, SEG): [0.965, 0.02, 0.004, 0.004, 0.003, 0.004],
    (CLS_MOBILE, PH): [0.965, 0.02, 0.004, 0.004, 0.003, 0.004],
    (CLS_WEB, SEG): [0.965, 0.02, 0.004, 0.004, 0.003, 0.004],
    (CLS_WEB, PH): [0.965, 0.02, 0.004, 0.004, 0.003, 0.004],
    (CLS_SERVER, SEG): [0.97, 0.02, 0.005, 0.002, 0.001, 0.002],
    (CLS_SERVER, PH): [0.35, 0.64, 0.005, 0.002, 0.001, 0.002],
    (CLS_DIRECT, SEG): [0.0, 0.5, 0.5, 0.0, 0.0, 0.0],
    (CLS_DIRECT, PH): [0.0, 0.5, 0.5, 0.0, 0.0, 0.0],
}

# ---------------------------------------------------------------------------------------------
# Catalogs (seed-independent so property shapes are the same for every run).
# ---------------------------------------------------------------------------------------------

CATALOG_SEED = 20261129
OBJECTS = [
    "product", "cart", "order", "checkout", "payment", "coupon", "wishlist", "search",
    "category", "banner", "notification", "push", "profile", "account", "subscription", "plan",
    "review", "rating", "share", "referral", "video", "article", "comment", "feed", "story",
    "chat", "message", "friend", "invite", "onboarding", "tutorial", "settings", "theme",
    "language", "location", "store", "delivery", "refund", "ticket", "survey",
]
ACTIONS = ["viewed", "clicked", "added", "removed", "completed"]
EVENT_NAMES = [f"{o}_{a}" for o in OBJECTS for a in ACTIONS]  # 200 track names
SERVER_OBJECTS = {"order", "payment", "subscription", "refund", "delivery", "plan", "account",
                  "ticket"}
FUNNEL_EVENTS = ("product_viewed", "product_added", "order_completed")
FUNNEL_CATEGORY = "electronics"
REVENUE_EVENT = "order_completed"

CATEGORIES = ["electronics", "fashion", "beauty", "home", "sports", "books", "food", "toys"]
REV_CENTS = [990, 1900, 1990, 2500, 2990, 4500, 4900, 9900, 12900, 15000, 19900, 39900]
PRICE_CENTS = [490, 990, 1500, 1990, 2990, 3900, 4990, 7900, 9900, 14900, 29900, 89900]

KEY_POOL: list[tuple[str, str]] = [
    ("category", "s"), ("product_id", "s"), ("sku", "s"), ("list_name", "s"),
    ("currency", "s"), ("coupon", "s"), ("button_id", "s"), ("campaign", "s"), ("source", "s"),
    ("medium", "s"), ("search_term", "s"), ("sort_order", "s"), ("filter", "s"), ("tab", "s"),
    ("banner_id", "s"), ("plan", "s"), ("error_code", "s"), ("payment_method", "s"),
    ("referrer", "s"), ("order_id", "s"),
    ("position", "i"), ("quantity", "i"), ("item_count", "i"), ("duration_ms", "i"),
    ("page_number", "i"), ("results_count", "i"), ("retry_count", "i"), ("step", "i"),
    ("price", "f"), ("revenue", "f"), ("discount", "f"), ("rating", "f"), ("latency_s", "f"),
    ("is_first_order", "b"), ("logged_in", "b"), ("is_promo", "b"), ("push_enabled", "b"),
    ("item", "o"), ("experiment", "o"), ("payment", "o"),
]
RESERVED_KEYS = {"revenue", "order_id"}
FIXED_KEYS = {
    "product_viewed": ["product_id", "sku", "category", "price", "position", "list_name", "item",
                       "experiment"],
    "product_added": ["product_id", "sku", "category", "price", "quantity", "item", "is_promo"],
    "order_completed": ["order_id", "revenue", "currency", "item_count", "coupon", "discount",
                        "payment_method", "is_first_order", "payment"],
}
STRING_VALUES = {
    "list_name": ["home_feed", "search_results", "category_best", "recently_viewed", "홈 추천",
                  "기획전"],
    "currency": ["KRW", "KRW", "KRW", "USD", "JPY"],
    "coupon": ["WELCOME10", "SPRING5", "VIP20", "FREESHIP"],
    "button_id": [f"btn_{x}" for x in ["buy", "cart", "share", "like", "close", "more", "next",
                                       "back", "login", "signup", "filter", "sort"]],
    "campaign": ["summer_sale", "black_friday", "app_install", "retargeting", "newsletter"],
    "source": ["google", "facebook", "instagram", "naver", "kakao", "direct"],
    "medium": ["cpc", "organic", "email", "push", "referral"],
    "search_term": ["헤드폰", "running shoes", "노트북", "skincare", "coffee", "레고", "tent",
                    "monitor"],
    "sort_order": ["relevance", "price_asc", "price_desc", "newest", "popular"],
    "filter": ["in_stock", "free_shipping", "on_sale", "rating_4_plus", "none"],
    "tab": ["home", "search", "cart", "my", "feed"],
    "banner_id": [f"bn_{i}" for i in range(30)],
    "plan": ["free", "plus", "pro", "team"],
    "error_code": ["E_TIMEOUT", "E_NETWORK", "E_VALIDATION", "E_PAYMENT_DECLINED", "E_UNKNOWN"],
    "payment_method": ["card", "kakaopay", "naverpay", "apple_pay", "bank_transfer"],
    "referrer": ["push", "deeplink", "organic", "share", "email"],
}
INT_RANGES = {
    "position": (0, 60), "quantity": (1, 6), "item_count": (1, 12), "page_number": (1, 30),
    "results_count": (0, 5000), "retry_count": (0, 4), "step": (1, 8),
}
VIEWS = [
    "Home", "Search", "SearchResults", "ProductDetail", "Cart", "Checkout", "OrderComplete",
    "MyPage", "Settings", "Login", "SignUp", "Onboarding1", "Onboarding2", "Onboarding3",
    "Wishlist", "Reviews", "Notifications", "Feed", "Story", "Chat", "Profile", "Coupons",
    "Events", "Category", "Brand", "Delivery", "Returns", "Help", "Subscription", "Payment",
]
APP_VERSIONS = [("3.0.0", "300"), ("3.1.0", "310"), ("3.1.2", "312"), ("3.2.0", "320"),
                ("3.3.0", "330")]
# (country, region, city, locale, timezone, carrier, weight)
GEOS = [
    ("KR", "11", "Seoul", "ko-KR", "Asia/Seoul", "SKT", 0.35),
    ("KR", "26", "Busan", "ko-KR", "Asia/Seoul", "KT", 0.10),
    ("KR", "28", "Incheon", "ko-KR", "Asia/Seoul", "LG U+", 0.08),
    ("KR", "30", "Daejeon", "ko-KR", "Asia/Seoul", "SKT", 0.05),
    ("US", "CA", "San Francisco", "en-US", "America/Los_Angeles", "Verizon", 0.10),
    ("US", "NY", "New York", "en-US", "America/New_York", "AT&T", 0.06),
    ("JP", "13", "Tokyo", "ja-JP", "Asia/Tokyo", "docomo", 0.10),
    ("SG", "01", "Singapore", "en-SG", "Asia/Singapore", "Singtel", 0.05),
    ("VN", "SG", "Ho Chi Minh City", "vi-VN", "Asia/Ho_Chi_Minh", "Viettel", 0.05),
    ("TW", "TPE", "Taipei", "zh-TW", "Asia/Taipei", "Chunghwa", 0.06),
]
MOBILE_MODELS = {
    PL_IOS: [("Apple", "iPhone14,5", "iPhone 13"), ("Apple", "iPhone15,2", "iPhone 14 Pro"),
             ("Apple", "iPhone16,1", "iPhone 15 Pro"), ("Apple", "iPhone17,3", "iPhone 16")],
    PL_ANDROID: [("samsung", "SM-S918N", "Galaxy S23 Ultra"), ("samsung", "SM-S921N", "Galaxy S24"),
                 ("samsung", "SM-A546N", "Galaxy A54"), ("Google", "Pixel 8", "Pixel 8"),
                 ("Xiaomi", "2201117TG", "Redmi Note 11")],
}
OS_VERSIONS = {PL_IOS: ["16.7.8", "17.4.1", "17.6", "18.1", "18.3"],
               PL_ANDROID: ["12", "13", "14", "15"]}
SCREENS = {PL_IOS: [(390, 844, "3"), (393, 852, "3"), (430, 932, "3")],
           PL_ANDROID: [(412, 915, "2.625"), (384, 854, "2.8125"), (360, 800, "3")]}
WEB_OS = [
    ("Mac OS X", "14.4", "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_4) AppleWebKit/605.1.15 "
     "(KHTML, like Gecko) Version/17.4 Safari/605.1.15"),
    ("Windows", "10", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like "
     "Gecko) Chrome/124.0.0.0 Safari/537.36"),
    ("iOS", "17.4", "Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 "
     "(KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1"),
    ("Android", "14", "Mozilla/5.0 (Linux; Android 14; SM-S921N) AppleWebKit/537.36 (KHTML, like "
     "Gecko) Chrome/124.0.0.0 Mobile Safari/537.36"),
]
WEB_SCREENS = [(1440, 900), (1920, 1080), (390, 844)]
FLAG_BLOCKS = [
    '"$active_feature_flags":["new-checkout"],"$feature/new-checkout":true',
    '"$active_feature_flags":["new-checkout","dark-mode"],"$feature/new-checkout":true,'
    '"$feature/dark-mode":"variant-b"',
    '"$active_feature_flags":[],"$feature/new-checkout":false',
    '"$active_feature_flags":["reco-v2"],"$feature/reco-v2":"control"',
]
HOST = "demo.hapsu.dev"


def q(s: str) -> str:
    return '"' + s + '"'


def obj_arr(values: list[Any]) -> np.ndarray:
    a = np.empty(len(values), dtype=object)
    a[:] = values
    return a


class Catalog:
    """Event names, popularity, per-event property keys and pre-rendered JSON fragments."""

    def __init__(self) -> None:
        rng = np.random.default_rng(CATALOG_SEED)
        self.names = EVENT_NAMES
        self.name_index = {n: i for i, n in enumerate(self.names)}
        self.pv = self.name_index[FUNNEL_EVENTS[0]]
        self.add = self.name_index[FUNNEL_EVENTS[1]]
        self.order = self.name_index[REVENUE_EVENT]
        self.elec = CATEGORIES.index(FUNNEL_CATEGORY)

        def ranked(pool: list[int], fixed: dict[int, int], exponent: float) -> np.ndarray:
            rest = [i for i in rng.permutation(pool).tolist() if i not in fixed]
            order: list[int] = []
            for rank in range(len(pool)):
                order.append(next(k for k, r in fixed.items() if r == rank)
                             if rank in fixed.values() else rest.pop(0))
            w = np.zeros(len(self.names))
            w[order] = 1.0 / np.arange(1, len(order) + 1) ** exponent
            return np.cumsum(w / w.sum())

        all_idx = list(range(len(self.names)))
        self.client_cdf = ranked(all_idx, {self.pv: 2, self.add: 8, self.order: 20}, 0.9)
        server_idx = [i for i, n in enumerate(self.names) if n.split("_")[0] in SERVER_OBJECTS]
        self.server_cdf = ranked(server_idx, {self.order: 3}, 0.9)

        free = [k for k, _ in KEY_POOL if k not in RESERVED_KEYS]
        pool_order = {k: i for i, (k, _) in enumerate(KEY_POOL)}
        self.keys: list[list[str]] = []
        for n in self.names:
            if n in FIXED_KEYS:
                self.keys.append(FIXED_KEYS[n])
            else:
                picked = rng.choice(free, size=int(rng.integers(3, 10)), replace=False).tolist()
                self.keys.append(sorted(picked, key=pool_order.__getitem__))
        self.formats = ["".join([",", ""][j == 0] + f'"{k}":%s' for j, k in enumerate(ks))
                        for ks in self.keys]

        self.n_products = 20000
        self.product_ids = obj_arr([q(f"p_{i}") for i in range(self.n_products)])
        self.skus = obj_arr([q(f"SKU-{i:06d}") for i in range(self.n_products)])
        self.product_names = obj_arr([q(f"{CATEGORIES[i % 8]} item {i}")
                                      for i in range(self.n_products)])
        prod_price = rng.choice(PRICE_CENTS, size=self.n_products)
        self.product_price = obj_arr([cents_str(c) for c in prod_price.tolist()])
        self.categories = obj_arr([q(c) for c in CATEGORIES])
        self.strings = {k: obj_arr([q(v) for v in vs]) for k, vs in STRING_VALUES.items()}
        self.int_str = obj_arr([str(i) for i in range(10000)])
        self.ms_str = obj_arr([f"{i / 1000:.3f}" for i in range(10000)])
        self.discounts = obj_arr(["0.00", "0.05", "0.10", "0.15", "0.20", "0.30", "0.50"])
        self.ratings = obj_arr([f"{x / 10:.1f}" for x in range(10, 51)])
        self.bools = obj_arr(["true", "false"])
        self.rev_str = {c: cents_str(c) for c in REV_CENTS}
        self.experiments = obj_arr([f'{{"name":"{e}","variant":"{v}"}}'
                                    for e in ["reco_v2", "checkout_flow", "price_badge"]
                                    for v in ["control", "test", "test_b"]])
        self.payments = obj_arr([f'{{"installments":{i},"method":"{m}"}}'
                                 for m in STRING_VALUES["payment_method"] for i in [0, 3, 6]])

        # Views.
        self.view_q = obj_arr([q(v) for v in VIEWS])
        paths = ["/" + "".join("-" + c.lower() if c.isupper() and j else c.lower()
                               for j, c in enumerate(v)) for v in VIEWS]
        self.page_props = obj_arr(
            [f'"path":"{p}","referrer":"","title":"{v}","url":"https://{HOST}{p}"'
             for p, v in zip(paths, VIEWS)] + [f'"path":"/","referrer":"","url":"https://{HOST}/"'])
        self.page_ctx = obj_arr(
            [f'{{"path":"{p}","referrer":"","title":"{v}","url":"https://{HOST}{p}"}}'
             for p, v in zip(paths, VIEWS)]
            + [f'{{"path":"/","referrer":"","url":"https://{HOST}/"}}'])
        self.ph_page_props = obj_arr(
            [f'"$current_url":"https://{HOST}{p}","$host":"{HOST}","$pathname":"{p}",'
             f'"$referrer":"$direct"' for p in paths]
            + [f'"$current_url":"https://{HOST}/","$host":"{HOST}","$pathname":"/",'
               f'"$referrer":"$direct"'])

        # Device combos: one id per (platform, model/os, os version, screen).
        seg_blocks, ph_blocks, legacy, os_names, os_versions, plats = [], [], [], [], [], []
        for plat in (PL_IOS, PL_ANDROID):
            for man, model, name in MOBILE_MODELS[plat]:
                for ver in OS_VERSIONS[plat]:
                    for w, h, dens in SCREENS[plat]:
                        osn = "iOS" if plat == PL_IOS else "Android"
                        dev = f'"manufacturer":"{man}","model":"{model}","name":"{name}"'
                        os_s = f'"os":{{"name":"{osn}","version":"{ver}"}}'
                        seg_blocks.append(
                            f'{dev},"type":"{PLATFORMS[plat]}"}},{os_s},'
                            f'"screen":{{"density":{dens},"height":{h},"width":{w}}}')
                        ph_blocks.append(f'{dev},"type":"Mobile"}},{os_s},'
                                         f'"screen":{{"height":{h},"width":{w}}}')
                        legacy.append(
                            f'"$os":"{osn}","$os_version":"{ver}","$device_manufacturer":"{man}",'
                            f'"$device_model":"{model}","$device_name":"{name}",'
                            f'"$device_type":"Mobile","$screen_height":{h},"$screen_width":{w}')
                        os_names.append(osn.lower())
                        os_versions.append(ver)
                        plats.append(plat)
        for osn, ver, ua in WEB_OS:
            for w, h in WEB_SCREENS:
                os_s = f'"os":{{"name":"{osn}","version":"{ver}"}}'
                blk = f'{os_s},"screen":{{"height":{h},"width":{w}}}'
                seg_blocks.append(f'{blk},"userAgent":"{ua}"')
                ph_blocks.append(blk)
                legacy.append(f'"$os":"{osn}","$os_version":"{ver}","$device_type":"Desktop",'
                              f'"$screen_height":{h},"$screen_width":{w}')
                os_names.append(osn.lower())
                os_versions.append(ver)
                plats.append(PL_WEB)
        self.combo_seg = obj_arr(seg_blocks)
        self.combo_ph = obj_arr(ph_blocks)
        self.combo_legacy = obj_arr(legacy)
        self.combo_os_name = os_names
        self.combo_os_version = os_versions
        plats_a = np.array(plats)
        self.combos_by_platform = {p: np.flatnonzero(plats_a == p) for p in (PL_IOS, PL_ANDROID,
                                                                             PL_WEB)}
        self.app_block = obj_arr(
            [f'"app":{{"build":"{b}","name":"Hapsu Demo","namespace":"com.hapsu.demo",'
             f'"version":"{v}"}}' for v, b in APP_VERSIONS])
        self.app_legacy = obj_arr(
            [f'"$app_build":"{b}","$app_name":"Hapsu Demo","$app_namespace":"com.hapsu.demo",'
             f'"$app_version":"{v}"' for v, b in APP_VERSIONS])
        self.app_version = [v for v, _ in APP_VERSIONS]
        geo_w = np.array([g[6] for g in GEOS])
        self.geo_cdf = np.cumsum(geo_w / geo_w.sum())
        self.geo_country = [g[0] for g in GEOS]
        # Segment: locale, network (wifi variants), timezone, geo. Index = geo * 2 + wifi.
        self.geo_seg = obj_arr([
            f'"locale":"{g[3]}","network":{{"carrier":"{g[5]}","cellular":{str(not wifi).lower()},'
            f'"wifi":{str(wifi).lower()}}},"timezone":"{g[4]}",'
            f'"geo":{{"city":"{g[2]}","country":"{g[0]}","region":"{g[1]}"}}'
            for g in GEOS for wifi in (False, True)])
        self.geo_ph = obj_arr([
            f'"locale":"{g[3]}","timezone":"{g[4]}",'
            f'"geo":{{"city":"{g[2]}","country":"{g[0]}","region":"{g[1]}"}}' for g in GEOS])
        self.geo_web = obj_arr([
            f'"locale":"{g[3]}","timezone":"{g[4]}",'
            f'"geo":{{"city":"{g[2]}","country":"{g[0]}","region":"{g[1]}"}}' for g in GEOS])
        self.ph_network = obj_arr([
            f'"$network_carrier":"{g[5]}","$network_wifi":{str(wifi).lower()}'
            for g in GEOS for wifi in (False, True)])
        self.geo_legacy = obj_arr([f'"$locale":"{g[3]}","$timezone":"{g[4]}"' for g in GEOS])
        self.flag_blocks = obj_arr(FLAG_BLOCKS)

        names = list(self.names) + [KIND_EVENT_NAME[k] for k in sorted(KIND_EVENT_NAME)]
        self.event_name_arr = pa.array(names)
        self.kind_name_offset = {k: len(self.names) + j
                                 for j, k in enumerate(sorted(KIND_EVENT_NAME))}


def cents_str(c: int) -> str:
    return f"{c // 100}.{c % 100:02d}"


# ---------------------------------------------------------------------------------------------
# Schema
# ---------------------------------------------------------------------------------------------

ARROW_TYPES = {
    "string": pa.string(),
    "json": pa.string(),  # stored as Iceberg string (Day 0 check 2)
    "timestamp": pa.timestamp("us"),  # Iceberg `timestamp` (no zone); values are UTC
    "int32": pa.int32(),
}


@dataclass(frozen=True)
class Column:
    name: str
    type: str
    required: bool
    enum: tuple[str, ...] | None


@dataclass(frozen=True)
class TableSpec:
    name: str
    columns: tuple[Column, ...]
    sha256: str

    @property
    def names(self) -> list[str]:
        return [c.name for c in self.columns]

    def col(self, name: str) -> Column:
        for c in self.columns:
            if c.name == name:
                return c
        raise KeyError(f"{self.name}: no column {name!r} in schema JSON")

    def arrow_schema(self) -> pa.Schema:
        fields = []
        for c in self.columns:
            if c.type not in ARROW_TYPES:
                raise ValueError(f"{self.name}.{c.name}: unsupported schema type {c.type!r}")
            fields.append(pa.field(c.name, ARROW_TYPES[c.type], nullable=not c.required))
        return pa.schema(fields)


def load_spec(schema_dir: Path, table: str) -> TableSpec:
    path = Path(schema_dir) / f"{table}.json"
    raw = path.read_bytes()
    doc = json.loads(raw)
    cols = []
    for c in list(doc.get("systemColumns", [])) + list(doc["fields"]):
        cols.append(Column(c["name"], c["type"], bool(c["required"]),
                           tuple(c["enum"]) if "enum" in c else None))
    return TableSpec(doc["table"], tuple(cols), hashlib.sha256(raw).hexdigest())


def check_vocabulary(events: TableSpec, edges: TableSpec) -> None:
    """Fail fast if the generator would emit a value the schema does not allow."""
    pairs = [
        (events, "time_basis", TIME_BASES), (events, "event_kind", EVENT_KINDS),
        (events, "distinct_id_kind", DISTINCT_KINDS), (events, "platform", PLATFORMS),
        (events, "source_protocol", PROTOCOLS), (edges, "edge_type", EDGE_TYPES),
        (edges, "source_protocol", PROTOCOLS),
    ]
    for spec, name, values in pairs:
        allowed = spec.col(name).enum
        if allowed is None or not set(values) <= set(allowed):
            raise SystemExit(f"schema drift: {spec.name}.{name} allows {allowed}, generator "
                             f"emits {values}")


# ---------------------------------------------------------------------------------------------
# Parameters
# ---------------------------------------------------------------------------------------------


@dataclass(frozen=True)
class Params:
    rows: int
    users: int
    start_date: str
    end_date: str
    dup_rate: float
    seed: int
    project_id: str
    posthog_share: float
    identify_rate: float
    shared_devices: int
    cycles: int
    alias_cases: int
    tie_share: float
    posthog_legacy_properties: bool
    target_file_mb: float
    row_group_rows: int
    compression: str

    @property
    def days(self) -> list[dt.date]:
        s, e = dt.date.fromisoformat(self.start_date), dt.date.fromisoformat(self.end_date)
        return [s + dt.timedelta(days=i) for i in range((e - s).days)]

    @property
    def range_start_us(self) -> int:
        return date_us(dt.date.fromisoformat(self.start_date))

    @property
    def range_end_us(self) -> int:
        return date_us(dt.date.fromisoformat(self.end_date))

    @property
    def dup_total(self) -> int:
        return int(round(self.rows * self.dup_rate))


EPOCH = dt.date(1970, 1, 1)


def date_us(d: dt.date) -> int:
    return (d - EPOCH).days * DAY


def us_iso(us: int) -> str:
    return (dt.datetime(1970, 1, 1) + dt.timedelta(microseconds=int(us))).isoformat(
        timespec="microseconds") + "Z"


def us_iso_ms(us: int) -> str:
    return (dt.datetime(1970, 1, 1) + dt.timedelta(microseconds=int(us))).isoformat(
        timespec="milliseconds") + "Z"


def add_months(d: dt.date, months: int) -> dt.date:
    m = d.month - 1 + months
    y, m = d.year + m // 12, m % 12 + 1
    return dt.date(y, m, min(d.day, 28))


def allocate(total: int, weights: np.ndarray) -> np.ndarray:
    """Largest-remainder split of an integer total, deterministic."""
    w = np.asarray(weights, dtype=np.float64)
    if total == 0 or w.sum() == 0:
        return np.zeros(len(w), dtype=np.int64)
    exact = total * w / w.sum()
    base = np.floor(exact).astype(np.int64)
    rem = total - int(base.sum())
    order = np.argsort(-(exact - base), kind="stable")
    base[order[:rem]] += 1
    return base


def day_weights(p: Params) -> np.ndarray:
    days = p.days
    n = len(days)
    growth = 0.75 + 0.5 * (np.arange(n) / max(1, n - 1))
    weekend = np.array([1.12 if d.weekday() >= 5 else 1.0 for d in days])
    return growth * weekend


def slice_weights() -> np.ndarray:
    hours = (np.arange(SLICES_PER_DAY) + 0.5) * 24 / SLICES_PER_DAY
    return 1 + 0.55 * np.cos(2 * np.pi * (hours - 12) / 24)  # peak 12:00 UTC = 21:00 KST


# ---------------------------------------------------------------------------------------------
# Hashing helpers (vectorized, deterministic)
# ---------------------------------------------------------------------------------------------

U64 = np.uint64


def splitmix64(x: np.ndarray) -> np.ndarray:
    with np.errstate(over="ignore"):
        z = x.astype(U64) + U64(0x9E3779B97F4A7C15)
        z = (z ^ (z >> U64(30))) * U64(0xBF58476D1CE4E5B9)
        z = (z ^ (z >> U64(27))) * U64(0x94D049BB133111EB)
        return z ^ (z >> U64(31))


def uuid_strings(hi: np.ndarray, lo: np.ndarray) -> np.ndarray:
    out = []
    for a, b in zip(hi.tolist(), lo.tolist()):
        s = f"{a:016x}{b:016x}"
        out.append(f"{s[:8]}-{s[8:12]}-{s[12:16]}-{s[16:20]}-{s[20:]}")
    return obj_arr(out)


def uuid4_bits(hi: np.ndarray, lo: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    hi = (hi & ~U64(0xF000)) | U64(0x4000)
    lo = (lo & U64(0x3FFFFFFFFFFFFFFF)) | U64(0x8000000000000000)
    return hi, lo


def uuid7_bits(ms: np.ndarray, hi: np.ndarray, lo: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    hi = (ms.astype(U64) << U64(16)) | U64(0x7000) | (hi & U64(0x0FFF))
    lo = (lo & U64(0x3FFFFFFFFFFFFFFF)) | U64(0x8000000000000000)
    return hi, lo


def loguniform(rng: np.random.Generator, lo: float, hi: float, n: int) -> np.ndarray:
    return np.exp(rng.uniform(np.log(lo), np.log(hi), n)).astype(np.int64)


def trunc_ms(x: np.ndarray) -> np.ndarray:
    return x - np.mod(x, MS)


# ---------------------------------------------------------------------------------------------
# Plan: users, devices and every identity-changing event, decided once per run
# ---------------------------------------------------------------------------------------------


@dataclass
class Plan:
    n_users: int
    n_anon: int
    n_legacy: int
    salt: int
    u_proto: np.ndarray
    u_first: np.ndarray
    u_last: np.ndarray
    u_weight: np.ndarray
    u_dev_start: np.ndarray
    u_dev_count: np.ndarray
    u_ident: np.ndarray
    u_server: np.ndarray
    u_ph_known: np.ndarray
    u_seg_obs: np.ndarray
    d_owner: np.ndarray
    d_anon: np.ndarray
    d_platform: np.ndarray
    d_ident: np.ndarray
    d_combo: np.ndarray
    d_geo: np.ndarray
    d_app: np.ndarray
    ev: dict[str, np.ndarray]  # identity events sorted by __ingest_ts
    cases: dict[str, Any]

    @property
    def n_actors(self) -> int:
        return self.n_users + self.n_anon + self.n_legacy

    def actor_strings(self, actors: np.ndarray) -> np.ndarray:
        """distinct_id / from_id / to_id text for actor numbers (no -1 allowed)."""
        uniq, inv = np.unique(actors, return_inverse=True)
        out = np.empty(len(uniq), dtype=object)
        u_end, a_end = self.n_users, self.n_users + self.n_anon
        m = uniq < u_end
        out[m] = [f"usr_{a}" for a in uniq[m].tolist()]
        m = (uniq >= u_end) & (uniq < a_end)
        if m.any():
            x = uniq[m].astype(U64) * U64(2) ^ U64(self.salt)
            out[m] = uuid_strings(*uuid4_bits(splitmix64(x), splitmix64(x + U64(1))))
        m = uniq >= a_end
        out[m] = [f"legacy_{a - a_end}" for a in uniq[m].tolist()]
        return out[inv]


def build_plan(p: Params, cat: Catalog) -> Plan:
    rng = np.random.default_rng(np.random.SeedSequence([p.seed, 0]))
    U = p.users
    D = len(p.days)
    R0, R1 = p.range_start_us, p.range_end_us
    users = np.arange(U, dtype=np.int64)

    proto = (rng.random(U) < p.posthog_share).astype(np.int8)
    first = np.where(rng.random(U) < 0.25, 0, rng.integers(0, D, U)).astype(np.int64)
    life = rng.exponential(45.0, U).astype(np.int64)
    last = np.where(rng.random(U) < 0.2, D - 1, np.minimum(D - 1, first + life))
    weight = rng.lognormal(0.0, 1.1, U)
    n_own = np.where(rng.random(U) < 0.12, 2, 1)
    server = rng.random(U) < 0.7
    ph_known = rng.random(U) < 0.7
    seg_obs = rng.random(U) < 0.2
    identifies = rng.random(U) < p.identify_rate
    user_plat = np.searchsorted(np.cumsum([0.47, 0.47, 0.06]), rng.random(U), side="right")
    user_geo = np.searchsorted(cat.geo_cdf, rng.random(U), side="right")

    # Own devices (first row of each user is the primary device).
    owner = np.repeat(users, n_own)
    nd = len(owner)
    starts = np.cumsum(n_own) - n_own
    pos = np.arange(nd) - np.repeat(starts, n_own)
    second_plat = np.searchsorted(np.cumsum([0.45, 0.45, 0.10]), rng.random(nd), side="right")
    plat = np.where(pos == 0, user_plat[owner], second_plat).astype(np.int8)
    combo = np.zeros(nd, dtype=np.int64)
    r = rng.random(nd)
    for pl, idx in cat.combos_by_platform.items():
        m = plat == pl
        combo[m] = idx[(r[m] * len(idx)).astype(np.int64)]
    geo = user_geo[owner]
    app = rng.integers(0, len(APP_VERSIONS), nd)
    anon = U + np.arange(nd, dtype=np.int64)

    t_first = R0 + first * DAY + rng.integers(0, DAY, U)
    quick = rng.random(U) < 0.3
    delay = np.where(quick, rng.integers(10 * SEC, HOUR, U),
                     rng.exponential(3 * DAY, U).astype(np.int64))
    T1 = t_first + delay
    user_end = R0 + (last + 1) * DAY
    valid1 = identifies & (T1 < user_end - HOUR) & (T1 < R1 - HOUR)
    T2 = T1 + rng.exponential(7 * DAY, U).astype(np.int64) + HOUR
    valid2 = valid1 & (T2 < user_end - HOUR) & (T2 < R1 - HOUR)
    d_ident = np.where(pos == 0, np.where(valid1[owner], T1[owner], NEVER),
                       np.where(valid2[owner], T2[owner], NEVER))
    u_ident = np.where(valid1, T1, NEVER)
    primary = starts  # device row of each user's primary device (before shared rows are added)

    ev: dict[str, list[np.ndarray]] = defaultdict(list)

    def add_events(device, kind_sp, ekind, distinct, dkind, uid, aid, efrom, eto, etype, occ):
        n = len(device)
        ev["device"].append(np.asarray(device, np.int64))
        ev["special"].append(np.full(n, kind_sp, np.int8))
        ev["ekind"].append(np.full(n, ekind, np.int8))
        for k, v in (("distinct", distinct), ("uid", uid), ("aid", aid), ("efrom", efrom),
                     ("eto", eto)):
            ev[k].append(np.broadcast_to(np.asarray(v, np.int64), (n,)).copy())
        ev["dkind"].append(np.broadcast_to(np.asarray(dkind, np.int8), (n,)).copy())
        ev["etype"].append(np.full(n, etype, np.int8))
        ev["occ"].append(np.asarray(occ, np.int64))
        ev["tie_with"].append(np.full(n, -1, np.int64))

    # Device identifies (one per identified device).
    own_ident = np.flatnonzero(d_ident != NEVER)
    add_events(own_ident, SP_IDENTIFY, EK_IDENTIFY, owner[own_ident], DK_USER, owner[own_ident],
               anon[own_ident], anon[own_ident], owner[own_ident], ET_IDENTIFY, d_ident[own_ident])
    first_ident_count = len(own_ident)
    ident_event_of_device = np.full(nd, -1, np.int64)
    ident_event_of_device[own_ident] = np.arange(len(own_ident))

    # Segment RN re-sends identify on later app launches: each one emits an edge again.
    seg_dev = own_ident[proto[owner[own_ident]] == SEG]
    k = rng.poisson(2.0, len(seg_dev))
    lo = d_ident[seg_dev] + HOUR
    hi = np.minimum(user_end[owner[seg_dev]], R1) - HOUR
    k = np.where(hi > lo, k, 0)
    rep_dev = np.repeat(seg_dev, k)
    rep_t = np.repeat(lo, k) + (rng.random(len(rep_dev)) * np.repeat(hi - lo, k)).astype(np.int64)
    add_events(rep_dev, SP_IDENTIFY, EK_IDENTIFY, owner[rep_dev], DK_USER, owner[rep_dev],
               anon[rep_dev], anon[rep_dev], owner[rep_dev], ET_IDENTIFY, rep_t)

    used = np.zeros(U, dtype=bool)
    cases: dict[str, Any] = {"shared_devices": [], "cycles": [], "alias_decoys": [],
                             "posthog_aliases": []}

    # Shared device: user B logs in on A's device without a reset, so A's anonymousId links to
    # both A and B (Segment keeps anonymousId across identify calls). A share of the pairs are
    # same-received_at ties (both identify calls flushed in one batch).
    cand_a = np.flatnonzero((proto == SEG) & valid1 & (user_plat != PL_WEB) & (T1 < R1 - 2 * DAY))
    cand_a = rng.permutation(cand_a)
    n_shared = min(p.shared_devices, len(cand_a) // 2)
    pair_a, pair_b = cand_a[:n_shared], cand_a[n_shared:2 * n_shared]
    used[pair_a] = True
    used[pair_b] = True
    n_tie = int(round(n_shared * p.tie_share))
    if p.tie_share > 0 and n_shared >= 2:
        n_tie = max(1, n_tie)
    shared_rows = []
    shared_owner = []
    for j, (a, b) in enumerate(zip(pair_a.tolist(), pair_b.tolist())):
        dev_a = primary[a]
        tie = j < n_tie
        if tie:
            t_b = T1[a] + 1  # refined below once A's receive time is known
        else:
            t_b = T1[a] + HOUR + int(rng.random() * (R1 - 2 * HOUR - T1[a] - HOUR))
        shared_rows.append((dev_a, t_b))
        shared_owner.append(b)
        cases["shared_devices"].append({"a": a, "b": b, "tie": tie,
                                        "a_event": int(ident_event_of_device[dev_a])})
    # Device rows for the shared logins (same physical device as A's primary).
    sh_dev_src = np.array([s[0] for s in shared_rows], dtype=np.int64)
    sh_owner = np.array(shared_owner, dtype=np.int64)
    sh_t = np.array([s[1] for s in shared_rows], dtype=np.int64)
    n_sh = len(sh_dev_src)
    sh_rows = nd + np.arange(n_sh)
    add_events(sh_rows, SP_IDENTIFY, EK_IDENTIFY, sh_owner, DK_USER, sh_owner,
               anon[sh_dev_src] if n_sh else [], anon[sh_dev_src] if n_sh else [], sh_owner,
               ET_IDENTIFY, sh_t)
    tie_event_base = first_ident_count + len(rep_dev)
    for j, c in enumerate(cases["shared_devices"]):
        c["b_event"] = tie_event_base + j
        if c["tie"]:
            ev["tie_with"][-1][j] = c["a_event"]

    # User->user re-identification cycle on PostHog: A switches account to B without reset
    # ($identify B with $anon_distinct_id A) and later back to A ($identify A, anon B).
    cand = rng.permutation(np.flatnonzero((proto == PH) & valid1 & ~used))
    cyc_dev, cyc_from, cyc_to, cyc_t = [], [], [], []
    j = 0
    while len(cases["cycles"]) < p.cycles and j + 1 < len(cand):
        a, b = int(cand[j]), int(cand[j + 1])
        j += 2
        t1 = max(T1[a], T1[b]) + HOUR + int(rng.random() * 3 * DAY)
        t2 = t1 + HOUR + int(rng.random() * 3 * DAY)
        if t2 >= R1 - HOUR:
            continue
        used[a] = used[b] = True
        cyc_dev += [primary[a], primary[a]]
        cyc_from += [a, b]
        cyc_to += [b, a]
        cyc_t += [t1, t2]
        cases["cycles"].append({"a": a, "b": b})
    cyc_to_a = np.array(cyc_to, dtype=np.int64)
    add_events(np.array(cyc_dev, dtype=np.int64), SP_IDENTIFY, EK_IDENTIFY, cyc_to_a, DK_USER,
               cyc_to_a, np.array(cyc_from, dtype=np.int64), np.array(cyc_from, dtype=np.int64),
               cyc_to_a, ET_IDENTIFY, np.array(cyc_t, dtype=np.int64))

    # Alias decoys (Segment): alias(previousId=anon, userId=legacy_k) received *before* the
    # identify edge for the same anon. Standard merging ignores alias edges, so the anon must
    # still resolve to the identified user.
    legacy_base = U + nd + n_sh  # actor numbers: users, anon ids, then legacy ids
    n_legacy = 0
    cand = rng.permutation(np.flatnonzero((proto == SEG) & valid1 & ~used
                                          & (T1 - R0 > 20 * MIN)))
    al_dev, al_t, al_leg = [], [], []
    for u in cand[: p.alias_cases].tolist():
        room = min(DAY, int(T1[u] - R0 - 15 * MIN))
        al_dev.append(primary[u])
        al_t.append(int(T1[u]) - MIN - int(rng.random() * (room - MIN)))
        al_leg.append(legacy_base + n_legacy)
        n_legacy += 1
        used[u] = True
        cases["alias_decoys"].append({"user": u, "legacy": al_leg[-1]})
    al_dev_a = np.array(al_dev, dtype=np.int64)
    al_leg_a = np.array(al_leg, dtype=np.int64)
    add_events(al_dev_a, SP_ALIAS, EK_ALIAS, al_leg_a, DK_USER, al_leg_a,
               anon[al_dev_a] if len(al_dev_a) else [], anon[al_dev_a] if len(al_dev_a) else [],
               al_leg_a, ET_ALIAS, np.array(al_t, dtype=np.int64))
    # PostHog $create_alias: links properties.alias (legacy) to the current distinct_id.
    cand = rng.permutation(np.flatnonzero((proto == PH) & valid1 & ~used))
    ph_dev, ph_t, ph_leg, ph_u = [], [], [], []
    for u in cand[: max(1, p.alias_cases // 2) if p.alias_cases else 0].tolist():
        t = int(T1[u]) + HOUR + int(rng.random() * DAY)
        if t >= R1 - HOUR:
            continue
        ph_dev.append(primary[u])
        ph_t.append(t)
        ph_leg.append(legacy_base + n_legacy)
        ph_u.append(u)
        n_legacy += 1
        used[u] = True
        cases["posthog_aliases"].append({"user": u, "legacy": ph_leg[-1]})
    ph_u_a = np.array(ph_u, dtype=np.int64)
    add_events(np.array(ph_dev, dtype=np.int64), SP_ALIAS, EK_ALIAS, ph_u_a,
               np.where(ph_known[ph_u_a], DK_USER, DK_UNKNOWN).astype(np.int8) if len(ph_u) else [],
               np.where(ph_known[ph_u_a], ph_u_a, -1) if len(ph_u) else [],
               np.full(len(ph_u), -1), np.array(ph_leg, dtype=np.int64), ph_u_a, ET_ALIAS,
               np.array(ph_t, dtype=np.int64))

    # Merge device tables (shared rows appended, then grouped by owner).
    all_owner = np.concatenate([owner, sh_owner])
    all_anon = np.concatenate([anon, anon[sh_dev_src]])
    all_plat = np.concatenate([plat, plat[sh_dev_src]])
    all_ident = np.concatenate([d_ident, sh_t])
    all_combo = np.concatenate([combo, combo[sh_dev_src]])
    all_geo = np.concatenate([geo, geo[sh_dev_src]])
    all_app = np.concatenate([app, app[sh_dev_src]])
    order = np.argsort(all_owner, kind="stable")
    new_pos = np.empty_like(order)
    new_pos[order] = np.arange(len(order))
    dev_count = np.bincount(all_owner, minlength=U)
    dev_start = np.cumsum(dev_count) - dev_count

    evc = {k: np.concatenate(v) if v else np.zeros(0, np.int64) for k, v in ev.items()}
    evc["device"] = new_pos[evc["device"]]

    # Receive/ingest times (identify calls are flushed within seconds).
    n = len(evc["occ"])
    cd = rng.integers(100 * MS, 20 * SEC, n)
    pipe = loguniform(rng, SEC, 150 * SEC, n)
    skew = rng.integers(-2 * SEC, 2 * SEC, n)
    recv = evc["occ"] + cd
    tie = evc["tie_with"]
    m = tie >= 0
    recv[m] = recv[tie[m]]
    pipe[m] = pipe[tie[m]]
    # B's identify happened after A's but in the same flush: keep occurred <= received.
    evc["occ"][m] = evc["occ"][tie[m]] + ((recv[m] - evc["occ"][tie[m]]) // 2)
    orig = trunc_ms(evc["occ"] + skew)
    sent = trunc_ms(recv + skew)
    evc["recv"] = recv
    evc["ingest"] = recv + pipe
    evc["orig"] = orig
    evc["sent"] = sent
    evc["occ"] = recv - (sent - orig)
    keep = evc["ingest"] < R1
    order_ev = np.argsort(np.where(keep, evc["ingest"], NEVER), kind="stable")[: int(keep.sum())]
    evc = {k: v[order_ev] for k, v in evc.items()}
    # Shared device rows take the identify time of their identify event.
    sh_new = new_pos[sh_rows]
    all_ident = all_ident[order]
    if n_sh:
        b_ev = np.array([c["b_event"] for c in cases["shared_devices"]])
        occ_full = np.empty(n, np.int64)
        occ_full[order_ev] = evc["occ"]
        all_ident[sh_new] = occ_full[b_ev]

    for c in cases["shared_devices"]:
        c.pop("a_event")
        c.pop("b_event")
    return Plan(
        n_users=U, n_anon=nd + n_sh, n_legacy=n_legacy,
        salt=int(splitmix64(np.array([p.seed], dtype=U64))[0]),
        u_proto=proto, u_first=first, u_last=last, u_weight=weight,
        u_dev_start=dev_start, u_dev_count=dev_count, u_ident=u_ident, u_server=server & valid1,
        u_ph_known=ph_known, u_seg_obs=seg_obs,
        d_owner=all_owner[order], d_anon=all_anon[order], d_platform=all_plat[order],
        d_ident=all_ident, d_combo=all_combo[order], d_geo=all_geo[order], d_app=all_app[order],
        ev=evc, cases=cases,
    )


# ---------------------------------------------------------------------------------------------
# Row generation
# ---------------------------------------------------------------------------------------------

CORE_INT = ["user", "device", "cls", "proto", "ingest", "recv", "occ", "orig", "sent", "basis",
            "ekind", "eidx", "special", "distinct", "dkind", "uid", "aid", "cat", "rev", "efrom",
            "eto", "etype", "view", "group"]
CORE_BOOL = ["orig_ok", "sent_ok"]


def client_delay(rng: np.random.Generator, n: int) -> np.ndarray:
    r = rng.random(n)
    a = rng.integers(5 * MS, 30 * SEC, n)
    b = loguniform(rng, 30 * SEC, 2 * HOUR, n)
    c = loguniform(rng, 2 * HOUR, 3 * DAY, n)
    d = loguniform(rng, 3 * DAY, 29.9 * DAY, n)
    return np.where(r < 0.75, a, np.where(r < 0.95, b, np.where(r < 0.995, c, d)))


_BASIS_CUM = np.zeros((8, 6))
for (_c, _p), _v in BASIS_P.items():
    _BASIS_CUM[_c * 2 + _p] = np.cumsum(_v)


def pick_basis(rng: np.random.Generator, cls: np.ndarray, proto: np.ndarray) -> np.ndarray:
    cum = _BASIS_CUM[cls.astype(np.int64) * 2 + proto]
    r = rng.random(len(cls))[:, None]
    return np.minimum((r >= cum).sum(axis=1), 5).astype(np.int8)


def apply_time_basis(rng, basis, recv, cd):
    """Brief 6.3 decision table, inverted: pick the outcome, then build matching raw times."""
    n = len(recv)
    skew = np.where(rng.random(n) < 0.8, rng.integers(-2 * SEC, 2 * SEC, n),
                    rng.integers(-6 * HOUR, 6 * HOUR, n))
    occ = recv.copy()
    orig = np.zeros(n, np.int64)
    sent = np.zeros(n, np.int64)
    orig_ok = np.zeros(n, bool)
    sent_ok = np.zeros(n, bool)

    m = basis == TB_CORRECTED  # occurred = received - (sent - original), within bounds
    orig[m] = trunc_ms(recv[m] - cd[m] + skew[m])
    sent[m] = trunc_ms(recv[m] + skew[m])
    occ[m] = recv[m] - (sent[m] - orig[m])
    orig_ok[m] = sent_ok[m] = True

    m = basis == TB_CLIENT  # no sent_at: occurred = original_at (clock may run up to 5 min ahead)
    ahead = rng.random(n) < 0.05
    o = np.where(ahead, recv + rng.integers(0, 290 * SEC, n), recv - cd)
    orig[m] = trunc_ms(o[m])
    occ[m] = orig[m]
    orig_ok[m] = True

    m = (basis == TB_RECEIVED) | (basis == TB_INVALID)  # original missing / unparsable
    has_sent = (basis == TB_INVALID) | (rng.random(n) < 0.5)
    sent[m] = trunc_ms(recv[m] + skew[m])
    sent_ok[m] = has_sent[m]

    m = basis == TB_RESET_FUTURE
    kind = rng.random(n) < 0.5
    m1 = m & kind  # sent_at earlier than original_at: corrected time lands after received_at
    orig[m1] = trunc_ms(recv[m1] - cd[m1] + skew[m1])
    sent[m1] = trunc_ms(orig[m1] - rng.integers(SEC, DAY, n)[m1])
    orig_ok[m1] = sent_ok[m1] = True
    m2 = m & ~kind  # no sent_at and original_at > received_at + 5 min
    orig[m2] = trunc_ms(recv[m2] + rng.integers(6 * MIN, 2 * DAY, n)[m2])
    orig_ok[m2] = True

    m = basis == TB_RESET_PAST  # corrected time older than received_at - 30 days
    orig[m] = trunc_ms(recv[m] - rng.integers(31 * DAY, 400 * DAY, n)[m] + skew[m])
    sent[m] = trunc_ms(recv[m] + skew[m])
    orig_ok[m] = sent_ok[m] = True
    return occ, orig, orig_ok, sent, sent_ok


def pick_cdf(rng: np.random.Generator, cdf: np.ndarray, n: int) -> np.ndarray:
    return np.minimum(np.searchsorted(cdf, rng.random(n), side="right"), len(cdf) - 1)


def ordinary_core(n, rng, P: Plan, cat: Catalog, slice_start, active_idx, active_cw):
    c: dict[str, np.ndarray] = {}
    ingest = slice_start + rng.integers(0, SLICE_US, n)
    pick = np.minimum(np.searchsorted(active_cw, rng.random(n) * active_cw[-1], side="right"),
                      len(active_idx) - 1)
    u = active_idx[pick]
    dev = P.u_dev_start[u] + (rng.random(n) * P.u_dev_count[u]).astype(np.int64)
    pipe = loguniform(rng, SEC, 150 * SEC, n)
    recv = ingest - pipe
    cd_client = client_delay(rng, n)
    cd_server = rng.integers(5 * MS, 2 * SEC, n)
    cand = P.u_server[u] & (rng.random(n) < SERVER_SHARE)
    is_server = cand & (recv - cd_server >= P.u_ident[u])
    direct = is_server & (rng.random(n) < DIRECT_SHARE_OF_SERVER)
    plat = P.d_platform[dev]
    cls = np.where(is_server, np.where(direct, CLS_DIRECT, CLS_SERVER),
                   np.where(plat == PL_WEB, CLS_WEB, CLS_MOBILE)).astype(np.int8)
    proto = P.u_proto[u]
    basis = pick_basis(rng, cls, proto)
    cd = np.where(is_server, cd_server, cd_client)
    occ, orig, orig_ok, sent, sent_ok = apply_time_basis(rng, basis, recv, cd)
    client = ~is_server
    identified = occ >= P.d_ident[dev]

    r = rng.random(n)
    ekind = np.full(n, EK_TRACK, np.int8)
    mob = cls == CLS_MOBILE
    ekind[mob & (r < SCREEN_SHARE)] = EK_SCREEN
    ekind[mob & (r >= SCREEN_SHARE) & (r < SCREEN_SHARE + GROUP_SHARE)] = EK_GROUP
    ekind[(cls == CLS_WEB) & (r < PAGE_SHARE)] = EK_PAGE
    track = ekind == EK_TRACK
    eidx = np.where(is_server, pick_cdf(rng, cat.server_cdf, n), pick_cdf(rng, cat.client_cdf, n))
    eidx = np.where(track, eidx, -1)
    special = np.where(ekind == EK_GROUP, SP_GROUP, SP_NONE).astype(np.int8)
    view = rng.integers(0, len(VIEWS), n)
    view = np.where((ekind == EK_PAGE) & (rng.random(n) < 0.1), len(VIEWS), view)  # unnamed page

    anon = P.d_anon[dev]
    as_user = is_server | identified
    distinct = np.where(as_user, u, anon)
    seg = proto == SEG
    known = P.u_ph_known[u]
    primary_anon = P.d_anon[P.u_dev_start[u]]
    dkind = np.where(
        seg, np.where(as_user, DK_USER, DK_ANON),
        np.where(client & known, np.where(identified, DK_USER, DK_ANON), DK_UNKNOWN),
    ).astype(np.int8)
    uid = np.where(seg, np.where(as_user, u, -1),
                   np.where(client & known & identified, u, -1))
    aid = np.where(seg, np.where(client, anon,
                                 np.where((cls == CLS_SERVER) & P.u_seg_obs[u], primary_anon, -1)),
                   np.where(client & known & ~identified, anon, -1))
    # Segment server SDK non-identify rows carrying both IDs emit an `observed` edge (subject to
    # per-day suppression, applied by the caller).
    obs = seg & (cls == CLS_SERVER) & (aid >= 0)
    efrom = np.where(obs, aid, -1)
    eto = np.where(obs, u, -1)
    etype = np.where(obs, ET_OBSERVED, -1)

    catg = rng.integers(0, len(CATEGORIES), n)
    rev = np.where(eidx == cat.order, np.array(REV_CENTS)[rng.integers(0, len(REV_CENTS), n)], 0)

    c.update(user=u, device=dev, cls=cls, proto=proto, ingest=ingest, recv=recv, occ=occ,
             orig=orig, sent=sent, basis=basis, ekind=ekind, eidx=eidx, special=special,
             distinct=distinct, dkind=dkind, uid=uid, aid=aid, cat=catg, rev=rev, efrom=efrom,
             eto=eto, etype=etype, view=view, group=(u * 7919) % 5000, orig_ok=orig_ok,
             sent_ok=sent_ok)

    # Same-timestamp funnel ties: a product_added cloned from a product_viewed(electronics) row
    # with an identical occurred_at (same tap batch). Exercises `>=` step ordering.
    s1 = np.flatnonzero(track & (eidx == cat.pv) & (catg == cat.elec))
    other = np.flatnonzero(track & client & ~np.isin(eidx, [cat.pv, cat.add, cat.order]))
    k = min(int(rng.binomial(len(s1), FUNNEL_TIE_SHARE)), len(other))
    if k:
        src = rng.choice(s1, k, replace=False)
        dst = rng.choice(other, k, replace=False)
        for key in CORE_INT + CORE_BOOL:
            c[key][dst] = c[key][src]
        c["eidx"][dst] = cat.add
    return c


def plan_core(P: Plan, lo: int, hi: int) -> dict[str, np.ndarray]:
    e = {k: v[lo:hi] for k, v in P.ev.items()}
    n = hi - lo
    dev = e["device"]
    plat = P.d_platform[dev]
    u = P.d_owner[dev]
    return dict(
        user=u, device=dev, cls=np.where(plat == PL_WEB, CLS_WEB, CLS_MOBILE).astype(np.int8),
        proto=P.u_proto[u], ingest=e["ingest"], recv=e["recv"], occ=e["occ"], orig=e["orig"],
        sent=e["sent"], basis=np.full(n, TB_CORRECTED, np.int8), ekind=e["ekind"],
        eidx=np.full(n, -1), special=e["special"], distinct=e["distinct"], dkind=e["dkind"],
        uid=e["uid"], aid=e["aid"], cat=np.zeros(n, np.int64), rev=np.zeros(n, np.int64),
        efrom=e["efrom"], eto=e["eto"], etype=e["etype"], view=np.full(n, -1),
        group=(u * 7919) % 5000, orig_ok=np.ones(n, bool), sent_ok=np.ones(n, bool),
    )


def concat_core(parts: list[dict[str, np.ndarray]]) -> dict[str, np.ndarray]:
    return {k: np.concatenate([np.asarray(p[k]) for p in parts]) for k in CORE_INT + CORE_BOOL}


def ts_array(v: np.ndarray, ok: np.ndarray | None = None) -> pa.Array:
    a = v.astype(np.int64).view("datetime64[us]")
    return pa.array(a, mask=None if ok is None else ~ok)


def take_str(values: list[str] | pa.Array, idx: np.ndarray, valid: np.ndarray | None = None):
    dictionary = values if isinstance(values, pa.Array) else pa.array(values, pa.string())
    ind = pa.array(np.where(valid, idx, 0) if valid is not None else idx, pa.int32(),
                   mask=None if valid is None else ~valid)
    return pc.take(dictionary, ind)


def nullable_actor_strings(P: Plan, actors: np.ndarray) -> pa.Array:
    ok = actors >= 0
    out = np.empty(len(actors), dtype=object)
    if ok.any():
        out[ok] = P.actor_strings(actors[ok])
    out[~ok] = None
    return pa.array(out, pa.string())


def render_values(key: str, n: int, rng: np.random.Generator, cat: Catalog, ctx: dict):
    if key == "category":
        return cat.categories[ctx["cat"]]
    if key == "product_id":
        return cat.product_ids[ctx["prod"]]
    if key == "sku":
        return cat.skus[ctx["prod"]]
    if key == "price":
        return cat.product_price[ctx["prod"]]
    if key == "revenue":
        return obj_arr([cat.rev_str[c] for c in ctx["rev"].tolist()])
    if key == "order_id":
        return obj_arr([f'"o_{x:012x}"' for x in rng.integers(0, 1 << 48, n).tolist()])
    if key == "coupon":
        v = cat.strings["coupon"][rng.integers(0, 4, n)]
        v[rng.random(n) < 0.7] = "null"
        return v
    if key in cat.strings:
        t = cat.strings[key]
        return t[rng.integers(0, len(t), n)]
    if key in INT_RANGES:
        lo, hi = INT_RANGES[key]
        x = rng.integers(lo, hi, n)
        return obj_arr(list(map(str, x.tolist()))) if hi > len(cat.int_str) else cat.int_str[x]
    if key == "duration_ms":
        return obj_arr(list(map(str, rng.integers(50, 600_000, n).tolist())))
    if key == "discount":
        return cat.discounts[rng.integers(0, len(cat.discounts), n)]
    if key == "rating":
        return cat.ratings[rng.integers(0, len(cat.ratings), n)]
    if key == "latency_s":
        return cat.ms_str[rng.integers(20, 9999, n)]
    if key in ("is_first_order", "logged_in", "is_promo", "push_enabled"):
        return cat.bools[(rng.random(n) < 0.6).astype(np.int64)]
    if key == "item":
        pr = ctx["prod"]
        return obj_arr([f'{{"id":{a},"name":{b},"price":{c}}}' for a, b, c in
                        zip(cat.product_ids[pr], cat.product_names[pr], cat.product_price[pr])])
    if key == "experiment":
        return cat.experiments[rng.integers(0, len(cat.experiments), n)]
    if key == "payment":
        return cat.payments[rng.integers(0, len(cat.payments), n)]
    raise KeyError(key)


def materialize(c: dict[str, np.ndarray], rng: np.random.Generator, P: Plan, cat: Catalog,
                p: Params, spec: TableSpec) -> pa.Table:
    """Turn core arrays into a table: schema columns + hidden `_` columns used for truth."""
    n = len(c["user"])
    cls, proto, ekind = c["cls"], c["proto"], c["ekind"]
    client = (cls == CLS_MOBILE) | (cls == CLS_WEB)
    mobile = cls == CLS_MOBILE
    web = cls == CLS_WEB
    ph = proto == PH
    seg = ~ph
    dev = c["device"]
    combo = P.d_combo[dev]
    geo = P.d_geo[dev]
    cols: dict[str, Any] = {}

    distinct_s = P.actor_strings(c["distinct"])
    uid_s = nullable_actor_strings(P, c["uid"])
    aid_s = nullable_actor_strings(P, c["aid"])

    # Session (PostHog clients only): stable per device per 30-minute window.
    sess_ok = ph & client
    sess = np.empty(n, dtype=object)
    if sess_ok.any():
        x = (P.d_anon[dev[sess_ok]].astype(U64) << U64(24)) ^ (c["occ"][sess_ok] // (30 * MIN)
                                                              ).astype(U64)
        x = x ^ U64(P.salt) ^ U64(0x5E55)
        sess[sess_ok] = uuid_strings(*uuid7_bits(
            (c["occ"][sess_ok] // (30 * MIN)) * 1800 * 1000 // 1, splitmix64(x),
            splitmix64(x + U64(7))))

    # ---- properties --------------------------------------------------------------------------
    body = np.full(n, "", dtype=object)
    track = ekind == EK_TRACK
    for e in np.unique(c["eidx"][track]).tolist():
        rows = np.flatnonzero(track & (c["eidx"] == e))
        m = len(rows)
        ctx = {"cat": c["cat"][rows], "rev": c["rev"][rows],
               "prod": rng.integers(0, cat.n_products, m)}
        parts = [render_values(k, m, rng, cat, ctx) for k in cat.keys[e]]
        fmt = cat.formats[e]
        body[rows] = [fmt % t for t in zip(*parts)]
    m = (ekind == EK_PAGE) & seg
    body[m] = cat.page_props[c["view"][m]]
    m = (ekind == EK_PAGE) & ph
    body[m] = cat.ph_page_props[c["view"][m]]
    m = (ekind == EK_IDENTIFY) & ph
    if m.any():
        body[m] = ['"$anon_distinct_id":"%s"' % s for s in
                   np.asarray(aid_s.to_pylist(), dtype=object)[m]]
    m = (ekind == EK_GROUP) & ph
    body[m] = ['"$group_key":"org_%d","$group_type":"company"' % g for g in c["group"][m].tolist()]
    m = (ekind == EK_ALIAS) & ph
    if m.any():
        body[m] = ['"alias":"%s"' % s for s in P.actor_strings(c["efrom"][m])]

    suffix = np.full(n, "", dtype=object)
    phc = np.flatnonzero(ph & client)
    if len(phc):
        k = len(phc)
        known = P.u_ph_known[c["user"][phc]]
        ident = c["dkind"][phc] == DK_USER
        is_mob = mobile[phc]
        net = cat.ph_network[geo[phc] * 2 + (rng.random(k) < 0.7)]
        flags = cat.flag_blocks[rng.integers(0, len(cat.flag_blocks), k)]
        grp = rng.random(k) < 0.2
        set_once = rng.random(k) < 0.03
        legacy = None
        if p.posthog_legacy_properties:
            lib, ver = SDK[(PH, CLS_MOBILE)]
            legacy = [f'{a},{b},{g},"$lib":"{lib}","$lib_version":"{ver}"' for a, b, g in zip(
                cat.combo_legacy[combo[phc]], cat.app_legacy[P.d_app[dev[phc]]],
                cat.geo_legacy[geo[phc]])]
        out = []
        groups = c["group"][phc].tolist()
        for j in range(k):
            s = '"$session_id":"' + sess[phc[j]] + '"'
            if known[j]:
                s += ',"$is_identified":' + ("true" if ident[j] else "false")
            if is_mob[j]:
                s += "," + net[j]
            s += "," + flags[j] + ',"$process_person_profile":true'
            if grp[j]:
                s += ',"$groups":{"company":"org_%d"}' % groups[j]
            if set_once[j]:
                s += ',"$set_once":{"first_app_version":"3.0.0"}'
            if legacy is not None:
                s += "," + legacy[j]
            out.append(s)
        suffix[phc] = out
    suffix[ph & (cls == CLS_SERVER)] = '"$geoip_disable":true'
    props = obj_arr(["{%s%s%s}" % (b, "," if b and s else "", s) for b, s in zip(body, suffix)])

    # ---- traits ------------------------------------------------------------------------------
    traits = np.empty(n, dtype=object)
    m = ekind == EK_IDENTIFY
    if m.any():
        idx = np.flatnonzero(m)
        plan_v = STRING_VALUES["plan"]
        traits[idx] = [
            '{"created_at":"%s","locale":"%s","plan":"%s","signup_source":"%s"}' % (
                us_iso_ms(o), GEOS[g][3], plan_v[u % 4], STRING_VALUES["source"][u % 6])
            for o, g, u in zip(c["occ"][idx].tolist(), geo[idx].tolist(), c["user"][idx].tolist())]
    m = ekind == EK_GROUP
    traits[m] = ['{"employees":%d,"industry":"retail","name":"Org %d","plan":"team"}' % (
        10 + g % 990, g) for g in c["group"][m].tolist()]

    # ---- context -----------------------------------------------------------------------------
    extra = np.full(n, "", dtype=object)
    m = (ekind == EK_GROUP) & seg
    extra[m] = [',"groupId":"org_%d"' % g for g in c["group"][m].tolist()]
    m = (ekind == EK_ALIAS) & seg
    if m.any():
        extra[m] = [',"previousId":"%s"' % s for s in P.actor_strings(c["aid"][m])]
    m = ph & mobile & (ekind == EK_TRACK) & (rng.random(n) < 0.8)
    extra[m] = [',"current_view_name":%s' % v for v in cat.view_q[c["view"][m]]]

    context = np.empty(n, dtype=object)
    wifi = (rng.random(n) < 0.7).astype(np.int64)
    m = np.flatnonzero(seg & mobile)
    if len(m):
        lib, ver = SDK[(SEG, CLS_MOBILE)]
        dev_id = uuid_strings(*uuid4_bits(
            splitmix64(P.d_anon[dev[m]].astype(U64) ^ U64(P.salt) ^ U64(0xD1)),
            splitmix64(P.d_anon[dev[m]].astype(U64) ^ U64(0xD2))))
        tpl = '{%s,"device":{"id":"%s",%s,"library":{"name":"' + lib + '","version":"' + ver \
            + '"},%s%s}'
        context[m] = [tpl % t for t in zip(cat.app_block[P.d_app[dev[m]]], dev_id,
                                           cat.combo_seg[combo[m]],
                                           cat.geo_seg[geo[m] * 2 + wifi[m]], extra[m])]
    m = np.flatnonzero(ph & mobile)
    if len(m):
        lib, ver = SDK[(PH, CLS_MOBILE)]
        tpl = '{%s,"device":{%s,"library":{"name":"' + lib + '","version":"' + ver + '"},%s%s}'
        context[m] = [tpl % t for t in zip(cat.app_block[P.d_app[dev[m]]], cat.combo_ph[combo[m]],
                                           cat.geo_ph[geo[m]], extra[m])]
    m = np.flatnonzero(seg & web)
    if len(m):
        lib, ver = SDK[(SEG, CLS_WEB)]
        tpl = '{"library":{"name":"' + lib + '","version":"' + ver + '"},%s,"page":%s,%s%s}'
        context[m] = [tpl % t for t in zip(cat.geo_web[geo[m]], cat.page_ctx[c["view"][m]],
                                           cat.combo_seg[combo[m]], extra[m])]
    m = np.flatnonzero(ph & web)
    if len(m):
        lib, ver = SDK[(PH, CLS_WEB)]
        tpl = '{"library":{"name":"' + lib + '","version":"' + ver + '"},%s,%s%s}'
        context[m] = [tpl % t for t in zip(cat.geo_web[geo[m]], cat.combo_ph[combo[m]], extra[m])]
    for pr in (SEG, PH):
        lib, ver = SDK[(pr, CLS_SERVER)]
        context[(proto == pr) & (cls == CLS_SERVER)] = (
            '{"library":{"name":"' + lib + '","version":"' + ver + '"}}')
    context[cls == CLS_DIRECT] = "{}"

    # ---- event ids -----------------------------------------------------------------------------
    hi = rng.integers(0, np.iinfo(np.uint64).max, n, dtype=np.uint64, endpoint=True)
    lo = rng.integers(0, np.iinfo(np.uint64).max, n, dtype=np.uint64, endpoint=True)
    h4, l4 = uuid4_bits(hi, lo)
    ms = np.where(c["orig_ok"], c["orig"], c["occ"]) // MS
    h7, l7 = uuid7_bits(ms, hi, lo)
    use7 = ph
    event_id = uuid_strings(np.where(use7, h7, h4), np.where(use7, l7, l4))
    direct = np.flatnonzero(cls == CLS_DIRECT)
    if len(direct):
        names = cat.names
        for j in direct.tolist():
            if c["orig_ok"][j]:
                kind_name = (names[c["eidx"][j]] if ekind[j] == EK_TRACK
                             else KIND_EVENT_NAME[ekind[j]])
                canon = json.dumps({"properties": json.loads(props[j]), "traits": None},
                                   sort_keys=True, separators=(",", ":"), ensure_ascii=False)
                src = "\x1f".join([p.project_id, PROTOCOLS[proto[j]], distinct_s[j],
                                   EVENT_KINDS[ekind[j]], kind_name, us_iso_ms(c["orig"][j]),
                                   canon])
                event_id[j] = "h1:" + hashlib.sha256(src.encode()).hexdigest()[:32]
            else:
                event_id[j] = "r1:" + event_id[j]

    # ---- assemble --------------------------------------------------------------------------------
    platform = np.where(mobile, P.d_platform[dev],
                        np.where(web, PL_WEB, np.where(cls == CLS_SERVER, PL_SERVER, PL_UNKNOWN)))
    name_idx = np.where(ekind == EK_TRACK, c["eidx"], 0)
    for k, off in cat.kind_name_offset.items():
        name_idx = np.where(ekind == k, off, name_idx)
    view_ok = (ekind == EK_SCREEN) | ((ekind == EK_PAGE) & (c["view"] < len(VIEWS)))
    country_ok = client & (rng.random(n) >= 0.01)  # ~1% T1/XX -> NULL
    sdk_ok = cls != CLS_DIRECT
    sdk_key = proto.astype(np.int64) * 3 + np.minimum(cls, CLS_SERVER)
    sdk_names = [SDK[(pr, cl)][0] for pr in (SEG, PH) for cl in (CLS_MOBILE, CLS_WEB, CLS_SERVER)]
    sdk_vers = [SDK[(pr, cl)][1] for pr in (SEG, PH) for cl in (CLS_MOBILE, CLS_WEB, CLS_SERVER)]

    cols["__ingest_ts"] = ts_array(c["ingest"])
    cols["project_id"] = pa.array(np.full(n, p.project_id, dtype=object), pa.string())
    cols["event_id"] = pa.array(event_id, pa.string())
    cols["received_at"] = ts_array(c["recv"])
    cols["occurred_at"] = ts_array(c["occ"])
    cols["original_at"] = ts_array(c["orig"], c["orig_ok"])
    cols["sent_at"] = ts_array(c["sent"], c["sent_ok"])
    cols["time_basis"] = take_str(TIME_BASES, c["basis"])
    cols["event_kind"] = take_str(EVENT_KINDS, ekind)
    cols["event_name"] = take_str(cat.event_name_arr, name_idx)
    cols["view_name"] = take_str(VIEWS, np.minimum(c["view"], len(VIEWS) - 1), view_ok)
    # Web columns (page_host, page_path, referrer_host): not synthesised. They are NULL on
    # every row, the web share included. See "Differences from the current mapping" in README.md.
    for web_column in ("page_host", "page_path", "referrer_host"):
        cols[web_column] = pa.nulls(n, pa.string())
    cols["distinct_id"] = pa.array(distinct_s, pa.string())
    cols["distinct_id_kind"] = take_str(DISTINCT_KINDS, c["dkind"])
    cols["user_id"] = uid_s
    cols["anonymous_id"] = aid_s
    cols["session_id"] = pa.array(sess, pa.string())
    cols["platform"] = take_str(PLATFORMS, platform)
    cols["os_name"] = take_str(cat.combo_os_name, combo, client)
    cols["os_version"] = take_str(cat.combo_os_version, combo, client)
    cols["app_version"] = take_str(cat.app_version, P.d_app[dev], mobile)
    cols["country_code"] = take_str(cat.geo_country, geo, country_ok)
    cols["properties"] = pa.array(props, pa.string())
    cols["traits"] = pa.array(traits, pa.string())
    cols["context"] = pa.array(context, pa.string())
    cols["source_protocol"] = take_str(PROTOCOLS, proto)
    cols["sdk_name"] = take_str(sdk_names, sdk_key, sdk_ok)
    cols["sdk_version"] = take_str(sdk_vers, sdk_key, sdk_ok)
    cols["normalization_version"] = pa.array(np.full(n, NORMALIZATION_VERSION, np.int32))

    missing = set(spec.names) - set(cols)
    extra_cols = set(cols) - set(spec.names)
    if missing or extra_cols:
        raise SystemExit(f"schema drift: events columns missing={sorted(missing)} "
                         f"unknown={sorted(extra_cols)}; update generate.py")
    arrays = [cols[name].cast(ARROW_TYPES[spec.col(name).type]) for name in spec.names]
    hidden = {
        "_actor": pa.array(c["distinct"].astype(np.int64)),
        "_eidx": pa.array(c["eidx"].astype(np.int16)),
        "_ekind": pa.array(ekind.astype(np.int8)),
        "_cat": pa.array(c["cat"].astype(np.int8)),
        "_rev": pa.array(c["rev"].astype(np.int64)),
        "_dup": pa.array(np.zeros(n, np.int8)),
        "_efrom": pa.array(c["efrom"].astype(np.int64)),
        "_eto": pa.array(c["eto"].astype(np.int64)),
        "_etype": pa.array(c["etype"].astype(np.int8)),
        "_proto": pa.array(proto.astype(np.int8)),
        "_basis": pa.array(c["basis"].astype(np.int8)),
    }
    return pa.Table.from_arrays(arrays + list(hidden.values()),
                                names=spec.names + list(hidden.keys()))


def ts_np(t: pa.Table, name: str) -> tuple[np.ndarray, np.ndarray]:
    col = t.column(name)
    ok = pc.is_valid(col).to_numpy(zero_copy_only=False)
    v = pc.fill_null(col.cast(pa.int64()), 0).to_numpy(zero_copy_only=False)
    return v, ok


def build_dups(t: pa.Table, idx: np.ndarray, rng: np.random.Generator, day_end: int,
               has_next: bool) -> pa.Table:
    """Re-send copies of rows `idx`: same event_id and payload, later delivery."""
    d = t.take(pa.array(idx, pa.int64()))
    n = len(idx)
    R, _ = ts_np(d, "received_at")
    ingest, _ = ts_np(d, "__ingest_ts")
    occ, _ = ts_np(d, "occurred_at")
    S, s_ok = ts_np(d, "sent_at")
    basis = d.column("_basis").to_numpy()
    # Client retry: a new request, so received_at moves; sent_at moves with it and occurred_at
    # (received - (sent - original)) is unchanged. Only corrected/client rows keep occurred_at.
    retry = (rng.random(n) < RETRY_SHARE) & np.isin(basis, [TB_CORRECTED, TB_CLIENT])
    delta = loguniform(rng, SEC, 6 * HOUR, n)
    R2 = R + delta
    # Never before the original's __ingest_ts: keeps the copy in the same or a later partition
    # and slice. The lag stays < 10 min because ingest - R2 <= ingest - R.
    I2 = np.maximum(R2 + loguniform(rng, SEC, 150 * SEC, n), ingest)
    retry &= occ >= R2 - OCCURRED_PAST_LIMIT
    if not has_next:
        retry &= I2 < day_end
    # Pipeline replay: same received_at, a later __ingest_ts (still < received_at + 10 min).
    I_rep = np.minimum(ingest + loguniform(rng, SEC, 300 * SEC, n), R + INGEST_LAG_LIMIT - 1)
    if not has_next:
        I_rep = np.minimum(I_rep, day_end - 1)
    I_rep = np.maximum(I_rep, ingest)
    newR = np.where(retry, R2, R)
    newI = np.where(retry, I2, I_rep)
    newS = np.where(retry & s_ok, S + delta, S)
    names = d.column_names
    d = d.set_column(names.index("received_at"), "received_at", ts_array(newR))
    d = d.set_column(names.index("__ingest_ts"), "__ingest_ts", ts_array(newI))
    d = d.set_column(names.index("sent_at"), "sent_at", ts_array(newS, s_ok))
    d = d.set_column(names.index("_dup"), "_dup", pa.array(np.where(retry, 2, 1).astype(np.int8)))
    return d


def edges_from_events(t: pa.Table, P: Plan, spec: TableSpec) -> pa.Table:
    etype = t.column("_etype").to_numpy()
    sel = np.flatnonzero(etype >= 0)
    s = t.take(pa.array(sel, pa.int64()))

    def col(name: str) -> pa.Array:
        return s.column(name).combine_chunks()

    cols = {
        "__ingest_ts": col("__ingest_ts"),  # same Pipelines write as the source event (README)
        "project_id": col("project_id"),
        "from_id": pa.array(P.actor_strings(col("_efrom").to_numpy()), pa.string()),
        "to_id": pa.array(P.actor_strings(col("_eto").to_numpy()), pa.string()),
        "received_at": col("received_at"),
        "occurred_at": col("occurred_at"),
        "event_id": col("event_id"),
        "edge_type": take_str(EDGE_TYPES, etype[sel]),
        "source_protocol": col("source_protocol"),
        "normalization_version": col("normalization_version"),
    }
    if set(cols) != set(spec.names):
        raise SystemExit(f"schema drift: identity_edges columns {sorted(spec.names)} vs "
                         f"generator {sorted(cols)}; update generate.py")
    return pa.Table.from_arrays([cols[n].cast(ARROW_TYPES[spec.col(n).type]) for n in spec.names],
                                names=spec.names)


def check_table(t: pa.Table, spec: TableSpec) -> None:
    """Cheap generation-time guard: required columns non-null, enum columns in range."""
    for col in spec.columns:
        a = t.column(col.name)
        if col.required and a.null_count:
            raise AssertionError(f"{spec.name}.{col.name}: {a.null_count} NULLs in required column")
        if col.enum is not None:
            bad = pc.sum(pc.invert(pc.is_in(a.drop_null(), value_set=pa.array(col.enum)))).as_py()
            if bad:
                raise AssertionError(f"{spec.name}.{col.name}: {bad} values outside enum")


class RollingWriter:
    def __init__(self, directory: Path, prefix: str, schema: pa.Schema, p: Params):
        self.dir = directory
        self.prefix = prefix
        self.schema = schema
        self.target = int(p.target_file_mb * 1024 * 1024)
        self.rg_rows = p.row_group_rows
        self.compression = p.compression
        self.buf: list[pa.Table] = []
        self.buf_rows = 0
        self.fh = None
        self.writer: pq.ParquetWriter | None = None
        self.files: list[dict[str, Any]] = []
        self.cur_rows = 0

    def write(self, t: pa.Table) -> None:
        if len(t) == 0:
            return
        self.buf.append(t)
        self.buf_rows += len(t)
        while self.buf_rows >= self.rg_rows:
            self._flush(self.rg_rows)

    def _flush(self, rows: int) -> None:
        t = pa.concat_tables(self.buf)
        head, tail = t.slice(0, rows), t.slice(rows)
        self.buf = [tail] if len(tail) else []
        self.buf_rows = len(tail)
        if self.writer is None:
            self.dir.mkdir(parents=True, exist_ok=True)
            path = self.dir / f"{self.prefix}-{len(self.files):05d}.parquet"
            self.fh = open(path, "wb")
            self.writer = pq.ParquetWriter(self.fh, self.schema, compression=self.compression)
            self.files.append({"path": str(path), "rows": 0})
            self.cur_rows = 0
        self.writer.write_table(head.cast(self.schema), row_group_size=len(head))
        self.files[-1]["rows"] += len(head)
        if self.fh.tell() >= self.target:
            self._close_file()

    def _close_file(self) -> None:
        if self.writer is not None:
            self.writer.close()
            self.fh.close()
            self.files[-1]["bytes"] = os.path.getsize(self.files[-1]["path"])
            self.writer = None
            self.fh = None

    def close(self) -> list[dict[str, Any]]:
        if self.buf_rows:
            self._flush(self.buf_rows)
        self._close_file()
        return self.files


# ---------------------------------------------------------------------------------------------
# Per-day worker
# ---------------------------------------------------------------------------------------------

_W: dict[str, Any] = {}


def init_state(p: Params, out: Path, schema_dir: Path) -> None:
    cat = Catalog()
    _W.update(params=p, out=out, catalog=cat, plan=build_plan(p, cat),
              events=load_spec(schema_dir, "events"), edges=load_spec(schema_dir, "identity_edges"))


def _pool_init(p: Params, out: str, schema_dir: str) -> None:
    init_state(p, Path(out), Path(schema_dir))


def daily_allocation(p: Params, P: Plan) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    n_days = len(p.days)
    ident_day = np.bincount((P.ev["ingest"] - p.range_start_us) // DAY, minlength=n_days)
    unique = allocate(p.rows, day_weights(p))
    ordinary = unique - ident_day
    if (ordinary < 0).any():
        d = int(np.argmin(ordinary))
        raise SystemExit(
            f"--rows {p.rows} is too small for --users {p.users}: day {p.days[d]} needs "
            f"{int(ident_day[d])} identity events but only gets {int(unique[d])} rows. "
            "Raise --rows or lower --users.")
    dups = allocate(p.dup_total, unique)
    return unique, ordinary, dups


class Stats:
    """Ground-truth accumulators for one day-worker."""

    def __init__(self, n_actors: int, p: Params):
        self.rows: dict[int, int] = defaultdict(int)  # by day index
        self.edge_rows: dict[int, int] = defaultdict(int)
        self.edge_types = np.zeros(3, np.int64)
        self.unique_rows = 0
        self.dup_replay = 0
        self.dup_retry = 0
        self.by_proto = np.zeros(2, np.int64)
        self.bytes_by_proto = np.zeros(2, np.int64)
        self.basis = np.zeros(6, np.int64)
        self.kinds = np.zeros(6, np.int64)
        self.actors = np.zeros(n_actors, bool)
        self.funnel: list[tuple[np.ndarray, np.ndarray, np.ndarray]] = []
        self.edges: list[tuple[np.ndarray, ...]] = []
        self.rev_naive = 0
        self.rev_dedup = 0
        self.purchase_rows = 0
        self.purchase_unique = 0
        self.w0, self.w1 = p.range_start_us, p.range_end_us

    def add(self, t: pa.Table, day_index: int, cat: Catalog, edges: pa.Table) -> None:
        n = len(t)
        self.rows[day_index] += n
        self.edge_rows[day_index] += len(edges)
        dup = t.column("_dup").to_numpy()
        self.unique_rows += int((dup == 0).sum())
        self.dup_replay += int((dup == 1).sum())
        self.dup_retry += int((dup == 2).sum())
        proto = t.column("_proto").to_numpy().astype(np.int64)
        self.by_proto += np.bincount(proto, minlength=2)
        self.basis += np.bincount(t.column("_basis").to_numpy().astype(np.int64), minlength=6)
        ekind = t.column("_ekind").to_numpy()
        self.kinds += np.bincount(ekind.astype(np.int64), minlength=6)
        size = np.zeros(n, np.int64)
        for f in t.schema:
            if f.name.startswith("_"):
                continue
            col = t.column(f.name)
            if pa.types.is_string(f.type):
                size += pc.fill_null(pc.binary_length(col), 0).to_numpy(zero_copy_only=False)
            else:
                width = 8 if pa.types.is_timestamp(f.type) else 4
                size += pc.is_valid(col).to_numpy(zero_copy_only=False).astype(np.int64) * width
        self.bytes_by_proto += np.bincount(proto, weights=size, minlength=2).astype(np.int64)
        actor = t.column("_actor").to_numpy()
        self.actors[actor] = True
        eidx = t.column("_eidx").to_numpy()
        occ, _ = ts_np(t, "occurred_at")
        catg = t.column("_cat").to_numpy()
        in_w = (occ >= self.w0) & (occ < self.w1) & (ekind == EK_TRACK)
        step = np.full(n, -1, np.int8)
        step[in_w & (eidx == cat.pv) & (catg == cat.elec)] = 0
        step[in_w & (eidx == cat.add)] = 1
        step[in_w & (eidx == cat.order)] = 2
        m = step >= 0
        self.funnel.append((actor[m].astype(np.int32), step[m], occ[m]))
        rev = t.column("_rev").to_numpy()
        pm = (eidx == cat.order) & (ekind == EK_TRACK)
        self.rev_naive += int(rev[pm].sum())
        self.rev_dedup += int(rev[pm & (dup == 0)].sum())
        self.purchase_rows += int(pm.sum())
        self.purchase_unique += int((pm & (dup == 0)).sum())
        if len(edges):
            et = t.column("_etype").to_numpy()
            sel = et >= 0
            recv, _ = ts_np(t, "received_at")
            self.edges.append((t.column("_efrom").to_numpy()[sel], t.column("_eto").to_numpy()[sel],
                               recv[sel], et[sel]))
            self.edge_types += np.bincount(et[sel].astype(np.int64), minlength=3)


def day_dir(out: Path, table: str, d: dt.date) -> Path:
    return out / table / f"{PARTITION_DIR}={d.isoformat()}"


def gen_day(di: int) -> dict[str, Any]:
    p: Params = _W["params"]
    P: Plan = _W["plan"]
    cat: Catalog = _W["catalog"]
    ev_spec: TableSpec = _W["events"]
    ed_spec: TableSpec = _W["edges"]
    out: Path = _W["out"]
    days = p.days
    day = days[di]
    day_start = p.range_start_us + di * DAY
    day_end = day_start + DAY
    has_next = di + 1 < len(days)
    _, ordinary, dups = daily_allocation(p, P)
    ev_schema, ed_schema = ev_spec.arrow_schema(), ed_spec.arrow_schema()

    active = np.flatnonzero((P.u_first <= di) & (P.u_last >= di))
    if len(active) == 0:
        active = np.flatnonzero(P.u_first <= di)
    if len(active) == 0:
        active = np.arange(P.n_users)
    active_cw = np.cumsum(P.u_weight[active])

    ev_lo = np.searchsorted(P.ev["ingest"], day_start + np.arange(SLICES_PER_DAY + 1) * SLICE_US)
    ident_s = np.diff(ev_lo)
    ord_s = allocate(int(ordinary[di]), slice_weights())
    dup_s = allocate(int(dups[di]), ord_s + ident_s)

    w_ev = RollingWriter(day_dir(out, "events", day), "part", ev_schema, p)
    w_ed = RollingWriter(day_dir(out, "identity_edges", day), "part", ed_schema, p)
    stats = Stats(P.n_actors, p)
    pending: dict[int, list[pa.Table]] = defaultdict(list)
    carry: list[pa.Table] = []
    seen_obs: set[tuple[int, int]] = set()
    carried = 0

    for s in range(SLICES_PER_DAY):
        rng = np.random.default_rng(np.random.SeedSequence([p.seed, 1, di, s]))
        parts = []
        if ord_s[s]:
            parts.append(ordinary_core(int(ord_s[s]), rng, P, cat, day_start + s * SLICE_US,
                                       active, active_cw))
        if ident_s[s]:
            parts.append(plan_core(P, int(ev_lo[s]), int(ev_lo[s + 1])))
        if parts:
            core = concat_core(parts)
            obs = np.flatnonzero(core["etype"] == ET_OBSERVED)
            for j in obs.tolist():  # isolate-local LRU: one observed edge per pair per day
                key = (int(core["efrom"][j]), int(core["eto"][j]))
                if key in seen_obs:
                    core["etype"][j] = core["efrom"][j] = core["eto"][j] = -1
                else:
                    seen_obs.add(key)
            tbl = materialize(core, rng, P, cat, p, ev_spec)
            if dup_s[s]:
                drng = np.random.default_rng(np.random.SeedSequence([p.seed, 2, di, s]))
                n_u = len(tbl)
                k = int(min(dup_s[s], n_u))
                idx = drng.choice(n_u, k, replace=False)
                purchases = np.flatnonzero((tbl.column("_eidx").to_numpy() == cat.order)
                                           & (tbl.column("_ekind").to_numpy() == EK_TRACK))
                if len(purchases) and not np.isin(idx, purchases).any():
                    idx[0] = purchases[drng.integers(0, len(purchases))]
                dtbl = build_dups(tbl, np.sort(idx), drng, day_end, has_next)
                di_ingest, _ = ts_np(dtbl, "__ingest_ts")
                target = (di_ingest - day_start) // SLICE_US
                if (target < s).any():
                    raise AssertionError("duplicate scheduled before its original's slice")
                for tgt in np.unique(target).tolist():
                    sub = dtbl.filter(pa.array(target == tgt))
                    if tgt >= SLICES_PER_DAY:
                        carry.append(sub)
                    else:
                        pending[tgt].append(sub)
            out_parts = [tbl] + pending.pop(s, [])
        else:
            out_parts = pending.pop(s, [])
        if not out_parts:
            continue
        t = pa.concat_tables(out_parts)
        t = t.take(pc.sort_indices(t, sort_keys=[("__ingest_ts", "ascending")]))
        check_table(t, ev_spec)
        edges = edges_from_events(t, P, ed_spec)
        check_table(edges, ed_spec)
        stats.add(t, di, cat, edges)
        w_ev.write(t.select(ev_spec.names))
        w_ed.write(edges)

    files = w_ev.close() + w_ed.close()
    if carry:
        t = pa.concat_tables(carry)
        t = t.take(pc.sort_indices(t, sort_keys=[("__ingest_ts", "ascending")]))
        check_table(t, ev_spec)
        edges = edges_from_events(t, P, ed_spec)
        check_table(edges, ed_spec)
        stats.add(t, di + 1, cat, edges)
        carried = len(t)
        prefix = f"carry-from-{day.isoformat()}"
        cw_ev = RollingWriter(day_dir(out, "events", days[di + 1]), prefix, ev_schema, p)
        cw_ev.write(t.select(ev_spec.names))
        cw_ed = RollingWriter(day_dir(out, "identity_edges", days[di + 1]), prefix, ed_schema, p)
        cw_ed.write(edges)
        files += cw_ev.close() + cw_ed.close()

    def cat_or_empty(items, dtypes):
        if not items:
            return tuple(np.zeros(0, d) for d in dtypes)
        return tuple(np.concatenate([it[j] for it in items]) for j in range(len(dtypes)))

    return {
        "day_index": di,
        "rows": dict(stats.rows),
        "edge_rows": dict(stats.edge_rows),
        "edge_types": stats.edge_types,
        "unique_rows": stats.unique_rows,
        "dup_replay": stats.dup_replay,
        "dup_retry": stats.dup_retry,
        "carried": carried,
        "by_proto": stats.by_proto,
        "bytes_by_proto": stats.bytes_by_proto,
        "basis": stats.basis,
        "kinds": stats.kinds,
        "actors": np.packbits(stats.actors),
        "funnel": cat_or_empty(stats.funnel, (np.int32, np.int8, np.int64)),
        "edges": cat_or_empty(stats.edges, (np.int64, np.int64, np.int64, np.int8)),
        "rev_naive": stats.rev_naive,
        "rev_dedup": stats.rev_dedup,
        "purchase_rows": stats.purchase_rows,
        "purchase_unique": stats.purchase_unique,
        "files": files,
    }


# ---------------------------------------------------------------------------------------------
# Ground truth
# ---------------------------------------------------------------------------------------------


def resolve_identities(P: Plan, efrom, eto, erecv, etype) -> tuple[np.ndarray, dict[str, Any]]:
    """Standard merge (brief 6.3): first identify/observed edge per from_id by
    (received_at, to_id), dropping from_ids that appear as any to_id. Returns actor -> person."""
    person = np.arange(P.n_actors, dtype=np.int64)
    to_set = np.unique(eto)
    m = (etype == ET_IDENTIFY) | (etype == ET_OBSERVED)
    f, t, r = efrom[m], eto[m], erecv[m]
    info: dict[str, Any] = {"from_ids_with_edges": 0, "resolved_from_ids": 0,
                            "excluded_by_not_in": 0}
    if len(f) == 0:
        return person, info
    uniq_to = np.unique(t)
    to_rank_sorted = np.argsort(P.actor_strings(uniq_to).astype(str), kind="stable")
    rank_of = np.empty(len(uniq_to), np.int64)
    rank_of[to_rank_sorted] = np.arange(len(uniq_to))
    t_rank = rank_of[np.searchsorted(uniq_to, t)]
    order = np.lexsort((t_rank, r, f))
    f, t = f[order], t[order]
    first = np.ones(len(f), bool)
    first[1:] = f[1:] != f[:-1]
    ff, ft = f[first], t[first]
    keep = ~np.isin(ff, to_set)
    person[ff[keep]] = ft[keep]
    info.update(from_ids_with_edges=int(len(ff)), resolved_from_ids=int(keep.sum()),
                excluded_by_not_in=int((~keep).sum()))
    return person, info


def funnel_counts(actor: np.ndarray, step: np.ndarray, t: np.ndarray, n: int) -> list[int]:
    t1 = np.full(n, NEVER, np.int64)
    m = step == 0
    np.minimum.at(t1, actor[m], t[m])
    t2 = np.full(n, NEVER, np.int64)
    m = (step == 1) & (t1[actor] != NEVER) & (t >= t1[actor])
    np.minimum.at(t2, actor[m], t[m])
    m = (step == 2) & (t2[actor] != NEVER) & (t >= t2[actor])
    return [int((t1 != NEVER).sum()), int((t2 != NEVER).sum()), int(len(np.unique(actor[m])))]


def hard_case_report(P: Plan, efrom, eto, erecv, etype, person) -> dict[str, Any]:
    out: dict[str, Any] = {}
    std = (etype == ET_IDENTIFY) | (etype == ET_OBSERVED)
    f, t, r = efrom[std], eto[std], erecv[std]
    # Shared devices: anonymous from_id linked to >= 2 distinct to_ids.
    anon_lo, anon_hi = P.n_users, P.n_users + P.n_anon
    pairs = np.unique(np.stack([f, t], axis=1), axis=0) if len(f) else np.zeros((0, 2), np.int64)
    pf, pcount = np.unique(pairs[:, 0], return_counts=True)
    fan = pf[(pcount >= 2) & (pf >= anon_lo) & (pf < anon_hi)].tolist()
    order = np.argsort(f, kind="stable")
    fs, ts_, rs = f[order], t[order], r[order]
    shared = []
    for a in fan:
        lo, hi = np.searchsorted(fs, a, "left"), np.searchsorted(fs, a, "right")
        links: dict[int, int] = {}
        for to, rc in zip(ts_[lo:hi].tolist(), rs[lo:hi].tolist()):
            links[to] = min(links.get(to, NEVER), rc)
        first_recv = min(links.values())
        tied = [to for to, rc in links.items() if rc == first_recv]
        shared.append({
            "from_id": str(P.actor_strings(np.array([a]))[0]),
            "links": sorted(({"to_id": str(P.actor_strings(np.array([to]))[0]),
                              "first_received_at": us_iso(rc)} for to, rc in links.items()),
                            key=lambda x: (x["first_received_at"], x["to_id"])),
            "same_received_at_tie": len(tied) > 1,
            "resolved_to_id": str(P.actor_strings(np.array([person[a]]))[0]),
        })
    out["shared_devices"] = shared
    # Cycles: x -> y and y -> x among standard edges.
    pset = {(a, b) for a, b in pairs.tolist()}
    cyc = sorted({tuple(sorted((a, b))) for a, b in pset if (b, a) in pset})
    out["cycles"] = [{"a": str(P.actor_strings(np.array([a]))[0]),
                      "b": str(P.actor_strings(np.array([b]))[0]),
                      "a_resolves_to": str(P.actor_strings(np.array([person[a]]))[0]),
                      "b_resolves_to": str(P.actor_strings(np.array([person[b]]))[0])}
                     for a, b in cyc]
    # Alias decoys: from_ids with alias edges; standard merging must ignore those edges.
    al = etype == ET_ALIAS
    decoys = []
    for a, b in sorted({(int(x), int(y)) for x, y in zip(efrom[al], eto[al])}):
        decoys.append({"from_id": str(P.actor_strings(np.array([a]))[0]),
                       "alias_to_id": str(P.actor_strings(np.array([b]))[0]),
                       "resolved_to_id": str(P.actor_strings(np.array([person[a]]))[0])})
    out["alias_edges"] = decoys
    out["counts"] = {"shared_devices": len(shared),
                     "shared_device_ties": sum(1 for s in shared if s["same_received_at_tie"]),
                     "cycles": len(out["cycles"]), "alias_edges": len(decoys)}
    return out


def build_ground_truth(p: Params, P: Plan, cat: Catalog, results: list[dict[str, Any]],
                       ev_spec: TableSpec, ed_spec: TableSpec) -> dict[str, Any]:
    days = p.days
    rows = np.zeros(len(days), np.int64)
    edge_rows = np.zeros(len(days), np.int64)
    carried = np.zeros(len(days), np.int64)
    agg = defaultdict(int)
    vec = defaultdict(lambda: 0)
    actors = np.zeros(P.n_actors, bool)
    funnel, edges = [], []
    for res in results:
        for d, k in res["rows"].items():
            rows[d] += k
        for d, k in res["edge_rows"].items():
            edge_rows[d] += k
        carried[res["day_index"]] = res["carried"]
        for k in ("unique_rows", "dup_replay", "dup_retry", "rev_naive", "rev_dedup",
                  "purchase_rows", "purchase_unique"):
            agg[k] += res[k]
        for k in ("by_proto", "bytes_by_proto", "basis", "kinds", "edge_types"):
            vec[k] = vec[k] + res[k]
        actors |= np.unpackbits(res["actors"], count=P.n_actors).astype(bool)
        funnel.append(res["funnel"])
        edges.append(res["edges"])
    fa, fs, ft = (np.concatenate([f[j] for f in funnel]) for j in range(3))
    efrom, eto, erecv, etype = (np.concatenate([e[j] for e in edges]) for j in range(4))
    person, res_info = resolve_identities(P, efrom, eto, erecv, etype)
    total = int(rows.sum())
    dup_rows = agg["dup_replay"] + agg["dup_retry"]

    # Distinct event_ids per day dir: rows minus duplicates whose original sits in the same day.
    # Carried duplicates (original on day d, copy on d+1) are distinct within d+1. A worker's
    # dup counters include the rows it carried into d+1, so subtract those.
    same_day_dups = np.zeros(len(days), np.int64)
    for res in results:
        same_day_dups[res["day_index"]] = res["dup_replay"] + res["dup_retry"] - res["carried"]
    distinct_by_day = rows - same_day_dups
    months: dict[str, dict[str, int]] = {}
    for i, d in enumerate(days):
        key = d.strftime("%Y-%m")
        mth = months.setdefault(key, {"rows": 0, "distinct_event_ids": 0})
        mth["rows"] += int(rows[i])
        mth["distinct_event_ids"] += int(distinct_by_day[i])
        if i + 1 < len(days) and days[i + 1].strftime("%Y-%m") == key:
            mth["distinct_event_ids"] -= int(carried[i])

    raw = funnel_counts(fa.astype(np.int64), fs, ft, P.n_actors)
    merged = funnel_counts(person[fa], fs, ft, P.n_actors)
    seen = np.flatnonzero(actors)
    window = {"start": us_iso(p.range_start_us), "end": us_iso(p.range_end_us)}
    gt = {
        "generator_version": GENERATOR_VERSION,
        "schema_sha256": {"events": ev_spec.sha256, "identity_edges": ed_spec.sha256},
        "params": asdict(p),
        "window": window,
        "events": {
            "total_rows": total,
            "distinct_event_ids": agg["unique_rows"],
            "duplicate_rows": dup_rows,
            "duplicate_rows_pipeline_replay": agg["dup_replay"],
            "duplicate_rows_client_retry": agg["dup_retry"],
            "duplicate_rows_in_next_day_partition": int(carried.sum()),
            "rows_by_ingest_day": {d.isoformat(): int(rows[i]) for i, d in enumerate(days)},
            "distinct_event_ids_by_ingest_day": {d.isoformat(): int(distinct_by_day[i])
                                                 for i, d in enumerate(days)},
            "by_ingest_month": months,
            "rows_by_source_protocol": {PROTOCOLS[i]: int(vec["by_proto"][i]) for i in range(2)},
            "rows_by_time_basis": {TIME_BASES[i]: int(vec["basis"][i]) for i in range(6)},
            "rows_by_event_kind": {EVENT_KINDS[i]: int(vec["kinds"][i]) for i in range(6)},
            "distinct_distinct_ids": int(len(seen)),
            "distinct_persons_merged": int(len(np.unique(person[seen]))),
        },
        "identity_edges": {
            "total_rows": int(edge_rows.sum()),
            "rows_by_ingest_day": {d.isoformat(): int(edge_rows[i]) for i, d in enumerate(days)},
            "rows_by_edge_type": {EDGE_TYPES[i]: int(vec["edge_types"][i]) for i in range(3)},
            **res_info,
        },
        "funnel": {
            "steps": [
                {"event_name": FUNNEL_EVENTS[0], "filter": f"category = '{FUNNEL_CATEGORY}'"},
                {"event_name": FUNNEL_EVENTS[1], "filter": None},
                {"event_name": FUNNEL_EVENTS[2], "filter": None},
            ],
            "occurred_at_window": window,
            "raw_distinct_id": dict(zip(["step1", "step2", "step3"], raw)),
            "merged_person": dict(zip(["step1", "step2", "step3"], merged)),
        },
        "revenue": {
            "event_name": REVENUE_EVENT,
            "sum_cents_dedup": agg["rev_dedup"],
            "sum_dedup": cents_str(agg["rev_dedup"]),
            "sum_cents_naive": agg["rev_naive"],
            "purchase_rows": agg["purchase_rows"],
            "purchase_distinct_event_ids": agg["purchase_unique"],
            "duplicate_purchase_rows": agg["purchase_rows"] - agg["purchase_unique"],
        },
        "hard_cases": hard_case_report(P, efrom, eto, erecv, etype, person),
    }
    return gt


# ---------------------------------------------------------------------------------------------
# Validation and profiling (read generated files back)
# ---------------------------------------------------------------------------------------------


class Findings:
    def __init__(self) -> None:
        self.errors: dict[str, int] = defaultdict(int)
        self.examples: dict[str, list[str]] = defaultdict(list)

    def fail(self, check: str, count: int, example: str = "") -> None:
        if count <= 0:
            return
        self.errors[check] += int(count)
        if example and len(self.examples[check]) < 3:
            self.examples[check].append(example)


def validate(root: Path, schema_dir: Path, json_sample: int = 200) -> dict[str, Any]:
    ev_spec = load_spec(schema_dir, "events")
    ed_spec = load_spec(schema_dir, "identity_edges")
    f = Findings()
    counts: dict[str, dict[str, int]] = {"events": defaultdict(int),
                                         "identity_edges": defaultdict(int)}
    rng = np.random.default_rng(0)
    for spec in (ev_spec, ed_spec):
        expected = spec.arrow_schema()
        files = sorted((root / spec.name).glob(f"{PARTITION_DIR}=*/*.parquet"))
        if not files:
            f.fail(f"{spec.name}: no files", 1, str(root / spec.name))
        for path in files:
            day = dt.date.fromisoformat(path.parent.name.split("=", 1)[1])
            pf = pq.ParquetFile(path)
            got = pf.schema_arrow
            if got.names != expected.names:
                f.fail(f"{spec.name}: column names/order", 1, f"{path}: {got.names}")
                continue
            for a, b in zip(got, expected):
                if a.type != b.type:
                    f.fail(f"{spec.name}: column type", 1, f"{path}: {a.name} {a.type} != {b.type}")
                if a.nullable != b.nullable:
                    f.fail(f"{spec.name}: nullability", 1, f"{path}: {a.name}")
            for batch in pf.iter_batches(batch_size=65536):
                t = pa.Table.from_batches([batch])
                counts[spec.name][day.isoformat()] += len(t)
                validate_batch(t, spec, day, f, rng, json_sample, str(path))
    report = {
        "ok": not f.errors,
        "errors": dict(f.errors),
        "examples": dict(f.examples),
        "rows": {k: int(sum(v.values())) for k, v in counts.items()},
    }
    gt_path = root / "ground_truth.json"
    if gt_path.exists():
        gt = json.loads(gt_path.read_text())
        for table in ("events", "identity_edges"):
            want = gt[table]["rows_by_ingest_day"]
            got = {k: v for k, v in counts[table].items()}
            diff = {d: (want.get(d, 0), got.get(d, 0)) for d in set(want) | set(got)
                    if want.get(d, 0) != got.get(d, 0)}
            if diff:
                report["ok"] = False
                report["errors"][f"{table}: rows_by_ingest_day != ground_truth"] = len(diff)
                report["examples"][f"{table}: rows_by_ingest_day != ground_truth"] = [
                    str(x) for x in list(diff.items())[:3]]
    return report


def validate_batch(t: pa.Table, spec: TableSpec, day: dt.date, f: Findings,
                   rng: np.random.Generator, json_sample: int, where: str) -> None:
    name = spec.name
    for col in spec.columns:
        a = t.column(col.name)
        if col.required:
            f.fail(f"{name}.{col.name}: NULL in required column", a.null_count, where)
        if col.enum is not None:
            vals = a.drop_null()
            bad = pc.invert(pc.is_in(vals, value_set=pa.array(col.enum)))
            nbad = pc.sum(bad).as_py() or 0
            if nbad:
                f.fail(f"{name}.{col.name}: value outside enum", nbad,
                       str(vals.filter(bad)[0].as_py()))
        if col.type == "json":
            vals = a.drop_null()
            not_obj = pc.invert(pc.and_(pc.starts_with(vals, "{"), pc.ends_with(vals, "}")))
            f.fail(f"{name}.{col.name}: not a JSON object", pc.sum(not_obj).as_py() or 0, where)
            if len(vals):
                k = min(json_sample, len(vals))
                for j in rng.choice(len(vals), k, replace=False).tolist():
                    s = vals[j].as_py()
                    try:
                        ok = isinstance(json.loads(s), dict)
                    except ValueError:
                        ok = False
                    if not ok:
                        f.fail(f"{name}.{col.name}: JSON does not parse to an object", 1, s[:120])
        if col.type == "string":  # brief 6.2: empty strings are stored as NULL
            empty = pc.sum(pc.equal(pc.binary_length(a), 0)).as_py() or 0
            f.fail(f"{name}.{col.name}: empty string (should be NULL)", empty, where)
    ingest, _ = ts_np(t, "__ingest_ts")
    recv, _ = ts_np(t, "received_at")
    occ, _ = ts_np(t, "occurred_at")
    day_us = date_us(day)
    f.fail(f"{name}: day(__ingest_ts) != partition directory",
           int(((ingest < day_us) | (ingest >= day_us + DAY)).sum()), where)
    lag = ingest - recv
    f.fail(f"{name}: __ingest_ts - received_at outside [0, 10 min)",
           int(((lag < 0) | (lag >= INGEST_LAG_LIMIT)).sum()), where)
    f.fail(f"{name}: occurred_at outside [received_at - 30d, received_at + 5min]",
           int(((occ < recv - OCCURRED_PAST_LIMIT) | (occ > recv + OCCURRED_FUTURE_LIMIT)).sum()),
           where)
    if name == "events":
        basis = t.column("time_basis")
        orig_null = pc.is_null(t.column("original_at")).to_numpy(zero_copy_only=False)
        no_orig = pc.is_in(basis, value_set=pa.array(["received", "invalid"])).to_numpy(
            zero_copy_only=False)
        f.fail("events: original_at NULL iff time_basis in (received, invalid)",
               int((orig_null != no_orig).sum()), where)
        recv_basis = pc.is_in(basis, value_set=pa.array(
            ["received", "invalid", "reset_future", "reset_past"])).to_numpy(zero_copy_only=False)
        f.fail("events: occurred_at != received_at for received/invalid/reset_* rows",
               int((recv_basis & (occ != recv)).sum()), where)
        kinds = t.column("event_kind").to_pylist()
        names = t.column("event_name").to_pylist()
        const = {EVENT_KINDS[k]: v for k, v in KIND_EVENT_NAME.items()}
        bad = sum(1 for k, n in zip(kinds, names) if k in const and n != const[k])
        f.fail("events: non-track event_name is not the fixed constant", bad, where)
        server = pc.equal(t.column("platform"), "server")
        for c in ("os_name", "os_version", "app_version", "country_code"):
            bad = pc.sum(pc.and_(server, pc.is_valid(t.column(c)))).as_py() or 0
            f.fail(f"events: {c} not NULL on server rows", bad, where)
        seg = pc.equal(t.column("source_protocol"), "segment")
        coalesced = pc.coalesce(t.column("user_id"), t.column("anonymous_id"))
        bad = pc.sum(pc.and_(seg, pc.not_equal(t.column("distinct_id"),
                                               pc.fill_null(coalesced, "")))).as_py() or 0
        f.fail("events: segment distinct_id != COALESCE(user_id, anonymous_id)", bad, where)
        ident = pc.equal(t.column("event_kind"), "identify")
        missing = pc.or_(pc.is_null(t.column("user_id")), pc.is_null(t.column("anonymous_id")))
        f.fail("events: identify row without user_id and anonymous_id",
               pc.sum(pc.and_(ident, missing)).as_py() or 0, where)
    else:
        same = pc.sum(pc.equal(t.column("from_id"), t.column("to_id"))).as_py() or 0
        f.fail("identity_edges: from_id = to_id", same, where)
        for c in ("from_id", "to_id"):
            bad = pc.sum(pc.is_in(t.column(c), value_set=pa.array(MEANINGLESS_IDS))).as_py() or 0
            f.fail(f"identity_edges: meaningless {c}", bad, where)


def profile(root: Path, compression: str) -> dict[str, Any]:
    """Uncompressed and compressed bytes per row, per source_protocol and client/server."""
    files = sorted((root / "events").glob(f"{PARTITION_DIR}=*/*.parquet"))
    t = pa.concat_tables([pq.ParquetFile(x).read() for x in files])
    disk = sum(x.stat().st_size for x in files)
    out: dict[str, Any] = {"rows": len(t), "disk_bytes": disk,
                           "disk_bytes_per_row": round(disk / max(1, len(t)), 1), "groups": {}}
    server = pc.is_in(t.column("platform"), value_set=pa.array(["server", "unknown"]))
    for proto in PROTOCOLS:
        for label, mask in (("all", None), ("client", pc.invert(server)), ("server", server)):
            m = pc.equal(t.column("source_protocol"), proto)
            if mask is not None:
                m = pc.and_(m, mask)
            sub = t.filter(m)
            if len(sub) == 0:
                continue
            raw = 0
            for fld in sub.schema:
                col = sub.column(fld.name)
                if pa.types.is_string(fld.type):
                    raw += pc.sum(pc.binary_length(col)).as_py() or 0
                else:
                    raw += (len(col) - col.null_count) * (8 if pa.types.is_timestamp(fld.type)
                                                          else 4)
            sink = pa.BufferOutputStream()
            pq.write_table(sub, sink, compression=compression)
            comp = sink.getvalue().size
            props = pc.sum(pc.binary_length(sub.column("properties"))).as_py() or 0
            ctxb = pc.sum(pc.binary_length(sub.column("context"))).as_py() or 0
            out["groups"][f"{proto}/{label}"] = {
                "rows": len(sub),
                "uncompressed_bytes_per_row": round(raw / len(sub), 1),
                "properties_bytes_per_row": round(props / len(sub), 1),
                "context_bytes_per_row": round(ctxb / len(sub), 1),
                "parquet_bytes_per_row": round(comp / len(sub), 1),
            }
    return out


def content_hash(root: Path) -> str:
    """Hash of the logical content (rows and schema), independent of Parquet encoding."""
    h = hashlib.sha256()
    for table in ("events", "identity_edges"):
        for path in sorted((root / table).glob(f"{PARTITION_DIR}=*/*.parquet")):
            h.update(str(path.relative_to(root)).encode())
            t = pq.ParquetFile(path).read()  # no hive partition column
            sink = pa.BufferOutputStream()
            with pa.ipc.new_stream(sink, t.schema) as w:
                w.write_table(t)
            h.update(sink.getvalue().to_pybytes())
    return h.hexdigest()


# ---------------------------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------------------------


def parse_args(argv: list[str]) -> argparse.Namespace:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawTextHelpFormatter)
    mode = ap.add_mutually_exclusive_group()
    mode.add_argument("--validate", metavar="DIR", help="validate generated files and exit")
    mode.add_argument("--profile", metavar="DIR", help="print bytes/row per protocol and exit")
    mode.add_argument("--hash", metavar="DIR", help="print the logical content hash and exit")
    ap.add_argument("--out", default="poc/.state/generate", help="output directory")
    ap.add_argument("--overwrite", action="store_true",
                    help="replace --out if it holds a previous generator run")
    ap.add_argument("--rows", type=int, default=1_000_000,
                    help="distinct events (unique event_id) to generate; duplicates are extra")
    ap.add_argument("--users", type=int, default=20_000)
    ap.add_argument("--start-date", default="2026-05-01", help="first __ingest_ts day (UTC)")
    ap.add_argument("--end-date", default=None, help="exclusive last day; default start+months")
    ap.add_argument("--months", type=int, default=6)
    ap.add_argument("--dup-rate", type=float, default=0.01,
                    help="duplicate rows = round(rows * dup-rate), exactly")
    ap.add_argument("--seed", type=int, default=1)
    ap.add_argument("--project-id", default="hapsu-poc")
    ap.add_argument("--posthog-share", type=float, default=0.5, help="share of PostHog users")
    ap.add_argument("--identify-rate", type=float, default=0.6, help="users who ever log in")
    ap.add_argument("--shared-devices", type=int, default=None,
                    help="shared-device pairs (default max(5, users/500))")
    ap.add_argument("--cycles", type=int, default=None,
                    help="PostHog user->user cycle pairs (default max(5, users/2000))")
    ap.add_argument("--alias-cases", type=int, default=None,
                    help="Segment alias decoys (default max(5, users/2000))")
    ap.add_argument("--tie-share", type=float, default=0.25,
                    help="share of shared-device pairs with identical received_at")
    ap.add_argument("--posthog-legacy-properties", action="store_true",
                    help="also keep PostHog device $ keys in properties (PoC 1 item 4 'before')")
    ap.add_argument("--target-file-mb", type=float, default=128.0)
    ap.add_argument("--row-group-rows", type=int, default=65536)
    ap.add_argument("--compression", default="zstd")
    ap.add_argument("--workers", type=int, default=min(8, os.cpu_count() or 1))
    ap.add_argument("--schema-dir", default=str(DEFAULT_SCHEMA_DIR))
    ap.add_argument("--json-sample", type=int, default=200,
                    help="--validate: JSON values fully parsed per column per batch")
    return ap.parse_args(argv)


def params_from_args(a: argparse.Namespace) -> Params:
    start = dt.date.fromisoformat(a.start_date)
    end = dt.date.fromisoformat(a.end_date) if a.end_date else add_months(start, a.months)
    if end <= start:
        raise SystemExit("--end-date must be after --start-date")
    if a.rows <= 0 or a.users <= 0:
        raise SystemExit("--rows and --users must be positive")
    if not 0 <= a.dup_rate < 1:
        raise SystemExit("--dup-rate must be in [0, 1)")
    return Params(
        rows=a.rows, users=a.users, start_date=start.isoformat(), end_date=end.isoformat(),
        dup_rate=a.dup_rate, seed=a.seed, project_id=a.project_id, posthog_share=a.posthog_share,
        identify_rate=a.identify_rate,
        shared_devices=a.shared_devices if a.shared_devices is not None else max(5, a.users // 500),
        cycles=a.cycles if a.cycles is not None else max(5, a.users // 2000),
        alias_cases=a.alias_cases if a.alias_cases is not None else max(5, a.users // 2000),
        tie_share=a.tie_share, posthog_legacy_properties=a.posthog_legacy_properties,
        target_file_mb=a.target_file_mb, row_group_rows=a.row_group_rows,
        compression=a.compression,
    )


def prepare_out(out: Path, overwrite: bool) -> None:
    if out.exists() and any(out.iterdir()):
        ours = (out / "ground_truth.json").exists() or (out / "generation_stats.json").exists() \
            or (out / ".generate-in-progress").exists()
        if not overwrite:
            raise SystemExit(f"{out} is not empty; pass --overwrite to replace a previous run")
        if not ours:
            raise SystemExit(f"{out} does not look like generator output; refusing to delete it")
        shutil.rmtree(out)
    out.mkdir(parents=True, exist_ok=True)
    (out / ".generate-in-progress").touch()


def generate(p: Params, out: Path, workers: int, schema_dir: Path, overwrite: bool) -> dict:
    ev_spec = load_spec(schema_dir, "events")
    ed_spec = load_spec(schema_dir, "identity_edges")
    check_vocabulary(ev_spec, ed_spec)
    prepare_out(out, overwrite)
    t0 = time.perf_counter()
    init_state(p, out, schema_dir)
    P: Plan = _W["plan"]
    daily_allocation(p, P)  # fail before spawning workers if rows are too few
    n_days = len(p.days)
    if workers <= 1:
        results = [gen_day(i) for i in range(n_days)]
    else:
        ctx = mp.get_context("spawn")
        with ProcessPoolExecutor(max_workers=workers, mp_context=ctx, initializer=_pool_init,
                                 initargs=(p, str(out), str(schema_dir))) as ex:
            results = list(ex.map(gen_day, range(n_days)))
    t_gen = time.perf_counter() - t0
    gt = build_ground_truth(p, P, _W["catalog"], results, ev_spec, ed_spec)
    if (gt["events"]["distinct_event_ids"], gt["events"]["duplicate_rows"]) != (p.rows,
                                                                               p.dup_total):
        raise AssertionError(f"row accounting broke: {gt['events']['distinct_event_ids']} "
                             f"distinct / {gt['events']['duplicate_rows']} duplicates, expected "
                             f"{p.rows} / {p.dup_total}")
    (out / "ground_truth.json").write_text(json.dumps(gt, indent=2, ensure_ascii=False) + "\n")
    files = [f for r in results for f in r["files"]]
    disk = sum(f["bytes"] for f in files)
    total = gt["events"]["total_rows"]
    by_proto = {PROTOCOLS[i]: int(sum(r["by_proto"][i] for r in results)) for i in range(2)}
    bytes_proto = {PROTOCOLS[i]: int(sum(r["bytes_by_proto"][i] for r in results))
                   for i in range(2)}
    stats = {
        "elapsed_seconds": round(time.perf_counter() - t0, 2),
        "generation_seconds": round(t_gen, 2),
        "workers": workers,
        "rows_total": total,
        "edge_rows_total": gt["identity_edges"]["total_rows"],
        "rows_per_second": round(total / t_gen, 1),
        "files": len(files),
        "disk_bytes": disk,
        "disk_bytes_per_row": round(disk / max(1, total), 1),
        "uncompressed_bytes_per_row_by_protocol": {
            k: round(bytes_proto[k] / max(1, by_proto[k]), 1) for k in PROTOCOLS},
    }
    (out / "generation_stats.json").write_text(json.dumps(stats, indent=2) + "\n")
    (out / ".generate-in-progress").unlink()
    return stats


def main(argv: list[str]) -> int:
    a = parse_args(argv)
    schema_dir = Path(a.schema_dir)
    if a.validate:
        rep = validate(Path(a.validate), schema_dir, a.json_sample)
        print(json.dumps(rep, indent=2, ensure_ascii=False))
        return 0 if rep["ok"] else 1
    if a.profile:
        print(json.dumps(profile(Path(a.profile), a.compression), indent=2))
        return 0
    if a.hash:
        print(content_hash(Path(a.hash)))
        return 0
    p = params_from_args(a)
    stats = generate(p, Path(a.out), a.workers, schema_dir, a.overwrite)
    print(json.dumps(stats, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
