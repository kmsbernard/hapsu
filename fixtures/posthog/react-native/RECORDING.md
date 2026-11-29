# Where the recorded React Native fixtures go

`4.87.3/` holds requests **constructed** from the SDK source (`construct.py`). Real recordings
from a device or emulator (task I8, brief 6.2 common rule 6) are written next to them, one
folder per platform:

```
fixtures/posthog/react-native/4.87.3/recorded-android/
fixtures/posthog/react-native/4.87.3/recorded-ios/
```

They are produced by `poc/5/rn-recorder/postprocess/postprocess.ts` from a recording session
(how to record: `poc/5/rn-recorder/CHECKLIST.md`). Each folder has a `README.md` naming the
device, OS version, SDK version and date, and one JSON file per request in the format of
`fixtures/posthog/README.md` (`scenario`, `method`, `path`, `query`, the adapter-relevant
`headers`, `body` as text, `raw_body_base64` for gzip), plus `recorded` (session run and
request number). Keys are the fixture fakes. The constructed files are not replaced; the
replay tests decide which ones to load.
