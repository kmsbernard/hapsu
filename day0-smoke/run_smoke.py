#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# dependencies = [
#   "httpx>=0.27.0",
#   "pyiceberg[pyarrow,s3fs,pyiceberg-core]>=0.9.0",
#   "pyarrow>=17.0.0",
#   "python-dotenv>=1.0.1",
# ]
# ///
"""Hapsu Cloudflare Lean Basin — 무인 에이전트 실행용 Day 0 스모크 전체 라이프사이클 러너.

사용자 개입 없이 Preflight -> Setup -> Day 0 1~9 검증 -> Teardown(버킷 비우기 포함) ->
기계 판독 가능한 Decision Gate Verdict(smoke-report.json / smoke-report.md)까지 일괄 수행합니다.

실행 예:
  uv run --script run_smoke.py --all --delete-bucket      # 완전 무인 1회 실행 + 자동 정리
  uv run --script run_smoke.py --preflight                # 토큰·권한·API 사전 점검만
  uv run --script run_smoke.py --setup                    # 임시 리소스 프로비저닝만
  uv run --script run_smoke.py --only 1,2,3,6,9           # 특정 항목만 재검증
  uv run --script run_smoke.py --teardown --delete-bucket # 리소스·R2 버킷 완전 정리
"""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import threading
import time
import uuid
from dataclasses import asdict, dataclass, field
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

import httpx
import pyarrow as pa
from dotenv import load_dotenv
from pyiceberg.catalog.rest import RestCatalog
from pyiceberg.expressions import EqualTo
from pyiceberg.schema import Schema
from pyiceberg.types import LongType, NestedField, StringType

SCRIPT_DIR = Path(__file__).resolve().parent
SAFE_BUCKET_PREFIX = "hapsu-day0-smoke"

EVENTS_STREAM_NAME = "hapsu_smoke_events_stream"
EDGES_STREAM_NAME = "hapsu_smoke_edges_stream"
EVENTS_SINK_NAME = "hapsu_smoke_events_sink"
EDGES_SINK_NAME = "hapsu_smoke_edges_sink"
EVENTS_PIPELINE_NAME = "hapsu_smoke_events_pipeline"
EDGES_PIPELINE_NAME = "hapsu_smoke_edges_pipeline"


@dataclass
class CheckResult:
    id: int
    name: str
    status: str  # PASS | FAIL | WARN | SKIP
    summary: str
    details: dict[str, Any] = field(default_factory=dict)


