# /// script
# requires-python = ">=3.10"
# ///
"""Writes CONSTRUCTED posthog-react-native 4.87.3 request samples (not recordings).

The payloads follow the SDK source (posthog-react-native 4.87.3 and @posthog/core 1.69.2):
property order, keys and values an iOS or Android app with expo-application, expo-device and
expo-localization would send. They are hand-built, so native values (device names, versions,
screen sizes) are plausible, not measured. Replace them with recordings from a real device
(work plan I8). Run from the repository root:

    uv run --script fixtures/posthog/react-native/construct.py
"""

import json
import pathlib

VERSION = "4.87.3"
FAKE_API_KEY = "phc_FAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKE00"
OUT = pathlib.Path(__file__).resolve().parent / VERSION
HEADERS = {"user-agent": f"posthog-react-native/{VERSION}", "content-type": "application/json"}

SESSION = "019ac9e2-0000-7000-8000-00000000a001"
ANON = "019ac9e1-ffff-7000-8000-0000000000aa"

# getAppProperties() with expo-application, expo-device, expo-localization, then
# getCommonEventProperties(): $screen_height/$screen_width, and core's $lib/$lib_version.
IOS = {
    "$device_type": "Mobile",
    "$app_build": "17",
    "$app_name": "Hapsu Demo",
    "$app_namespace": "dev.hapsu.demo",
    "$app_version": "1.4.0",
    "$device_manufacturer": "Apple",
    "$device_name": "iPhone 15",
    "$os_name": "iOS",
    "$os_version": "18.1",
    "$is_emulator": False,
    "$locale": "ko-KR",
    "$timezone": "Asia/Seoul",
}
ANDROID = {
    "$device_type": "Mobile",
    "$app_build": "17",
    "$app_name": "Hapsu Demo",
    "$app_namespace": "dev.hapsu.demo",
    "$app_version": "1.4.0",
    "$device_manufacturer": "Google",
    "$device_name": "Pixel 8",
    "$os_name": "Android",
    "$os_version": "15",
    "$is_emulator": True,
    "$locale": "ko-KR",
    "$timezone": "Asia/Seoul",
}
LIB = {"$lib": "posthog-react-native", "$lib_version": VERSION}


def common(app: dict, screen: tuple[int, int]) -> dict:
    return {**app, "$screen_height": screen[0], "$screen_width": screen[1], **LIB}


def capture(event, distinct_id, user_props, *, ts, uuid, app=IOS, screen=(852, 393),
            session_props=None, identified=False):
    """PostHogCore.capture(): enrichProperties() then $process_person_profile, $is_identified."""
    properties = {
        **(session_props or {}),
        **common(app, screen),
        **user_props,
        "$session_id": SESSION,
        "$process_person_profile": True,
        "$is_identified": identified,
    }
    return {"distinct_id": distinct_id, "event": event, "properties": properties,
            "timestamp": ts, "uuid": uuid}


def identify(distinct_id, anon_id, set_props, set_once, *, ts, uuid, session_props=None):
    """PostHogCore.identify(): enrichProperties({$anon_distinct_id, $set, $set_once}); no $is_identified."""
    properties = {
        **(session_props or {}),
        **common(IOS, (852, 393)),
        "$anon_distinct_id": anon_id,
        # maybeAdd(): $set / $set_once are left out when identify() got no properties.
        **({"$set": set_props} if set_props is not None else {}),
        **({"$set_once": set_once} if set_once is not None else {}),
        "$session_id": SESSION,
    }
    return {"distinct_id": distinct_id, "event": "$identify", "properties": properties,
            "timestamp": ts, "uuid": uuid}


def batch(events, sent_at):
    return {"api_key": FAKE_API_KEY, "batch": events, "sent_at": sent_at}


def request(name, method, path, query, body):
    return name, {
        "scenario": name.rsplit("-", 1)[0],
        "constructed": True,
        "method": method,
        "path": path,
        "query": query,
        "headers": dict(HEADERS),
        "body": None if body is None else json.dumps(body, ensure_ascii=False),
    }


