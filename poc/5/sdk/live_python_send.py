#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# dependencies = [
#   "segment-analytics-python==2.4.0",
#   "posthog==7.91.4",
# ]
# ///
"""
Sends a deterministic set of live Python SDK events (segment-analytics-python 2.4.0
and posthog 7.91.4 in V0 mode) to a deployed hapsu-ingest URL for PoC 5 live verification.

Credentials are read strictly from environment variables and never printed:
  POC5_INGEST_URL   https://<instance>-ingest.<sub.workers.dev>
  POC5_WRITE_KEY    Write key for the PoC 5 project
  POC5_RUN_TAG      Unique run tag embedded into properties.poc5_run_tag
"""

import json
import os
import sys
import uuid

import posthog
import segment.analytics as segment_analytics


def run_segment(host: str, write_key: str, run_tag: str) -> dict:
    errors: list[str] = []

    def on_error(error, items):
        errors.append(f"{type(error).__name__}: {error}")

    client = segment_analytics.Client(
        write_key=write_key,
        host=host,
        gzip=True,
        sync_mode=True,
        on_error=on_error,
    )

    anon_id = f"{run_tag}-seg-py-anon"
    user_id = f"{run_tag}-seg-py-user"
    event_ids: list[str] = []

    def next_id(label: str) -> str:
        eid = f"{run_tag}-seg-py-{label}-{uuid.uuid4().hex[:8]}"
        event_ids.append(eid)
        return eid

    client.identify(
        user_id=user_id,
        anonymous_id=anon_id,
        traits={"plan": "pro", "poc5_run_tag": run_tag},
        message_id=next_id("identify"),
    )
    client.track(
        user_id=user_id,
        anonymous_id=anon_id,
        event="Order Completed",
        properties={
            "order_id": f"{run_tag}-o1",
            "revenue": 42000,
            "currency": "KRW",
            "poc5_run_tag": run_tag,
            "poc5_sdk": "segment-python",
        },
        message_id=next_id("track1"),
    )
    client.track(
        anonymous_id=anon_id,
        event="Backend Job Finished",
        properties={
            "job": "invoice-sync",
            "duration_ms": 185,
            "poc5_run_tag": run_tag,
            "poc5_sdk": "segment-python",
        },
        message_id=next_id("track2"),
    )
    client.page(
        user_id=user_id,
        name="Server Rendered Pricing",
        properties={
            "url": "https://example.com/pricing?plan=pro",
            "path": "/pricing",
            "poc5_run_tag": run_tag,
            "poc5_sdk": "segment-python",
        },
        message_id=next_id("page"),
    )
    client.group(
        user_id=user_id,
        group_id=f"{run_tag}-org-1",
        traits={"seats": 12, "poc5_run_tag": run_tag},
        message_id=next_id("group"),
    )
    # In sync_mode=True, segment-analytics-python 2.4.0 sets self.consumers = None, so
    # calling shutdown()/join() raises TypeError; all calls have already been sent synchronously.
    return {
        "sdk": "segment-python",
        "version": "2.4.0",
        "sent_events": len(event_ids),
        "event_ids": event_ids,
        "errors": errors,
    }


def run_posthog(host: str, api_key: str, run_tag: str) -> dict:
    errors: list[str] = []

    def on_error(error, items):
        errors.append(f"{type(error).__name__}: {error}")

    client = posthog.Posthog(
        project_api_key=api_key,
        host=host,
        gzip=True,
        sync_mode=True,
        disable_geoip=True,
        on_error=on_error,
    )

    anon_id = f"{run_tag}-ph-py-anon"
    user_id = f"{run_tag}-ph-py-user"
    event_ids: list[str] = []

    def next_id() -> str:
        eid = str(uuid.uuid4())
        event_ids.append(eid)
        return eid

    client.capture(
        distinct_id=user_id,
        event="$identify",
        properties={
            "$anon_distinct_id": anon_id,
            "$set": {"plan": "pro"},
            "poc5_run_tag": run_tag,
            "poc5_sdk": "posthog-python",
        },
        uuid=next_id(),
    )
    client.capture(
        distinct_id=user_id,
        event="order_completed",
        properties={
            "amount": 42000,
            "currency": "KRW",
            "poc5_run_tag": run_tag,
            "poc5_sdk": "posthog-python",
        },
        uuid=next_id(),
    )
    client.capture(
        distinct_id=anon_id,
        event="backend_job_finished",
        properties={
            "job": "invoice-sync",
            "duration_ms": 185,
            "poc5_run_tag": run_tag,
            "poc5_sdk": "posthog-python",
        },
        uuid=next_id(),
    )
    client.group_identify(
        group_type="company",
        group_key=f"{run_tag}-org-1",
        properties={"seats": 12, "poc5_run_tag": run_tag},
    )
    # In sync_mode=True, segment-analytics-python 2.4.0 sets self.consumers = None, so
    # calling shutdown()/join() raises TypeError; all calls have already been sent synchronously.
    return {
        "sdk": "posthog-python",
        "version": "7.91.4",
        "sent_events": len(event_ids) + 1,  # +1 for group_identify
        "event_ids": event_ids,
        "errors": errors,
    }


def main() -> int:
    url = os.environ.get("POC5_INGEST_URL", "").rstrip("/")
    write_key = os.environ.get("POC5_WRITE_KEY", "")
    run_tag = os.environ.get("POC5_RUN_TAG", "")
    if not url or not write_key or not run_tag:
        print(
            json.dumps({"ok": False, "error": "POC5_INGEST_URL, POC5_WRITE_KEY, POC5_RUN_TAG required"}),
            file=sys.stderr,
        )
        return 2

    seg = run_segment(url, write_key, run_tag)
    ph = run_posthog(url, write_key, run_tag)
    ok = len(seg["errors"]) == 0 and len(ph["errors"]) == 0
    print(json.dumps({"ok": ok, "segment": seg, "posthog": ph}))
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
