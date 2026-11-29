"""Real traffic through the instance's own ingest Worker (no stream HTTP endpoint).

`LiveTraffic` keeps Pipelines committing to today's partition of both tables while a phase
runs: every `interval` seconds one Segment `/v1/batch` with tracks and one identify (which
produces an identity edge). `send_scenario_day` sends the target's day-S activity through
the PostHog adapter (RN `/batch/` and Python), so those rows are mapped by the product.
"""

from __future__ import annotations

import base64
import threading
import uuid
from datetime import UTC, datetime, timedelta
from typing import Any

import httpx

from harness import data
from harness.env import log


def _iso(t: datetime) -> str:
    return t.astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"


class LiveTraffic:
    def __init__(self, ingest_url: str, write_key: str, interval: float = 10.0, tracks: int = 8) -> None:
        self.url = ingest_url.rstrip("/")
        self.auth = "Basic " + base64.b64encode(f"{write_key}:".encode()).decode()
        self.interval, self.tracks = interval, tracks
        self.stop_event = threading.Event()
        self.thread: threading.Thread | None = None
        self.stats = {"batches": 0, "ok": 0, "errors": 0, "events": 0, "identifies": 0, "statuses": {}}
        self.n = 0

    def batch(self) -> dict[str, Any]:
        now = datetime.now(UTC)
        self.n += 1
        anon = f"poc3-live-anon-{uuid.uuid4().hex[:12]}"
        user = f"poc3-live-user-{self.n}"
        items: list[dict[str, Any]] = [
            {"type": "track", "event": "live_ping", "anonymousId": anon, "messageId": str(uuid.uuid4()),
             "timestamp": _iso(now - timedelta(milliseconds=50 * k)), "properties": {"k": k},
             "context": {"library": {"name": "analytics-python", "version": "2.3.3"}}}
            for k in range(self.tracks)
        ]  # fmt: skip
        items.append({"type": "identify", "userId": user, "anonymousId": anon, "messageId": str(uuid.uuid4()),
                      "timestamp": _iso(now), "traits": {"plan": "free"},
                      "context": {"library": {"name": "analytics-python", "version": "2.3.3"}}})  # fmt: skip
        return {"batch": items, "sentAt": _iso(now)}

    def send_once(self, client: httpx.Client) -> int:
        body = self.batch()
        r = client.post(f"{self.url}/v1/batch", json=body, headers={"Authorization": self.auth})
        return r.status_code

    def _loop(self) -> None:
        with httpx.Client(timeout=30) as client:
            while not self.stop_event.is_set():
                self.stats["batches"] += 1
                try:
                    code = self.send_once(client)
                    self.stats["statuses"][str(code)] = self.stats["statuses"].get(str(code), 0) + 1
                    if code == 200:
                        self.stats["ok"] += 1
                        self.stats["events"] += self.tracks + 1
                        self.stats["identifies"] += 1
                    else:
                        self.stats["errors"] += 1
                except httpx.HTTPError:
                    self.stats["errors"] += 1
                self.stop_event.wait(self.interval)

    def start(self) -> LiveTraffic:
        if self.thread is None:
            self.thread = threading.Thread(target=self._loop, name="poc3-traffic", daemon=True)
            self.thread.start()
            log(f"live traffic started: one batch every {self.interval:.0f}s ({self.tracks} tracks + 1 identify)")
        return self

    def stop(self) -> dict[str, Any]:
        self.stop_event.set()
        if self.thread is not None:
            self.thread.join(timeout=40)
            self.thread = None
            log(f"live traffic stopped: {self.stats['ok']}/{self.stats['batches']} batches accepted")
        return dict(self.stats)

    def __enter__(self) -> LiveTraffic:
        return self.start()

    def __exit__(self, *_exc) -> None:
        self.stop()


RN_PROPS = {"$lib": "posthog-react-native", "$lib_version": "4.87.3", "$os_name": "iOS", "$os_version": "18.1",
            "$app_version": "1.4.0", "$device_type": "Mobile", "$screen_name": "Home"}  # fmt: skip
PY_PROPS = {"$lib": "posthog-python", "$lib_version": "7.91.4", "$is_server": True, "$geoip_disable": True}


def scenario_day_batches(now: datetime) -> list[tuple[str, dict[str, Any]]]:
    """Day-S cohort rows as the real SDKs send them (fixtures/posthog/*): (path, body)."""

    def ev(t: datetime, event: str, distinct: str, props: dict[str, Any]) -> dict[str, Any]:
        return {"event": event, "distinct_id": distinct, "properties": props, "timestamp": _iso(t), "uuid": str(uuid.uuid4())}

    t = [now - timedelta(seconds=60 - 2 * k) for k in range(30)]
    rn: list[dict[str, Any]] = []
    rn += [ev(t[k], "screen_opened", data.A3, {**RN_PROPS, "$session_id": "poc3-s-a3"}) for k in range(3)]
    rn.append(ev(t[3], "$identify", data.T, {**RN_PROPS, "$anon_distinct_id": data.A3, "$session_id": "poc3-s-a3"}))
    rn += [ev(t[4 + k], "item_viewed", data.T, {**RN_PROPS, "$session_id": "poc3-s-a3"}) for k in range(3)]
    rn += [ev(t[7 + k], "item_liked", data.T, {**RN_PROPS, "$is_identified": True}) for k in range(2)]
    rn += [ev(t[9 + k], "board_opened", data.B, {**RN_PROPS, "$is_identified": True}) for k in range(2)]
    rn += [ev(t[11 + k], "item_viewed", data.N, {**RN_PROPS, "$is_identified": True}) for k in range(2)]
    # Dedicated Follow-up B user (F + anonymous FA): untouched by same-day run and Sunday cron,
    # rewritten by `poc3 followup-b` on >= S+3 to verify GDPR rewriting of Pipelines-written files.
    rn += [ev(t[13 + k], "screen_opened", data.FA, {**RN_PROPS, "$session_id": "poc3-s-fa"}) for k in range(2)]
    rn.append(ev(t[15], "$identify", data.F, {**RN_PROPS, "$anon_distinct_id": data.FA, "$session_id": "poc3-s-fa"}))
    rn += [ev(t[16 + k], "item_viewed", data.F, {**RN_PROPS, "$session_id": "poc3-s-fa"}) for k in range(2)]
    rn += [ev(t[18 + k], "item_liked", data.F, {**RN_PROPS, "$is_identified": True}) for k in range(2)]
    py = [ev(t[20 + k], "order_completed", data.T, {**PY_PROPS, "amount": 1000 + k}) for k in range(2)]
    py += [ev(t[22 + k], "order_completed", data.F, {**PY_PROPS, "amount": 2000 + k}) for k in range(2)]
    return [("/batch/", {"batch": rn, "sent_at": _iso(now)}), ("/batch/", {"batch": py, "sent_at": _iso(now)})]


def send_scenario_day(ingest_url: str, write_key: str) -> dict[str, Any]:
    out: dict[str, Any] = {"requests": [], "events": 0}
    with httpx.Client(timeout=30) as client:
        for path, body in scenario_day_batches(datetime.now(UTC)):
            r = client.post(f"{ingest_url.rstrip('/')}{path}", json={**body, "api_key": write_key})
            out["requests"].append({"path": path, "status": r.status_code, "events": len(body["batch"])})
            out["events"] += len(body["batch"])
    return out