def main() -> None:
    screen_props = {"$screen_name": "Home"}
    requests = [
        # Startup: remote config. With hasFeatureFlags=false the SDK does not call /flags itself.
        request("remote_config-1", "GET", f"/array/{FAKE_API_KEY}/config", "", None),
        # What reloadFeatureFlags() sends (flagsAsync with sendAnonDistinctId, fetchConfig).
        request("flags-1", "POST", "/flags/", "v=2&config=true", {
            "token": FAKE_API_KEY,
            "distinct_id": ANON,
            "groups": {},
            "person_properties": {
                "$app_version": "1.4.0", "$app_build": "17", "$app_namespace": "dev.hapsu.demo",
                "$os_name": "iOS", "$os_version": "18.1", "$device_type": "Mobile", **LIB,
            },
            "group_properties": {},
            "$anon_distinct_id": ANON,
        }),
        # screen() registers $screen_name for the session, so the next event carries it too.
        request("anonymous_session-1", "POST", "/batch/", "", batch([
            capture("$screen", ANON, {"$screen_name": "Home"}, session_props=screen_props,
                    ts="2026-11-29T03:00:00.000Z", uuid="019ac9e2-0001-7000-8000-000000000001"),
            capture("product_viewed", ANON, {"product_id": "p-1"}, session_props=screen_props,
                    ts="2026-11-29T03:00:01.250Z", uuid="019ac9e2-0002-7000-8000-000000000002"),
        ], "2026-11-29T03:00:05.000Z")),
        # identify(): $identify carries $anon_distinct_id, $set, $set_once; later events are identified.
        request("identify-1", "POST", "/batch/", "", batch([
            identify("user-42", ANON, {"email": "a@example.com", "plan": "pro"},
                     {"first_login": "2026-11-29"}, session_props=screen_props,
                     ts="2026-11-29T03:01:00.000Z", uuid="019ac9e2-0003-7000-8000-000000000003"),
            capture("checkout_started", "user-42", {"cart_size": 2}, session_props=screen_props,
                    identified=True, ts="2026-11-29T03:01:02.000Z",
                    uuid="019ac9e2-0004-7000-8000-000000000004"),
        ], "2026-11-29T03:01:03.000Z")),
        # identify() again without reset(): AnonymousId becomes the previous distinct_id.
        request("reidentify-1", "POST", "/batch/", "", batch([
            identify("user-77", "user-42", None, None, session_props=screen_props,
                     ts="2026-11-29T03:02:00.000Z", uuid="019ac9e2-0005-7000-8000-000000000005"),
        ], "2026-11-29T03:02:00.500Z")),
        # alias(), group(), unsetPersonProperties() → capture('$set', {$unset}), and a replay
        # $snapshot that goes through the same queue.
        request("misc-1", "POST", "/batch/", "", batch([
            {"distinct_id": "user-77", "event": "$create_alias",
             "properties": {**common(IOS, (852, 393)), "$session_id": SESSION,
                            "distinct_id": "user-77", "alias": "legacy-77"},
             "timestamp": "2026-11-29T03:03:00.000Z", "uuid": "019ac9e2-0006-7000-8000-000000000006"},
            {"distinct_id": "user-77", "event": "$groupidentify",
             "properties": {**common(IOS, (852, 393)), "$session_id": SESSION,
                            "$group_type": "company", "$group_key": "acme",
                            "$group_set": {"name": "Acme"}},
             "timestamp": "2026-11-29T03:03:01.000Z", "uuid": "019ac9e2-0007-7000-8000-000000000007"},
            capture("$set", "user-77", {"$unset": ["plan"]}, identified=True,
                    ts="2026-11-29T03:03:02.000Z", uuid="019ac9e2-0008-7000-8000-000000000008"),
            capture("$snapshot", "user-77",
                    {"$snapshot_data": [{"type": 2, "data": {}}], "$snapshot_source": "mobile"},
                    identified=True, ts="2026-11-29T03:03:03.000Z",
                    uuid="019ac9e2-0009-7000-8000-000000000009"),
        ], "2026-11-29T03:03:04.000Z")),
        # Android: Platform.OS android, react-native screen dimensions from 'screen'.
        request("android-1", "POST", "/batch/", "", batch([
            capture("app_opened", ANON, {}, app=ANDROID, screen=(915, 412),
                    ts="2026-11-29T03:04:00.000Z", uuid="019ac9e2-000a-7000-8000-00000000000a"),
        ], "2026-11-29T03:04:00.300Z")),
    ]
    OUT.mkdir(parents=True, exist_ok=True)
    for name, entry in requests:
        (OUT / f"{name}.json").write_text(json.dumps(entry, indent=2, ensure_ascii=False) + "\n")


if __name__ == "__main__":
    main()
