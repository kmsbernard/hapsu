# @segment/analytics-react-native 2.20.5 Android — constructed, NOT recorded

`batch-android.json` was written by hand from the SDK source (tag
`@segment/analytics-react-native-v2.20.5`); no device or emulator was run. See
`fixtures/segment/README.md` for the source files each field comes from.

The iOS sample was replaced by the recording in `../recorded-ios/` (#94). Android stays
constructed because 2.20.5's Android native module does not compile on React Native 0.88.1 (see
`harness/recorders/rn/app/variants/segment-legacy/README.md`).
