# Where the recorded React Native fixtures go

Real recordings from a device or emulator (task I8, brief 6.2 common rule 6) are written under each
platform sender:

```
fixtures/segment/rn-android/2.24.2/recorded-android/
fixtures/segment/rn-ios/2.24.2/recorded-ios/
fixtures/segment/rn-legacy/2.20.5/recorded-ios/
```

They are produced in Format 2 (`format: 2`, allowlisted `request.headers` without cookies,
`request.body_base64`, `request.body_text`, `response`) by `harness/recorders/rn/recorder/recorder.ts`
(`--format2-out`) or `harness/recorders/rn/postprocess/postprocess.ts` from a recording session
(how to record: `docs/runbooks/mac-recording/rn-ios-android.md`). Each folder has a `README.md`
naming the device, OS version, SDK version and date, and one Format 2 JSON file per request. Keys
are the fixture fakes. `rn-legacy/2.20.5/constructed/batch-android.json` stays constructed: the
2.20.5 Android native module does not build on React Native 0.88 (#94).
