# Where the recorded React Native fixtures go

`2.20.5/` holds payloads **constructed** from the SDK source. Real recordings from a device or
emulator (task I8, brief 6.2 common rule 6) are written next to them, one folder per platform:

```
fixtures/segment/react-native/2.20.5/recorded-android/
fixtures/segment/react-native/2.20.5/recorded-ios/
```

They are produced by `poc/5/rn-recorder/postprocess/postprocess.ts` from a recording session
(how to record: `poc/5/rn-recorder/CHECKLIST.md`). Each folder has a `README.md` naming the
device, OS version, SDK version and date, and one JSON file per request in the same format as
the existing Segment fixtures (`method`, `path`, `headers`, `receivedAt`, `body`, `sdk`), plus
`scenario`, `query` and `recorded` (session run and request number). Keys are the fixture
fakes. The constructed files are not replaced; the replay tests decide which ones to load.
