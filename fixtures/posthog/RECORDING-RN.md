# Where the recorded React Native fixtures go

`rn-ios/4.87.3/constructed/` and `rn-android/4.87.3/constructed/` hold Format 2 requests
**constructed** from the SDK source. Real recordings from a device or emulator (task I8,
brief 6.2 common rule 6) are written under each platform sender:

```
fixtures/posthog/rn-android/4.87.3/recorded-android/
fixtures/posthog/rn-ios/4.87.3/recorded-ios/
```

They are produced in Format 2 (`format: 2`, allowlisted `request.headers` without cookies,
`request.body_base64`, `request.body_text`, `response`) by `poc/5/rn-recorder/recorder/recorder.ts`
(`--format2-out`) or `poc/5/rn-recorder/postprocess/postprocess.ts` from a recording session
(how to record: `poc/5/rn-recorder/CHECKLIST.md`). Each folder has a `README.md` naming the
device, OS version, SDK version and date, and one Format 2 JSON file per request. Keys are the
fixture fakes. The constructed files are not replaced; both are replayed through the harness.