class AutonomousDay0Runner:
    def __init__(self, args: argparse.Namespace) -> None:
        # 환경 변수가 이미 export되어 있으면 .env 파일 없이도 동작
        if (SCRIPT_DIR / ".env").exists():
            load_dotenv(SCRIPT_DIR / ".env", override=False)
        if (SCRIPT_DIR / ".env.generated").exists():
            load_dotenv(SCRIPT_DIR / ".env.generated", override=False)

        self.args = args
        self.http = httpx.Client(timeout=60.0)

        self.api_token = (os.getenv("CF_API_TOKEN") or os.getenv("CLOUDFLARE_API_TOKEN") or "").strip()
        if not self.api_token or self.api_token.startswith("your-"):
            raise SystemExit(
                json.dumps(
                    {
                        "ok": False,
                        "stage": "init",
                        "error": "CF_API_TOKEN (또는 CLOUDFLARE_API_TOKEN) 환경 변수가 설정되지 않았습니다.",
                    },
                    ensure_ascii=False,
                )
            )

        self.account_id = (os.getenv("CF_ACCOUNT_ID") or os.getenv("CLOUDFLARE_ACCOUNT_ID") or "").strip()
        if not self.account_id or self.account_id.startswith("your-"):
            self.account_id = self._autodetect_account_id()

        self.bucket = os.getenv("SMOKE_BUCKET", SAFE_BUCKET_PREFIX).strip()
        self.namespace = os.getenv("SMOKE_NAMESPACE", "hapsu_smoke").strip()
        self.events_table = os.getenv("SMOKE_EVENTS_TABLE", "events").strip()
        self.edges_table = os.getenv("SMOKE_EDGES_TABLE", "identity_edges").strip()

        self.events_http_url = os.getenv("EVENTS_HTTP_URL", "").strip()
        self.edges_http_url = os.getenv("EDGES_HTTP_URL", "").strip()
        self.events_stream_token = os.getenv("EVENTS_STREAM_TOKEN", "").strip()
        self.edges_stream_token = os.getenv("EDGES_STREAM_TOKEN", "").strip()

        self.project_id = f"smoke_{datetime.now(timezone.utc).strftime('%Y%m%d_%H%M%S')}"
        self.results: list[CheckResult] = []
        self.preflight_info: dict[str, Any] = {}
        self.setup_info: dict[str, Any] = {}
        self.bootstrap_info: dict[str, Any] = {}
        self.teardown_info: dict[str, Any] = {}

        self.cf_api_base = f"https://api.cloudflare.com/client/v4/accounts/{self.account_id}"
        self.sql_url = (
            f"https://api.sql.cloudflarestorage.com/api/v1/accounts/"
            f"{self.account_id}/basin-sql/query/{self.bucket}"
        )
        self.catalog_uri = f"https://catalog.cloudflarestorage.com/{self.account_id}/{self.bucket}"
        self.warehouse = f"{self.account_id}_{self.bucket}"
        self._catalog: RestCatalog | None = None

    # ------------------------------------------------------------------
    # Cloudflare API & non-interactive Wrangler helpers
    # ------------------------------------------------------------------
    def _cf_headers(self) -> dict[str, str]:
        return {
            "Authorization": f"Bearer {self.api_token}",
            "Content-Type": "application/json",
        }

    def _autodetect_account_id(self) -> str:
        resp = self.http.get("https://api.cloudflare.com/client/v4/accounts", headers=self._cf_headers())
        if resp.status_code != 200:
            raise SystemExit(
                json.dumps(
                    {
                        "ok": False,
                        "stage": "init",
                        "error": f"CF_ACCOUNT_ID 자동 탐지 실패 (HTTP {resp.status_code}). CF_ACCOUNT_ID를 명시해 주세요.",
                    },
                    ensure_ascii=False,
                )
            )
        accounts = resp.json().get("result") or []
        if len(accounts) == 1:
            acc_id = accounts[0]["id"]
            print(f"[Init] CF_ACCOUNT_ID 자동 탐지 완료: {acc_id}")
            return acc_id
        raise SystemExit(
            json.dumps(
                {
                    "ok": False,
                    "stage": "init",
                    "error": f"접근 가능한 계정이 {len(accounts)}개입니다. CF_ACCOUNT_ID를 명시해 주세요.",
                    "accounts": [{"id": a.get("id"), "name": a.get("name")} for a in accounts],
                },
                ensure_ascii=False,
            )
        )

    @property
    def catalog(self) -> RestCatalog:
        if self._catalog is None:
            self._catalog = RestCatalog(
                name="hapsu_day0_smoke",
                uri=self.catalog_uri,
                warehouse=self.warehouse,
                token=self.api_token,
            )
        return self._catalog

    def fq_events(self) -> str:
        return f"{self.namespace}.{self.events_table}"

    def fq_edges(self) -> str:
        return f"{self.namespace}.{self.edges_table}"

    def _resolve_node22_path(self, base_path: str) -> str:
        """wrangler@4.x는 Node.js >=22.12가 필요하므로 nvm/homebrew의 Node 22+를 자동 선행 배치."""
        candidates: list[Path] = []
        nvm_dir = Path.home() / ".nvm" / "versions" / "node"
        if nvm_dir.is_dir():
            for p in sorted(nvm_dir.iterdir(), reverse=True):
                if p.name.startswith(("v22.", "v23.", "v24.", "v25.")) and (p / "bin" / "node").exists():
                    candidates.append(p / "bin")
        for hb in (Path("/opt/homebrew/bin"), Path("/usr/local/bin")):
            if (hb / "node").exists():
                candidates.append(hb)
        extra = [str(c) for c in candidates]
        return os.pathsep.join([*extra, base_path]) if extra else base_path

    def run_wrangler(self, args: list[str], timeout: int = 120) -> tuple[int, str]:
        """완전 비대화형 Wrangler 실행 (Node 22+ 자동 선택, TTY 프롬프트/메트릭 차단)."""
        env = os.environ.copy()
        env.update(
            {
                "PATH": self._resolve_node22_path(env.get("PATH", "")),
                "CI": "true",
                "NO_COLOR": "1",
                "WRANGLER_SEND_METRICS": "false",
                "CLOUDFLARE_ACCOUNT_ID": self.account_id,
                "CLOUDFLARE_API_TOKEN": self.api_token,
            }
        )
        proc = subprocess.run(
            ["npx", "--yes", "wrangler@latest", *args],
            cwd=str(SCRIPT_DIR),
            env=env,
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            timeout=timeout,
            check=False,
        )
        return proc.returncode, (proc.stdout + "\n" + proc.stderr).strip()

    def query_sql(self, sql: str) -> tuple[int, dict[str, Any]]:
        resp = self.http.post(self.sql_url, headers=self._cf_headers(), json={"query": sql})
        try:
            body = resp.json()
        except Exception:
            body = {"raw_text": resp.text}
        return resp.status_code, body

    def extract_rows(self, body: dict[str, Any]) -> list[dict[str, Any]]:
        if not isinstance(body, dict):
            return []
        for path in (("result", "rows"), ("rows",), ("data",), ("result", "data"), ("result",)):
            cur: Any = body
            for k in path:
                if isinstance(cur, dict) and k in cur:
                    cur = cur[k]
                else:
                    cur = None
                    break
            if isinstance(cur, list):
                return cur
        return []

    def send_stream(self, url: str, records: list[dict[str, Any]], token: str = "") -> tuple[int, str]:
        if not url:
            raise RuntimeError("스트림 HTTP URL이 비어 있습니다. --setup을 먼저 실행하거나 URL을 확인하세요.")
        headers = {"Content-Type": "application/json"}
        if token:
            headers["Authorization"] = f"Bearer {token}"
        resp = self.http.post(url, headers=headers, json=records)
        return resp.status_code, resp.text[:500]

    @staticmethod
    def iso_utc(dt: datetime) -> str:
        return dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%fZ")

    def _discover_stream_urls_via_api(self) -> dict[str, str]:
        """Cloudflare Pipelines REST API로 스트림 HTTP 인입 URL 자동 조회."""
        found: dict[str, str] = {}
        resp = self.http.get(f"{self.cf_api_base}/pipelines/v1/streams", headers=self._cf_headers())
        if resp.status_code != 200:
            return found
        items = resp.json().get("result") or []
        for item in items:
            name = item.get("name", "")
            endpoint = (
                item.get("endpoint")
                or (item.get("http") or {}).get("endpoint")
                or (item.get("http") or {}).get("url")
                or ""
            )
            if name and endpoint:
                found[name] = endpoint
        return found

    def _extract_ingest_url(self, text: str) -> str:
        m = re.search(r"https://[a-zA-Z0-9._/-]+ingest\.cloudflare\.com[a-zA-Z0-9._/-]*", text)
        return m.group(0) if m else ""

    def _ensure_stream_urls(self) -> None:
        if self.events_http_url and self.edges_http_url:
            return
        api_urls = self._discover_stream_urls_via_api()
        if not self.events_http_url:
            self.events_http_url = api_urls.get(EVENTS_STREAM_NAME, "")
        if not self.edges_http_url:
            self.edges_http_url = api_urls.get(EDGES_STREAM_NAME, "")
        if not self.events_http_url:
            _, out = self.run_wrangler(["basin", "pipelines", "streams", "get", EVENTS_STREAM_NAME])
            self.events_http_url = self._extract_ingest_url(out)
        if not self.edges_http_url:
            _, out = self.run_wrangler(["basin", "pipelines", "streams", "get", EDGES_STREAM_NAME])
            self.edges_http_url = self._extract_ingest_url(out)

    # ------------------------------------------------------------------
    # Preflight: 토큰·권한·API 사전 점검 (실패 시 즉시 차단)
    # ------------------------------------------------------------------
    def preflight(self) -> bool:
        print("[Preflight] Cloudflare 토큰·계정·R2·Pipelines API 권한 점검...")
        checks: dict[str, Any] = {}
        missing: list[str] = []

        # 1) 토큰 유효성
        r_tok = self.http.get("https://api.cloudflare.com/client/v4/user/tokens/verify", headers=self._cf_headers())
        checks["token_verify"] = {"status": r_tok.status_code, "ok": r_tok.status_code == 200}
        if r_tok.status_code != 200:
            # Account API Token은 /accounts/{id}/tokens/verify 경로일 수 있음
            r_tok2 = self.http.get(f"{self.cf_api_base}/tokens/verify", headers=self._cf_headers())
            checks["account_token_verify"] = {"status": r_tok2.status_code, "ok": r_tok2.status_code == 200}

        # 2) R2 버킷 목록 권한
        r_r2 = self.http.get(f"{self.cf_api_base}/r2/buckets", headers=self._cf_headers())
        checks["r2_buckets_list"] = {"status": r_r2.status_code, "ok": r_r2.status_code == 200}
        if r_r2.status_code != 200:
            missing.append("Account.Workers R2 Storage (Admin Read & Write)")

        # 3) Pipelines 스트림 목록 권한
        r_pipe = self.http.get(f"{self.cf_api_base}/pipelines/v1/streams", headers=self._cf_headers())
        checks["pipelines_streams_list"] = {"status": r_pipe.status_code, "ok": r_pipe.status_code == 200}
        if r_pipe.status_code != 200:
            missing.append("Account.Cloudflare Pipelines / Basin Pipelines (Edit)")

        ok = len(missing) == 0
        self.preflight_info = {"ok": ok, "checks": checks, "missing_permissions": missing}
        print(f"[Preflight] ok={ok}, missing={missing}")
        return ok

    # ------------------------------------------------------------------
    # Setup: 완전 비대화형 임시 스모크 리소스 생성
    # ------------------------------------------------------------------
    def setup(self) -> None:
        print(f"[Setup] R2 버킷({self.bucket}) · Basin Catalog · Pipelines 2세트 생성 시작...")
        log: dict[str, Any] = {}

        rc, out = self.run_wrangler(["r2", "bucket", "create", self.bucket])
        log["r2_bucket_create"] = {"rc": rc, "out": out[:300]}

        rc, out = self.run_wrangler(["basin", "catalog", "enable", self.bucket])
        log["catalog_enable"] = {"rc": rc, "out": out[:300]}

        # 카탈로그 레벨 컴팩션 활성화 (Check 7 테이블 단위 disable/enable 전제)
        rc, out = self.run_wrangler(
            ["basin", "catalog", "compaction", "enable", self.bucket, "--target-size", "128", "--token", self.api_token]
        )
        log["catalog_compaction_enable"] = {"rc": rc, "out": out[:300]}

        rc_ev_s, out_ev_s = self.run_wrangler(
            [
                "basin",
                "pipelines",
                "streams",
                "create",
                EVENTS_STREAM_NAME,
                "--schema-file",
                "../packages/schema/streams/events.schema.json",
                "--http-enabled",
                "true",
                "--http-auth",
                "false",
            ]
        )
        log["events_stream_create"] = {"rc": rc_ev_s, "out": out_ev_s[:400]}

        rc_ed_s, out_ed_s = self.run_wrangler(
            [
                "basin",
                "pipelines",
                "streams",
                "create",
                EDGES_STREAM_NAME,
                "--schema-file",
                "../packages/schema/streams/identity_edges.schema.json",
                "--http-enabled",
                "true",
                "--http-auth",
                "false",
            ]
        )
        log["edges_stream_create"] = {"rc": rc_ed_s, "out": out_ed_s[:400]}

        rc, out = self.run_wrangler(
            [
                "basin",
                "pipelines",
                "sinks",
                "create",
                EVENTS_SINK_NAME,
                "--type",
                "r2-data-catalog",
                "--bucket",
                self.bucket,
                "--namespace",
                self.namespace,
                "--table",
                self.events_table,
                "--catalog-token",
                self.api_token,
                "--roll-interval",
                "60",
            ]
        )
        log["events_sink_create"] = {"rc": rc, "out": out[:400]}

        rc, out = self.run_wrangler(
            [
                "basin",
                "pipelines",
                "sinks",
                "create",
                EDGES_SINK_NAME,
                "--type",
                "r2-data-catalog",
                "--bucket",
                self.bucket,
                "--namespace",
                self.namespace,
                "--table",
                self.edges_table,
                "--catalog-token",
                self.api_token,
                "--roll-interval",
                "60",
            ]
        )
        log["edges_sink_create"] = {"rc": rc, "out": out[:400]}

        rc, out = self.run_wrangler(
            [
                "basin",
                "pipelines",
                "create",
                EVENTS_PIPELINE_NAME,
                "--sql",
                f"INSERT INTO {EVENTS_SINK_NAME} SELECT * FROM {EVENTS_STREAM_NAME}",
            ]
        )
        log["events_pipeline_create"] = {"rc": rc, "out": out[:400]}

        rc, out = self.run_wrangler(
            [
                "basin",
                "pipelines",
                "create",
                EDGES_PIPELINE_NAME,
                "--sql",
                f"INSERT INTO {EDGES_SINK_NAME} SELECT * FROM {EDGES_STREAM_NAME}",
            ]
        )
        log["edges_pipeline_create"] = {"rc": rc, "out": out[:400]}

        self.events_http_url = self._extract_ingest_url(out_ev_s)
        self.edges_http_url = self._extract_ingest_url(out_ed_s)
        self._ensure_stream_urls()

        (SCRIPT_DIR / ".env.generated").write_text(
            f'EVENTS_HTTP_URL="{self.events_http_url}"\nEDGES_HTTP_URL="{self.edges_http_url}"\n',
            encoding="utf-8",
        )
        log["events_http_url"] = self.events_http_url
        log["edges_http_url"] = self.edges_http_url
        self.setup_info = log
        print(f"[Setup] 완료: events_url={self.events_http_url}, edges_url={self.edges_http_url}")

    # ------------------------------------------------------------------
    # Teardown: 완전 무인 정리 (파이프라인·싱크·스트림·테이블·R2 버킷 비우기)
    # ------------------------------------------------------------------
    def _delete_pipeline_resource(self, kind: str, name: str) -> dict[str, Any]:
        # 1) wrangler 시도
        if kind == "pipelines":
            rc, out = self.run_wrangler(["basin", "pipelines", "delete", name, "--force"])
            if rc != 0:
                rc, out = self.run_wrangler(["basin", "pipelines", "delete", name])
        else:
            rc, out = self.run_wrangler(["basin", "pipelines", kind, "delete", name, "--force"])
            if rc != 0:
                rc, out = self.run_wrangler(["basin", "pipelines", kind, "delete", name])
        if rc == 0:
            return {"method": "wrangler", "rc": 0}

        # 2) REST API 폴백 (이름 -> ID 조회 후 DELETE)
        r_list = self.http.get(f"{self.cf_api_base}/pipelines/v1/{kind}", headers=self._cf_headers())
        if r_list.status_code == 200:
            for item in r_list.json().get("result") or []:
                if item.get("name") == name and item.get("id"):
                    r_del = self.http.delete(
                        f"{self.cf_api_base}/pipelines/v1/{kind}/{item['id']}",
                        headers=self._cf_headers(),
                    )
                    return {"method": "rest", "status": r_del.status_code}
        return {"method": "wrangler", "rc": rc, "out": out[:200]}

    def _empty_smoke_bucket_via_api(self) -> dict[str, Any]:
        """안전 가드: 버킷 이름이 hapsu-day0-smoke로 시작할 때만 객체 전량 삭제."""
        if not self.bucket.startswith(SAFE_BUCKET_PREFIX):
            return {"skipped": True, "reason": f"안전 가드: {SAFE_BUCKET_PREFIX}* 버킷만 자동 비우기 허용"}

        # 1) Iceberg 테이블 먼저 drop (purge)
        dropped_tables: list[str] = []
        try:
            for tbl_id in self.catalog.list_tables(self.namespace):
                self.catalog.drop_table(tbl_id)
                dropped_tables.append(".".join(tbl_id))
        except Exception as exc:
            dropped_tables.append(f"warn:{exc}")

        # 2) Cloudflare R2 REST API로 잔여 객체 페이지네이션 삭제
        deleted_objects = 0
        cursor: str | None = None
        while True:
            params: dict[str, Any] = {"per_page": 1000}
            if cursor:
                params["cursor"] = cursor
            r_list = self.http.get(
                f"{self.cf_api_base}/r2/buckets/{self.bucket}/objects",
                headers=self._cf_headers(),
                params=params,
            )
            if r_list.status_code != 200:
                return {
                    "dropped_tables": dropped_tables,
                    "deleted_objects": deleted_objects,
                    "list_status": r_list.status_code,
                }
            payload = r_list.json()
            objs = payload.get("result") or []
            if not objs:
                break
            for obj in objs:
                key = obj.get("key")
                if not key:
                    continue
                r_del = self.http.delete(
                    f"{self.cf_api_base}/r2/buckets/{self.bucket}/objects/{key}",
                    headers=self._cf_headers(),
                )
                if r_del.status_code < 300:
                    deleted_objects += 1
            cursor = (payload.get("result_info") or {}).get("cursor")
            if not cursor:
                break
        return {"dropped_tables": dropped_tables, "deleted_objects": deleted_objects}

    def teardown(self, delete_bucket: bool = False) -> None:
        print("[Teardown] 임시 파이프라인·싱크·스트림 정리 시작...")
        log: dict[str, Any] = {
            "events_pipeline": self._delete_pipeline_resource("pipelines", EVENTS_PIPELINE_NAME),
            "edges_pipeline": self._delete_pipeline_resource("pipelines", EDGES_PIPELINE_NAME),
            "events_sink": self._delete_pipeline_resource("sinks", EVENTS_SINK_NAME),
            "edges_sink": self._delete_pipeline_resource("sinks", EDGES_SINK_NAME),
            "events_stream": self._delete_pipeline_resource("streams", EVENTS_STREAM_NAME),
            "edges_stream": self._delete_pipeline_resource("streams", EDGES_STREAM_NAME),
        }

        if delete_bucket:
            print(f"[Teardown] R2 스모크 버킷({self.bucket}) 비우기 및 삭제 진행...")
            log["bucket_empty"] = self._empty_smoke_bucket_via_api()
            rc_dis, out_dis = self.run_wrangler(["basin", "catalog", "disable", self.bucket])
            log["catalog_disable"] = {"rc": rc_dis, "out": out_dis[:200]}
            rc_del, out_del = self.run_wrangler(["r2", "bucket", "delete", self.bucket])
            log["bucket_delete"] = {"rc": rc_del, "out": out_del[:200]}

        gen = SCRIPT_DIR / ".env.generated"
        if gen.exists():
            gen.unlink()
        self.teardown_info = log
        print("[Teardown] 완료.")

    # ------------------------------------------------------------------
    # Bootstrap ingest: realistic v4.4 fixtures
    # ------------------------------------------------------------------
    def _make_event(
        self,
        event_id: str,
        received_at: datetime,
        occurred_at: datetime,
        event_kind: str,
        event_name: str,
        distinct_id: str,
        distinct_id_kind: str = "user",
        user_id: str | None = None,
        anonymous_id: str | None = None,
        view_name: str | None = None,
        session_id: str | None = None,
        platform: str = "server",
        os_name: str | None = None,
        os_version: str | None = None,
        app_version: str | None = None,
        country_code: str | None = None,
        properties: dict[str, Any] | None = None,
        traits: dict[str, Any] | None = None,
        context: dict[str, Any] | None = None,
        source_protocol: str = "segment",
        sdk_name: str | None = None,
        sdk_version: str | None = None,
        original_at_str: str | None = None,
        sent_at: datetime | None = None,
        time_basis: str = "client",
    ) -> dict[str, Any]:
        return {
            "project_id": self.project_id,
            "event_id": event_id,
            "received_at": self.iso_utc(received_at),
            "occurred_at": self.iso_utc(occurred_at),
            "original_at": original_at_str if original_at_str is not None else self.iso_utc(occurred_at),
            "sent_at": self.iso_utc(sent_at) if sent_at is not None else None,
            "time_basis": time_basis,
            "event_kind": event_kind,
            "event_name": event_name,
            "view_name": view_name,
            "distinct_id": distinct_id,
            "distinct_id_kind": distinct_id_kind,
            "user_id": user_id,
            "anonymous_id": anonymous_id,
            "session_id": session_id,
            "platform": platform,
            "os_name": os_name,
            "os_version": os_version,
            "app_version": app_version,
            "country_code": country_code,
            "properties": properties if properties is not None else {},
            "traits": traits,
            "context": context if context is not None else {},
            "source_protocol": source_protocol,
            "sdk_name": sdk_name,
            "sdk_version": sdk_version,
            "normalization_version": 1,
        }

    def bootstrap_ingest(self) -> dict[str, Any]:
        self._ensure_stream_urls()
        now = datetime.now(timezone.utc)
        yesterday = now - timedelta(days=1)
        three_days_ago = now - timedelta(days=3)

        dup_event_id = f"ev_purchase_dup_{uuid.uuid4().hex[:8]}"
        second_purchase_id = f"ev_purchase_ok_{uuid.uuid4().hex[:8]}"
        identify_event_id = f"ev_identify_{uuid.uuid4().hex[:8]}"

        events = [
            self._make_event(
                event_id=f"ev_screen_{uuid.uuid4().hex[:8]}",
                received_at=three_days_ago,
                occurred_at=three_days_ago,
                sent_at=three_days_ago + timedelta(seconds=1),
                time_basis="corrected",
                event_kind="screen",
                event_name="$screen",
                view_name="Home",
                distinct_id="anon_a1",
                distinct_id_kind="anonymous",
                anonymous_id="anon_a1",
                session_id="sess_001",
                platform="ios",
                os_name="ios",
                os_version="18.1",
                app_version="1.2.0",
                country_code="KR",
                properties={"tab": "feed", "$feature_flag": "exp_v2", "amount": 0},
                context={
                    "os": {"name": "ios", "version": "18.1"},
                    "app": {"version": "1.2.0"},
                    "library": {"name": "@segment/analytics-react-native", "version": "2.20.5"},
                    "geo": {"country": "KR", "city": "Seoul"},
                },
                source_protocol="segment",
                sdk_name="@segment/analytics-react-native",
                sdk_version="2.20.5",
            ),
            self._make_event(
                event_id=identify_event_id,
                received_at=yesterday,
                occurred_at=yesterday,
                sent_at=yesterday + timedelta(seconds=1),
                time_basis="corrected",
                event_kind="identify",
                event_name="$identify",
                distinct_id="user_a1",
                distinct_id_kind="user",
                user_id="user_a1",
                anonymous_id="anon_a1",
                session_id="sess_001",
                platform="ios",
                os_name="ios",
                os_version="18.1",
                app_version="1.2.0",
                country_code="KR",
                traits={"plan": "pro"},
                context={"os": {"name": "ios", "version": "18.1"}, "library": {"name": "posthog-react-native", "version": "4.87.3"}},
                source_protocol="posthog",
                sdk_name="posthog-react-native",
                sdk_version="4.87.3",
            ),
            # 동일 가격 19 구매 #1 (PostHog 일반 행: user_id=None, +09:00 오프셋 왕복 확인)
            self._make_event(
                event_id=dup_event_id,
                received_at=now - timedelta(seconds=10),
                occurred_at=now - timedelta(seconds=12),
                original_at_str=(now - timedelta(seconds=12)).astimezone(timezone(timedelta(hours=9))).isoformat(),
                event_kind="track",
                event_name="Purchase",
                distinct_id="user_a1",
                distinct_id_kind="unknown",
                session_id="sess_002",
                properties={"amount": 19, "currency": "USD", "$feature_flag": "paywall_a", "note": "한글테스트"},
                context={"library": {"name": "posthog-python", "version": "7.91.4"}},
                source_protocol="posthog",
                sdk_name="posthog-python",
                sdk_version="7.91.4",
            ),
            # 동일 가격 19 구매 #1 재전송
            self._make_event(
                event_id=dup_event_id,
                received_at=now - timedelta(seconds=5),
                occurred_at=now - timedelta(seconds=12),
                event_kind="track",
                event_name="Purchase",
                distinct_id="user_a1",
                distinct_id_kind="unknown",
                session_id="sess_002",
                properties={"amount": 19, "currency": "USD", "$feature_flag": "paywall_a", "note": "한글테스트"},
                context={"library": {"name": "posthog-python", "version": "7.91.4"}},
                source_protocol="posthog",
                sdk_name="posthog-python",
                sdk_version="7.91.4",
            ),
            # 동일 가격 19 별개 구매 #2 -> 정답 합계 38
            self._make_event(
                event_id=second_purchase_id,
                received_at=now,
                occurred_at=now - timedelta(seconds=1),
                event_kind="track",
                event_name="Purchase",
                distinct_id="user_a1",
                distinct_id_kind="user",
                user_id="user_a1",
                properties={"amount": 19, "currency": "USD", "$feature_flag": "paywall_a"},
                context={"library": {"name": "segment-analytics-python", "version": "2.3.0"}},
                source_protocol="segment",
                sdk_name="segment-analytics-python",
                sdk_version="2.3.0",
            ),
        ]

        edges = [
            {
                "project_id": self.project_id,
                "from_id": "anon_a1",
                "to_id": "user_a1",
                "received_at": self.iso_utc(yesterday),
                "occurred_at": self.iso_utc(yesterday),
                "event_id": identify_event_id,
                "edge_type": "identify",
                "source_protocol": "posthog",
                "normalization_version": 1,
            },
            {
                "project_id": self.project_id,
                "from_id": "anon_a1",
                "to_id": "user_b2",
                "received_at": self.iso_utc(now),
                "occurred_at": self.iso_utc(now),
                "event_id": f"ev_shared_{uuid.uuid4().hex[:8]}",
                "edge_type": "identify",
                "source_protocol": "segment",
                "normalization_version": 1,
            },
            {
                "project_id": self.project_id,
                "from_id": "user_a1",
                "to_id": "user_c3",
                "received_at": self.iso_utc(now),
                "occurred_at": self.iso_utc(now),
                "event_id": f"ev_cycle_{uuid.uuid4().hex[:8]}",
                "edge_type": "identify",
                "source_protocol": "posthog",
                "normalization_version": 1,
            },
        ]

        print(f"[Bootstrap] project_id={self.project_id} 샘플 이벤트 {len(events)}건, 엣지 {len(edges)}건 전송...")
        ev_code, ev_txt = self.send_stream(self.events_http_url, events, self.events_stream_token)
        ed_code, ed_txt = self.send_stream(self.edges_http_url, edges, self.edges_stream_token)
        if ev_code >= 300 or ed_code >= 300:
            raise RuntimeError(f"초기 스트림 전송 실패: events={ev_code}({ev_txt}), edges={ed_code}({ed_txt})")

        t0 = time.monotonic()
        deadline = t0 + 180.0
        ev_seen, ed_seen = 0, 0
        print("[Bootstrap] Pipelines 60초 roll 후 Basin SQL 반영 폴링 중...")
        while time.monotonic() < deadline:
            c1, b1 = self.query_sql(
                f"SELECT COUNT(*) AS cnt FROM {self.fq_events()} WHERE project_id = '{self.project_id}'"
            )
            c2, b2 = self.query_sql(
                f"SELECT COUNT(*) AS cnt FROM {self.fq_edges()} WHERE project_id = '{self.project_id}'"
            )
            r1 = self.extract_rows(b1) if c1 == 200 else []
            r2 = self.extract_rows(b2) if c2 == 200 else []
            ev_seen = int(next(iter(r1[0].values()), 0)) if r1 else 0
            ed_seen = int(next(iter(r2[0].values()), 0)) if r2 else 0
            elapsed = time.monotonic() - t0
            print(f"  [{elapsed:5.1f}s] events={ev_seen}/{len(events)}, edges={ed_seen}/{len(edges)}")
            if ev_seen >= len(events) and ed_seen >= len(edges):
                return {"latency_sec": round(elapsed, 1), "events_seen": ev_seen, "edges_seen": ed_seen}
            time.sleep(10)

        return {
            "latency_sec": round(time.monotonic() - t0, 1),
            "events_seen": ev_seen,
            "edges_seen": ed_seen,
            "timeout": True,
        }

    # ------------------------------------------------------------------
    # Checks 1 ~ 9 (모두 완전 무인 자동화)
    # ------------------------------------------------------------------
    def _sum_plan_bytes(self, obj: Any) -> int | None:
        found: list[int] = []

        def walk(node: Any) -> None:
            if isinstance(node, str) and node.lstrip().startswith(("{", "[")):
                try:
                    walk(json.loads(node))
                except Exception:
                    pass
            elif isinstance(node, dict):
                if "bytes" in node and isinstance(node["bytes"], (int, float)):
                    found.append(int(node["bytes"]))
                if "bytes_scanned" in node and isinstance(node["bytes_scanned"], (int, float)):
                    found.append(int(node["bytes_scanned"]))
                for v in node.values():
                    walk(v)
            elif isinstance(node, list):
                for item in node:
                    walk(item)

        walk(obj)
        return sum(found) if found else None

    def check_1_partition_and_pruning(self) -> CheckResult:
        details: dict[str, Any] = {}
        try:
            tbl = self.catalog.load_table((self.namespace, self.events_table))
            details["format_version"] = tbl.metadata.format_version
            details["partition_spec"] = str(tbl.spec())
            details["sort_order"] = str(tbl.sort_order())
            col_names = [f.name for f in tbl.schema().fields]
            details["columns"] = col_names
            details["has___ingest_ts"] = "__ingest_ts" in col_names
            details["partition_field_names"] = [f.name for f in tbl.spec().fields]
        except Exception as exc:
            return CheckResult(1, "파티션·프루닝", "FAIL", f"PyIceberg 메타데이터 조회 실패: {exc}", details)

        future_str = (datetime.now(timezone.utc) + timedelta(days=2)).strftime("%Y-%m-%d 00:00:00")
        c_full, b_full = self.query_sql(f"EXPLAIN FORMAT JSON SELECT event_id FROM {self.fq_events()}")
        c_recv, b_recv = self.query_sql(
            f"EXPLAIN FORMAT JSON SELECT event_id FROM {self.fq_events()} "
            f"WHERE received_at >= TIMESTAMP '{future_str}'"
        )
        # 실제 실행 metrics.files_scanned / bytes_scanned 도 함께 비교
        _, m_full = self.query_sql(f"SELECT COUNT(*) AS cnt FROM {self.fq_events()}")
        _, m_recv = self.query_sql(
            f"SELECT COUNT(*) AS cnt FROM {self.fq_events()} WHERE received_at >= TIMESTAMP '{future_str}'"
        )
        details["explain_full_sample"] = b_full
        details["explain_received_at_future_sample"] = b_recv
        details["plan_bytes_full"] = self._sum_plan_bytes(b_full)
        details["plan_bytes_received_at_future"] = self._sum_plan_bytes(b_recv)
        details["actual_metrics_full"] = (m_full.get("result") or {}).get("metrics") if isinstance(m_full, dict) else None
        details["actual_metrics_received_at_future"] = (
            (m_recv.get("result") or {}).get("metrics") if isinstance(m_recv, dict) else None
        )

        if details["has___ingest_ts"]:
            c_ing, b_ing = self.query_sql(
                f"EXPLAIN FORMAT JSON SELECT event_id FROM {self.fq_events()} "
                f"WHERE __ingest_ts >= TIMESTAMP '{future_str}'"
            )
            _, m_ing = self.query_sql(
                f"SELECT COUNT(*) AS cnt FROM {self.fq_events()} WHERE __ingest_ts >= TIMESTAMP '{future_str}'"
            )
            details["plan_bytes_ingest_ts_future"] = self._sum_plan_bytes(b_ing)
            details["actual_metrics_ingest_ts_future"] = (
                (m_ing.get("result") or {}).get("metrics") if isinstance(m_ing, dict) else None
            )

        has_partition = len(details["partition_field_names"]) > 0
        if not has_partition:
            return CheckResult(
                1,
                "파티션·프루닝",
                "FAIL",
                f"일 단위 파티션 스펙이 없습니다({details['partition_spec']}).",
                details,
            )

        act_full_b = (details["actual_metrics_full"] or {}).get("bytes_scanned")
        act_recv_b = (details["actual_metrics_received_at_future"] or {}).get("bytes_scanned")
        act_ing_b = (details.get("actual_metrics_ingest_ts_future") or {}).get("bytes_scanned")
        pruned_recv = act_full_b is not None and act_recv_b is not None and act_recv_b < act_full_b
        pruned_ing = act_full_b is not None and act_ing_b is not None and act_ing_b < act_full_b
        details["pruned_by_received_at"] = pruned_recv
        details["pruned_by___ingest_ts"] = pruned_ing

        status = "PASS" if (pruned_recv or pruned_ing) else "WARN"
        msg = (
            f"format_v={details['format_version']}, spec={details['partition_field_names']}, "
            f"bytes_scanned full={act_full_b} | future received_at={act_recv_b}(pruned={pruned_recv}) "
            f"| future __ingest_ts={act_ing_b}(pruned={pruned_ing})"
        )
        return CheckResult(1, "파티션·프루닝", status, msg, details)

    def check_2_json_and_timestamp_types(self) -> CheckResult:
        details: dict[str, Any] = {}
        try:
            tbl = self.catalog.load_table((self.namespace, self.events_table))
            field_types = {f.name: str(f.field_type) for f in tbl.schema().fields}
            details["iceberg_types_subset"] = {
                k: field_types.get(k)
                for k in (
                    "received_at",
                    "occurred_at",
                    "original_at",
                    "sent_at",
                    "properties",
                    "traits",
                    "context",
                    "normalization_version",
                )
            }
        except Exception as exc:
            details["iceberg_schema_error"] = str(exc)

        queries = {
            "nested_context": (
                f"SELECT json_get_str(context, 'os', 'name') AS os_nested "
                f"FROM {self.fq_events()} WHERE project_id = '{self.project_id}' AND event_kind = 'screen' LIMIT 1"
            ),
            "dollar_key": (
                f"SELECT json_get_str(properties, '$feature_flag') AS flag_val "
                f"FROM {self.fq_events()} WHERE project_id = '{self.project_id}' AND event_name = 'Purchase' LIMIT 1"
            ),
            "numeric_int_vs_str": (
                f"SELECT json_get_int(properties, 'amount') AS amt_int, "
                f"json_get_str(properties, 'amount') AS amt_str, "
                f"json_get_str(properties, 'note') AS kr_note "
                f"FROM {self.fq_events()} WHERE project_id = '{self.project_id}' AND event_name = 'Purchase' LIMIT 1"
            ),
            "timestamp_roundtrip": (
                f"SELECT original_at, occurred_at, received_at "
                f"FROM {self.fq_events()} WHERE project_id = '{self.project_id}' AND event_name = 'Purchase' LIMIT 3"
            ),
        }

        all_ok = True
        for name, q in queries.items():
            code, body = self.query_sql(q)
            details[name] = {"status": code, "rows": self.extract_rows(body), "error": body if code != 200 else None}
            if code != 200:
                all_ok = False

        # 극단 타임스탬프(1970) + 이모지/한글 UTF-8 인입 테스트
        now = datetime.now(timezone.utc)
        edge_ev = self._make_event(
            event_id=f"ev_ts_edge_{uuid.uuid4().hex[:8]}",
            received_at=now,
            occurred_at=now,
            original_at_str="1970-01-01T00:00:00Z",
            time_basis="reset_past",
            event_kind="track",
            event_name="EdgeTimestampTest",
            distinct_id="edge_u1",
            user_id="edge_u1",
            properties={"emoji": "🚀", "korean": "합수"},
        )
        try:
            c_edge, t_edge = self.send_stream(self.events_http_url, [edge_ev], self.events_stream_token)
            details["edge_timestamp_ingest"] = {"status": c_edge, "body": t_edge}
        except Exception as exc:
            details["edge_timestamp_ingest_error"] = str(exc)

        return CheckResult(
            2,
            "JSON·시각 물리 타입 왕복",
            "PASS" if all_ok else "FAIL",
            f"iceberg_types={details.get('iceberg_types_subset')}, nested/$/numeric 쿼리 {'모두 200' if all_ok else '일부 실패'}",
            details,
        )

    def check_3_rest_scan_bytes_field(self) -> CheckResult:
        code, body = self.query_sql(
            f"SELECT COUNT(*) AS cnt FROM {self.fq_events()} WHERE project_id = '{self.project_id}'"
        )
        top_keys = list(body.keys()) if isinstance(body, dict) else []
        result_keys = list(body.get("result", {}).keys()) if isinstance(body.get("result"), dict) else []
        has_bytes = any(
            k in str(body).lower() for k in ("bytes_scanned", "r2_requests", "scanned_bytes", "bytes_read")
        )
        details = {
            "http_status": code,
            "top_keys": top_keys,
            "result_keys": result_keys,
            "full_response_sample": body,
        }
        status = "PASS" if (code == 200 and has_bytes) else ("WARN" if code == 200 else "FAIL")
        msg = (
            f"HTTP {code}, top_keys={top_keys}, result_keys={result_keys}, "
            f"실제 스캔 바이트 필드 {'확인됨' if has_bytes else '미확인(EXPLAIN 추정치 사용)'}"
        )
        return CheckResult(3, "REST 스캔 바이트 필드", status, msg, details)

    def check_4_schema_violation_drop(self) -> CheckResult:
        bad_id = f"ev_bad_schema_{uuid.uuid4().hex[:8]}"
        valid_id = f"ev_after_bad_{uuid.uuid4().hex[:8]}"
        now = datetime.now(timezone.utc)
        now_s = self.iso_utc(now)

        invalid_record = {
            "project_id": self.project_id,
            "event_id": bad_id,
            "received_at": now_s,
            "occurred_at": now_s,
            "time_basis": "received",
            "event_kind": "track",
            "event_name": "InvalidTest",
            "distinct_id_kind": "unknown",
            "platform": "server",
            "properties": {},
            "context": {},
            "source_protocol": "segment",
            "normalization_version": "NOT_AN_INT",  # int32 타입 위반 + distinct_id 누락
        }
        valid_record = self._make_event(
            event_id=valid_id,
            received_at=now,
            occurred_at=now,
            time_basis="received",
            event_kind="track",
            event_name="ValidAfterInvalid",
            distinct_id="valid_u1",
            user_id="valid_u1",
        )

        c_bad, t_bad = self.send_stream(self.events_http_url, [invalid_record], self.events_stream_token)
        c_ok, t_ok = self.send_stream(self.events_http_url, [valid_record], self.events_stream_token)

        print("  [Check 4] 정상 이벤트 적재 완료까지 최대 160초 폴링 후 위반 드롭 및 GraphQL 조회...")
        bad_cnt, ok_cnt = 0, 0
        deadline = time.monotonic() + 160.0
        while time.monotonic() < deadline:
            _, b_ok = self.query_sql(f"SELECT COUNT(*) AS cnt FROM {self.fq_events()} WHERE event_id = '{valid_id}'")
            ok_cnt = int(next(iter(self.extract_rows(b_ok)[0].values()), 0)) if self.extract_rows(b_ok) else 0
            if ok_cnt >= 1:
                break
            time.sleep(10)
        _, b_bad = self.query_sql(f"SELECT COUNT(*) AS cnt FROM {self.fq_events()} WHERE event_id = '{bad_id}'")
        bad_cnt = int(next(iter(self.extract_rows(b_bad)[0].values()), 0)) if self.extract_rows(b_bad) else 0

        # Cloudflare GraphQL API에서 pipelines 관련 데이터셋 인트로스펙션 자동 조회
        gql_introspect = self.http.post(
            "https://api.cloudflare.com/client/v4/graphql",
            headers=self._cf_headers(),
            json={
                "query": """
                query {
                  __type(name: "Account") {
                    fields { name }
                  }
                }
                """
            },
        )
        pipeline_gql_fields: list[str] = []
        if gql_introspect.status_code == 200:
            fields = (((gql_introspect.json().get("data") or {}).get("__type") or {}).get("fields")) or []
            pipeline_gql_fields = [
                f["name"]
                for f in fields
                if any(tok in f["name"].lower() for tok in ("pipeline", "basin", "stream"))
            ]

        details = {
            "invalid_http_status": c_bad,
            "invalid_http_body": t_bad,
            "valid_http_status": c_ok,
            "invalid_rows_landed": bad_cnt,
            "valid_rows_landed": ok_cnt,
            "graphql_status": gql_introspect.status_code,
            "graphql_pipeline_datasets": pipeline_gql_fields,
        }
        silent_drop = c_bad < 300 and bad_cnt == 0
        status = "PASS" if (bad_cnt == 0 and ok_cnt >= 1) else "WARN"
        msg = (
            f"위반 send()->HTTP {c_bad}, 적재={bad_cnt}건"
            f"({'조용한 드롭 확인' if silent_drop else '즉시 거부'}), "
            f"정상 적재={ok_cnt}건, GraphQL datasets={pipeline_gql_fields[:5]}"
        )
        return CheckResult(4, "스키마 위반 드롭", status, msg, details)

    def check_5_spend_limits(self) -> CheckResult:
        """Cloudflare Alerting v3 API로 계정 내 예산 알림·지출 상한 지원 여부를 무인 조회."""
        r_avail = self.http.get(f"{self.cf_api_base}/alerting/v3/available_alerts", headers=self._cf_headers())
        r_pol = self.http.get(f"{self.cf_api_base}/alerting/v3/policies", headers=self._cf_headers())

        matching_alerts: list[str] = []
        if r_avail.status_code == 200:
            res = r_avail.json().get("result") or {}
            # available_alerts는 카테고리별 딕셔너리 또는 리스트 형태
            flat_text = json.dumps(res, ensure_ascii=False)
            for cat, entries in (res.items() if isinstance(res, dict) else [("all", res)]):
                if not isinstance(entries, list):
                    continue
                for e in entries:
                    atype = e.get("type", "") if isinstance(e, dict) else str(e)
                    desc = e.get("description", "") if isinstance(e, dict) else ""
                    if any(
                        kw in (atype + " " + desc + " " + str(cat)).lower()
                        for kw in ("billing", "usage", "budget", "spend", "r2", "basin", "pipeline", "block")
                    ):
                        matching_alerts.append(f"{cat}:{atype}")
            has_basin_cap = any(kw in flat_text.lower() for kw in ("basin", "pipelines", "r2")) and (
                "usage_block" in flat_text.lower() or "spend" in flat_text.lower()
            )
        else:
            has_basin_cap = False

        details = {
            "available_alerts_status": r_avail.status_code,
            "policies_status": r_pol.status_code,
            "billing_usage_related_alert_types": matching_alerts[:30],
            "has_detected_basin_or_r2_hard_cap": has_basin_cap,
        }
        if r_avail.status_code == 200:
            status = "PASS" if has_basin_cap else "WARN"
            msg = (
                f"API 조회 완료: 관련 알림 유형 {len(matching_alerts)}개 발견 "
                f"(Basin/R2 하드 지출 상한 {'감지됨' if has_basin_cap else '미감지 -> 앱 레이어 Rate Limiting 필수'})"
            )
        else:
            status = "WARN"
            msg = (
                f"Alerting API HTTP {r_avail.status_code} (토큰에 Notifications Read 권한 부재 가능; "
                "앱 레이어 Rate Limiting 기본 전제 유지)"
            )
        return CheckResult(5, "계정 지출 상한 (API 조회)", status, msg, details)

    def check_6_edges_join_and_sql_primitives(self) -> CheckResult:
        p = self.project_id
        ev = self.fq_events()
        ed = self.fq_edges()
        details: dict[str, Any] = {}

        tests = {
            "merged_user_cte_not_in": f"""
WITH first_edge AS (
  SELECT project_id, from_id, to_id FROM (
    SELECT project_id, from_id, to_id,
           ROW_NUMBER() OVER (PARTITION BY project_id, from_id ORDER BY received_at, to_id) AS rn
    FROM {ed}
    WHERE project_id = '{p}' AND edge_type IN ('identify', 'observed')
      AND from_id NOT IN (SELECT to_id FROM {ed} WHERE project_id = '{p}')
  ) t WHERE rn = 1
)
SELECT COALESCE(fe.to_id, e.distinct_id) AS person_id,
       COUNT(DISTINCT e.event_id) AS distinct_events
FROM {ev} e
LEFT JOIN first_edge fe
  ON fe.project_id = e.project_id AND fe.from_id = e.distinct_id
WHERE e.project_id = '{p}'
GROUP BY 1
ORDER BY 1
""",
            "merged_user_cte_not_exists": f"""
WITH first_edge AS (
  SELECT project_id, from_id, to_id FROM (
    SELECT project_id, from_id, to_id,
           ROW_NUMBER() OVER (PARTITION BY project_id, from_id ORDER BY received_at, to_id) AS rn
    FROM {ed} e1
    WHERE e1.project_id = '{p}' AND e1.edge_type IN ('identify', 'observed')
      AND NOT EXISTS (
        SELECT 1 FROM {ed} e2 WHERE e2.project_id = e1.project_id AND e2.to_id = e1.from_id
      )
  ) t WHERE rn = 1
)
SELECT COALESCE(fe.to_id, e.distinct_id) AS person_id,
       COUNT(DISTINCT e.event_id) AS distinct_events
FROM {ev} e
LEFT JOIN first_edge fe
  ON fe.project_id = e.project_id AND fe.from_id = e.distinct_id
WHERE e.project_id = '{p}'
GROUP BY 1
""",
            "revenue_dedup_qualify": f"""
WITH canonical AS (
  SELECT event_id, properties
  FROM {ev}
  WHERE project_id = '{p}' AND event_kind = 'track' AND event_name = 'Purchase'
  QUALIFY ROW_NUMBER() OVER (PARTITION BY project_id, event_id ORDER BY received_at) = 1
)
SELECT COUNT(*) AS purchases,
       SUM(json_get_int(properties, 'amount')) AS gross
FROM canonical
""",
            "min_by_support": f"""
SELECT from_id, MIN_BY(to_id, received_at) AS first_to
FROM {ed}
WHERE project_id = '{p}'
GROUP BY from_id
""",
        }

        for name, sql in tests.items():
            code, body = self.query_sql(sql)
            details[name] = {
                "status": code,
                "rows": self.extract_rows(body),
                "error": body if code != 200 else None,
            }

        rev_rows = details["revenue_dedup_qualify"]["rows"]
        rev_ok = False
        if rev_rows:
            vals = list(rev_rows[0].values())
            rev_ok = len(vals) >= 2 and int(vals[0]) == 2 and int(vals[1]) == 38

        join_ok = (
            details["merged_user_cte_not_in"]["status"] == 200
            or details["merged_user_cte_not_exists"]["status"] == 200
        )
        details["revenue_exact_38"] = rev_ok
        status = "PASS" if (join_ok and rev_ok) else "FAIL"
        msg = (
            f"NOT_IN={details['merged_user_cte_not_in']['status']}, "
            f"NOT_EXISTS={details['merged_user_cte_not_exists']['status']}, "
            f"QUALIFY_rev={details['revenue_dedup_qualify']['status']}(exact_38={rev_ok}), "
            f"MIN_BY={details['min_by_support']['status']}"
        )
        return CheckResult(6, "엣지 JOIN & 윈도우·매출 축소", status, msg, details)

    def check_7_cleanup_two_phase_and_maintenance(self) -> CheckResult:
        """C1 실제 대용량 R2 파일 적재 -> 60초 커밋 창 교차 -> 새로고침 -> 1초 내 2단계 커밋 검증."""
        details: dict[str, Any] = {}

        # 7-A. 스냅샷 보존 최솟값 탐색 (1일 -> 2일 -> 7일, 카탈로그 레벨 선행 활성화 포함)
        snap_results: dict[str, Any] = {}
        for days in (1, 2, 7):
            rc_cat, out_cat = self.run_wrangler(
                [
                    "basin",
                    "catalog",
                    "snapshot-expiration",
                    "enable",
                    self.bucket,
                    "--older-than-days",
                    str(days),
                    "--retain-last",
                    "5",
                    "--token",
                    self.api_token,
                ]
            )
            rc_tbl, out_tbl = self.run_wrangler(
                [
                    "basin",
                    "catalog",
                    "snapshot-expiration",
                    "enable",
                    self.bucket,
                    self.namespace,
                    self.events_table,
                    "--older-than-days",
                    str(days),
                    "--retain-last",
                    "5",
                ]
            )
            snap_results[f"{days}d"] = {
                "catalog_rc": rc_cat,
                "catalog_out": out_cat[:200],
                "table_rc": rc_tbl,
                "table_out": out_tbl[:200],
            }
            if rc_cat == 0 or rc_tbl == 0:
                details["min_snapshot_days_confirmed"] = days
                break
        details["snapshot_expiration_probe"] = snap_results

        # 7-B. 테이블 단위 컴팩션 OFF (events + identity_edges)
        rc_off_ev, out_off_ev = self.run_wrangler(
            ["basin", "catalog", "compaction", "disable", self.bucket, self.namespace, self.events_table]
        )
        rc_off_ed, out_off_ed = self.run_wrangler(
            ["basin", "catalog", "compaction", "disable", self.bucket, self.namespace, self.edges_table]
        )
        details["compaction_disable"] = {
            "events": {"rc": rc_off_ev, "out": out_off_ev[:200]},
            "edges": {"rc": rc_off_ed, "out": out_off_ed[:200]},
        }

        # 7-C. 15초 주기 하트비트 스레드 (Pipelines 60초 커밋 활성 유지)
        stop_hb = threading.Event()
        hb_sent = {"events": 0, "edges": 0}

        def heartbeat() -> None:
            while not stop_hb.is_set():
                now = datetime.now(timezone.utc)
                try:
                    self.send_stream(
                        self.events_http_url,
                        [
                            self._make_event(
                                event_id=f"ev_hb_{uuid.uuid4().hex[:8]}",
                                received_at=now,
                                occurred_at=now,
                                time_basis="received",
                                event_kind="track",
                                event_name="Heartbeat",
                                distinct_id="hb_u",
                                user_id="hb_u",
                            )
                        ],
                        self.events_stream_token,
                    )
                    hb_sent["events"] += 1
                    self.send_stream(
                        self.edges_http_url,
                        [
                            {
                                "project_id": self.project_id,
                                "from_id": f"hb_anon_{uuid.uuid4().hex[:6]}",
                                "to_id": "hb_u",
                                "received_at": self.iso_utc(now),
                                "occurred_at": self.iso_utc(now),
                                "event_id": f"ev_hbe_{uuid.uuid4().hex[:8]}",
                                "edge_type": "identify",
                                "source_protocol": "segment",
                                "normalization_version": 1,
                            }
                        ],
                        self.edges_stream_token,
                    )
                    hb_sent["edges"] += 1
                except Exception:
                    pass
                stop_hb.wait(15.0)

        hb_thread = threading.Thread(target=heartbeat, daemon=True)
        hb_thread.start()

        try:
            target_mb = self.args.c1_target_mb
            tbl = self.catalog.load_table((self.namespace, self.events_table))
            c1_proj = f"{self.project_id}_c1"
            delete_target_uid = "gdpr_target_u1"

            # 실제 R2 Iceberg 데이터 파일에 ~target_mb 분량의 행을 append한 뒤,
            # 60초 커밋 창을 교차하는 실제 읽기·필터링·재작성 후 2단계 커밋 시험
            print(
                f"  [Check 7] C1 검증: 실제 R2 Iceberg에 ~{target_mb}MB 행 적재 후 "
                "60초 커밋 창 교차 2단계 커밋 시험..."
            )
            arrow_schema = tbl.schema().as_arrow()
            now = datetime.now(timezone.utc)
            old_ts = now - timedelta(days=5)
            # 압축 시 target_mb의 ~1/4~1/2이 되도록 비압축 약 target_mb 분량 생성 (행당 ~4KB)
            n_rows = max(2000, (target_mb * 1024) // 4)
            pad_json = json.dumps({"pad": "p" * 3500})
            sample_row = self._make_event(
                event_id="placeholder",
                received_at=old_ts,
                occurred_at=old_ts,
                time_basis="received",
                event_kind="track",
                event_name="C1BulkRow",
                distinct_id="keep_u",
                user_id="keep_u",
            )
            # Arrow 테이블을 Iceberg 테이블 스키마 타입에 정확히 맞춰 생성
            cols: dict[str, Any] = {}
            for field_arrow in arrow_schema:
                fname = field_arrow.name
                ftype = field_arrow.type
                if fname == "project_id":
                    cols[fname] = pa.array([c1_proj] * n_rows, type=ftype)
                elif fname == "event_id":
                    cols[fname] = pa.array([f"c1_{i}" for i in range(n_rows)], type=ftype)
                elif fname == "distinct_id":
                    cols[fname] = pa.array(
                        [delete_target_uid if i % 100 == 0 else "keep_u" for i in range(n_rows)], type=ftype
                    )
                elif fname == "user_id":
                    cols[fname] = pa.array(
                        [delete_target_uid if i % 100 == 0 else "keep_u" for i in range(n_rows)], type=ftype
                    )
                elif fname == "properties":
                    cols[fname] = pa.array([pad_json] * n_rows, type=ftype)
                elif pa.types.is_timestamp(ftype):
                    ts_base = old_ts if ftype.tz is not None else old_ts.replace(tzinfo=None)
                    ts_val = ts_base if (not field_arrow.nullable or fname in ("received_at", "occurred_at", "original_at", "__ingest_ts")) else None
                    cols[fname] = pa.array([ts_val] * n_rows, type=ftype)
                elif pa.types.is_integer(ftype):
                    cols[fname] = pa.array([1] * n_rows, type=ftype)
                elif fname in sample_row:
                    val = sample_row[fname]
                    if isinstance(val, dict):
                        val = json.dumps(val)
                    cols[fname] = pa.array([val] * n_rows, type=ftype)
                else:
                    cols[fname] = pa.array([None] * n_rows, type=ftype)

            bulk_pa = pa.table(cols, schema=arrow_schema)
            tbl.append(bulk_pa)
            tbl.refresh()
            snap_before = tbl.current_snapshot().snapshot_id if tbl.current_snapshot() else None

            # Phase 1 (긴 재작성 작업: 실제 R2 읽기 + 필터링, 최소 65초 경과 보장해 60초 커밋 창 교차)
            t_prep = time.monotonic()
            scanned = tbl.scan(row_filter=EqualTo("project_id", c1_proj)).to_arrow()
            keep_mask = pa.compute.not_equal(scanned["distinct_id"], delete_target_uid)
            filtered_pa = scanned.filter(keep_mask)
            prep_elapsed = time.monotonic() - t_prep
            min_cross = 65.0 if target_mb >= 64 else 15.0
            if prep_elapsed < min_cross:
                print(f"  [Check 7] 실제 스캔/필터 완료({prep_elapsed:.1f}s), 60초 커밋 창 교차 대기({min_cross - prep_elapsed:.1f}s)...")
                time.sleep(min_cross - prep_elapsed)
            prep_total = time.monotonic() - t_prep

            # Phase 2 (테이블 새로고침 -> 1초 내 짧은 overwrite 커밋)
            tbl.refresh()
            snap_after_prep = tbl.current_snapshot().snapshot_id if tbl.current_snapshot() else None
            details["c1_bulk_rows"] = n_rows
            details["c1_prep_seconds"] = round(prep_total, 1)
            details["snapshot_changed_during_prep"] = snap_before != snap_after_prep

            t_commit = time.monotonic()
            tbl.overwrite(filtered_pa, overwrite_filter=EqualTo("project_id", c1_proj))
            commit_ms = round((time.monotonic() - t_commit) * 1000, 1)
            details["events_2phase_commit_ms"] = commit_ms

            # 7-E. identity_edges에도 같은 삭제 커밋 시험
            ed_tbl = self.catalog.load_table((self.namespace, self.edges_table))
            ed_tbl.refresh()
            t_ed = time.monotonic()
            ed_tbl.delete(EqualTo("to_id", "user_c3"))
            ed_commit_ms = round((time.monotonic() - t_ed) * 1000, 1)
            details["edges_delete_commit_ms"] = ed_commit_ms

            # 7-F. 삭제 결과 검증 (대상 행 0, 정상 행 보존)
            _, b_del = self.query_sql(
                f"SELECT COUNT(*) AS cnt FROM {self.fq_events()} "
                f"WHERE project_id = '{c1_proj}' AND distinct_id = '{delete_target_uid}'"
            )
            _, b_keep = self.query_sql(
                f"SELECT COUNT(*) AS cnt FROM {self.fq_events()} "
                f"WHERE project_id = '{c1_proj}' AND distinct_id = 'keep_u'"
            )
            del_rem = int(next(iter(self.extract_rows(b_del)[0].values()), -1)) if self.extract_rows(b_del) else -1
            keep_rem = int(next(iter(self.extract_rows(b_keep)[0].values()), -1)) if self.extract_rows(b_keep) else -1
            details["gdpr_target_remaining"] = del_rem
            details["keep_rows_remaining"] = keep_rem
            details["keep_rows_expected"] = filtered_pa.num_rows

            ok = del_rem == 0 and keep_rem == filtered_pa.num_rows
            status = "PASS" if ok else "FAIL"
            msg = (
                f"rows={n_rows}, prep={details['c1_prep_seconds']}s(snap_changed={details['snapshot_changed_during_prep']}), "
                f"events_commit={commit_ms}ms, edges_commit={ed_commit_ms}ms, "
                f"del_rem={del_rem}, keep={keep_rem}/{filtered_pa.num_rows}, "
                f"min_snap_days={details.get('min_snapshot_days_confirmed')}"
            )
            return CheckResult(7, "TTL/GDPR 2단계 커밋·컴팩션·스냅샷", status, msg, details)
        except Exception as exc:
            details["error"] = str(exc)
            return CheckResult(7, "TTL/GDPR 2단계 커밋·컴팩션·스냅샷", "FAIL", f"커밋/재작성 실패: {exc}", details)
        finally:
            stop_hb.set()
            hb_thread.join(timeout=5.0)
            details["heartbeats_sent"] = hb_sent
            rc_on_ev, out_on_ev = self.run_wrangler(
                ["basin", "catalog", "compaction", "enable", self.bucket, self.namespace, self.events_table]
            )
            rc_on_ed, out_on_ed = self.run_wrangler(
                ["basin", "catalog", "compaction", "enable", self.bucket, self.namespace, self.edges_table]
            )
            details["compaction_reenable"] = {
                "events": {"rc": rc_on_ev, "out": out_on_ev[:200]},
                "edges": {"rc": rc_on_ed, "out": out_on_ed[:200]},
            }

    def check_8_merge_on_read_support(self) -> CheckResult:
        mor_table_name = f"smoke_mor_{uuid.uuid4().hex[:6]}"
        details: dict[str, Any] = {"table": f"{self.namespace}.{mor_table_name}"}
        try:
            schema = Schema(
                NestedField(1, "id", LongType(), required=True),
                NestedField(2, "label", StringType(), required=True),
            )
            tbl = self.catalog.create_table(
                (self.namespace, mor_table_name),
                schema=schema,
                properties={"format-version": "2", "write.delete.mode": "merge-on-read"},
            )
            mor_pa_schema = pa.schema(
                [
                    pa.field("id", pa.int64(), nullable=False),
                    pa.field("label", pa.string(), nullable=False),
                ]
            )
            tbl.append(
                pa.table(
                    {"id": pa.array([1, 2, 3], type=pa.int64()), "label": pa.array(["keep1", "del2", "keep3"], type=pa.string())},
                    schema=mor_pa_schema,
                )
            )
            tbl.delete(EqualTo("id", 2))
            snap = tbl.current_snapshot()
            details["snapshot_summary"] = dict(snap.summary.additional_properties) if snap and snap.summary else {}
            code, body = self.query_sql(f"SELECT id, label FROM {self.namespace}.{mor_table_name} ORDER BY id")
            details["basin_sql_status"] = code
            details["basin_sql_rows"] = self.extract_rows(body)

            has_pos_del = int(details["snapshot_summary"].get("added-position-deletes", 0) or 0) > 0
            details["used_position_delete_files"] = has_pos_del
            if has_pos_del and code == 200 and len(details["basin_sql_rows"]) == 2:
                return CheckResult(8, "Iceberg merge-on-read 지원", "PASS", "Position Delete 정상 지원 확인", details)
            return CheckResult(
                8,
                "Iceberg merge-on-read 지원",
                "WARN",
                f"CoW로 실행됨(added-position-deletes={has_pos_del}). 기본 CoW 2단계 커밋 전략 유지.",
                details,
            )
        except Exception as exc:
            details["error"] = str(exc)
            return CheckResult(8, "Iceberg merge-on-read 지원", "WARN", f"예외(기본 CoW 유지): {exc}", details)
        finally:
            try:
                self.catalog.drop_table((self.namespace, mor_table_name))
            except Exception:
                pass

    def check_9_reserved_keywords(self) -> CheckResult:
        sql = f"""
SELECT event_kind,
       event_name,
       occurred_at,
       received_at,
       original_at,
       sent_at,
       time_basis,
       view_name,
       platform,
       country_code,
       normalization_version,
       context,
       properties,
       traits
FROM {self.fq_events()}
WHERE project_id = '{self.project_id}'
  AND event_kind IS NOT NULL
  AND occurred_at >= TIMESTAMP '2020-01-01 00:00:00'
ORDER BY occurred_at DESC
LIMIT 5
"""
        code, body = self.query_sql(sql)
        sql_grp = f"""
SELECT event_kind, event_name, platform, COUNT(*) AS cnt
FROM {self.fq_events()}
WHERE project_id = '{self.project_id}'
GROUP BY event_kind, event_name, platform
ORDER BY cnt DESC
"""
        code_g, body_g = self.query_sql(sql_grp)
        ok = code == 200 and code_g == 200
        return CheckResult(
            9,
            "예약어·식별자 확인",
            "PASS" if ok else "FAIL",
            f"unquoted SELECT={code}, GROUP/ORDER BY={code_g}",
            {"select_err": None if code == 200 else body, "group_err": None if code_g == 200 else body_g},
        )

    # ------------------------------------------------------------------
    # Decision Gate Verdict (v4.4 6.8절 결정 규칙 자동 판정)
    # ------------------------------------------------------------------
    def compute_verdict(self) -> dict[str, Any]:
        if not self.results:
            return {
                "code": "SETUP_OR_BOOTSTRAP_FAILED",
                "failed_checks": [],
                "next_action": "체크 실행 전 Setup 또는 Bootstrap 단계에서 중단됨. smoke-report.json의 setup/bootstrap 로그 확인 필요",
            }
        by_id = {r.id: r.status for r in self.results}
        failed = [r.id for r in self.results if r.status == "FAIL"]

        if by_id.get(1) == "FAIL":
            code = "BLOCKED_NO_PARTITION"
            next_action = "일 단위 파티션 부재: 원본 VPS안(olup/porcupine 평가 선행)으로 회귀 검토"
        elif by_id.get(7) == "FAIL" and all(by_id.get(i) != "FAIL" for i in (1, 2, 6, 9)):
            code = "CONDITIONAL_FALLBACK_2TABLE"
            next_action = "Check 7 실패: GDPR 필수 시 v3 2-테이블(landing/curated) 도입, 아니면 순수 Lean Basin으로 PoC 1 진행"
        elif not failed:
            mor_note = " (Check 8 merge-on-read 지원 -> 경량 GDPR 가능)" if by_id.get(8) == "PASS" else ""
            code = "GO_POC1"
            next_action = f"Day 0 통과{mor_note}: 운영 스트림 스키마 확정 및 PoC 1 착수 가능"
        else:
            code = "NEEDS_INVESTIGATION"
            next_action = f"실패 항목 {failed} 원인 분석 후 스키마/설계 보정 필요"

        return {"code": code, "failed_checks": failed, "next_action": next_action}

    def _write_reports(self, verdict: dict[str, Any]) -> None:
        report = {
            "generated_at": datetime.now(timezone.utc).isoformat(),
            "account_id": self.account_id,
            "bucket": self.bucket,
            "namespace": self.namespace,
            "project_id": self.project_id,
            "verdict": verdict,
            "preflight": self.preflight_info,
            "setup": self.setup_info,
            "bootstrap": self.bootstrap_info,
            "results": [asdict(r) for r in self.results],
            "teardown": self.teardown_info,
        }
        (SCRIPT_DIR / "smoke-report.json").write_text(
            json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8"
        )

        lines = [
            "# Hapsu Cloudflare Lean Basin — Day 0 스모크 리포트",
            "",
            f"- 실행 시각 (UTC): `{report['generated_at']}`",
            f"- 버킷 / 네임스페이스: `{self.bucket}` / `{self.namespace}`",
            f"- **최종 게이트 판정**: **`{verdict['code']}`** — {verdict['next_action']}",
            "",
            "| # | 검증 항목 | 결과 | 요약 |",
            "|---|---|---|---|",
        ]
        for r in self.results:
            lines.append(f"| {r.id} | {r.name} | **{r.status}** | {r.summary} |")

        (SCRIPT_DIR / "smoke-report.md").write_text("\n".join(lines) + "\n", encoding="utf-8")

    # ------------------------------------------------------------------
    # Orchestrated entrypoint
    # ------------------------------------------------------------------
    def execute(self) -> int:
        if self.args.preflight:
            ok = self.preflight()
            if self.args.json_summary:
                print(json.dumps(self.preflight_info, ensure_ascii=False))
            return 0 if ok else 2

        if self.args.teardown and not self.args.all:
            self.teardown(delete_bucket=self.args.delete_bucket)
            if self.args.json_summary:
                print(json.dumps({"ok": True, "teardown": self.teardown_info}, ensure_ascii=False))
            return 0

        if self.args.setup and not self.args.all:
            if not self.preflight():
                return 2
            self.setup()
            if self.args.json_summary:
                print(json.dumps({"ok": True, "setup": self.setup_info}, ensure_ascii=False))
            return 0

        # --all 또는 기본 체크 실행
        if self.args.all:
            if not self.preflight():
                self._write_reports(
                    {
                        "code": "PREFLIGHT_FAILED",
                        "failed_checks": [],
                        "next_action": f"누락 권한 보완 필요: {self.preflight_info.get('missing_permissions')}",
                    }
                )
                return 2

        exit_code = 0
        try:
            if self.args.all:
                self.setup()

            only = (
                {int(x.strip()) for x in self.args.only.split(",") if x.strip()}
                if self.args.only
                else set(range(1, 10))
            )

            if not self.args.skip_ingest and (only - {5, 8}):
                self.bootstrap_info = self.bootstrap_ingest()

            check_map = {
                1: self.check_1_partition_and_pruning,
                2: self.check_2_json_and_timestamp_types,
                3: self.check_3_rest_scan_bytes_field,
                4: self.check_4_schema_violation_drop,
                5: self.check_5_spend_limits,
                6: self.check_6_edges_join_and_sql_primitives,
                7: self.check_7_cleanup_two_phase_and_maintenance,
                8: self.check_8_merge_on_read_support,
                9: self.check_9_reserved_keywords,
            }

            for cid in sorted(only):
                print(f"\n>>> [Check {cid}] 실행 중...")
                res = check_map[cid]()
                self.results.append(res)
                print(f"    [{res.status}] #{res.id} {res.name}: {res.summary}")

            verdict = self.compute_verdict()
            exit_code = 0 if verdict["code"] == "GO_POC1" else 1
        finally:
            if self.args.all or self.args.teardown:
                try:
                    self.teardown(delete_bucket=self.args.delete_bucket)
                except Exception as exc:
                    self.teardown_info["teardown_error"] = str(exc)

            verdict = self.compute_verdict()
            self._write_reports(verdict)
            if self.args.json_summary:
                print(
                    json.dumps(
                        {
                            "ok": exit_code == 0,
                            "verdict": verdict,
                            "report_md": str(SCRIPT_DIR / "smoke-report.md"),
                            "report_json": str(SCRIPT_DIR / "smoke-report.json"),
                        },
                        ensure_ascii=False,
                    )
                )

        return exit_code


def main() -> int:
    parser = argparse.ArgumentParser(description="Hapsu Day 0 Cloudflare Basin 무인 9항목 스모크 러너")
    parser.add_argument("--all", action="store_true", help="Preflight -> Setup -> 1~9 검증 -> 자동 Teardown 일괄 실행")
    parser.add_argument("--preflight", action="store_true", help="토큰·권한 사전 점검만 실행")
    parser.add_argument("--setup", action="store_true", help="임시 스모크 리소스 생성만 실행")
    parser.add_argument("--teardown", action="store_true", help="임시 스모크 리소스 정리만 실행")
    parser.add_argument(
        "--delete-bucket",
        action="store_true",
        help="Teardown 시 hapsu-day0-smoke* 버킷 비우기·삭제까지 완전 수행",
    )
    parser.add_argument("--only", default="", help="실행할 체크 번호 쉼표 구분 (예: 1,2,3,6,9)")
    parser.add_argument("--skip-ingest", action="store_true", help="초기 샘플 이벤트 적재 건너뛰기")
    parser.add_argument(
        "--c1-target-mb",
        type=int,
        default=256,
        help="Check 7(C1) 실제 R2 대용량 재작성 크기 MB (기본 256MB, 빠른 테스트는 16 등)",
    )
    parser.add_argument("--json-summary", action="store_true", help="종료 시 기계 판독용 단일 JSON 요약 출력")
    args = parser.parse_args()
    return AutonomousDay0Runner(args).execute()


if __name__ == "__main__":
    sys.exit(main())
