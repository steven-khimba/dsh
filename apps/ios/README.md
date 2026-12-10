# Reagent for iPhone

This directory contains the native SwiftUI client for DSH Office. The checked-in
deployment target is iOS 26.0 and the supported toolchain is Xcode 26.6.

Generate the shared Xcode project:

```sh
cd apps/ios
xcodegen generate
```

## Lint

Install [SwiftLint 0.65.1](https://github.com/realm/SwiftLint/releases/tag/0.65.1)
on your PATH and run `npm run lint:swift` from the repository root. The same
check runs in `npm run check` and CI. It covers application, unit-test and
UI-test code. Lint and Swift compiler warnings fail their respective checks.
Inline lint suppressions are prohibited.
The rules reject forced unwraps and casts, implicitly unwrapped optionals,
unhandled throwing tasks and excessive complexity. They also limit source
lines to 120 characters and function bodies to 60 lines.

## Local tests

Run the app and its test suite with the shared scheme on an installed iOS 26.5
iPhone simulator. Use the device ID from `xcrun simctl list devices available`.

```sh
xcodebuild -project DSHOffice.xcodeproj -scheme DSHOffice \
  -destination "platform=iOS Simulator,id=$REAGENT_IOS_SIMULATOR" test
```

The Swift source can also be checked with an older installed simulator SDK. This
checks Swift concurrency and API use on that SDK. Record simulator and physical
iPhone acceptance against the iOS 26.0 deployment target.

```sh
xcrun --sdk iphonesimulator swiftc -typecheck -swift-version 6 -warnings-as-errors \
  -strict-concurrency=complete -target "$(uname -m)-apple-ios26.0-simulator" \
  -sdk "$(xcrun --sdk iphonesimulator --show-sdk-path)" \
  $(find DSHOffice -name '*.swift' -print)
```

## Pilot gateway and TestFlight

Backend data stays with the existing Reagent, CRM, Marketing and private
workspace services. The [native API contract](../../docs/NATIVE-IOS-API.yaml)
documents the versioned endpoints.

1. Rehearse and verify the three additive and rebuild operations under
   `db/operations/` on a copy of the existing account schema before deployment.
   They cover device sessions, the Apple identity migration and native AI
   disclosure acceptance. Retain a D1 recovery bookmark before the production
   schema change.
2. Use team `Q7B779J9VA` and bundle identifier `ai.khimba.reagent` for the
   [Reagent App Store Connect record](https://appstoreconnect.apple.com/apps/6839100453/distribution).
   Set the gateway's `nativeIOS.appIdentifier` to `Q7B779J9VA.ai.khimba.reagent`.
   Verify the HTTPS sign-in callback and invitation universal links on a
   physical device. [Apple Associated Domains](https://developer.apple.com/documentation/xcode/supporting-associated-domains)
3. Keep `nativeIOS.organisations` empty while deploying and verifying the shared
   backend. Verify that the invited Google account can sign in to the intended
   agency from the iPhone.
4. Run `npm run check`, the iOS unit/UI suite and physical-device qualification
   with a gated test agency. Archive the Release scheme against the verified
   HTTPS gateway with the registered signing identity. Verify the archived team,
   bundle ID, entitlements, privacy manifest, version and build number.
5. Upload the signed archive to the matching App Store Connect app record,
   wait for processing and confirm the build appears for the intended internal
   TestFlight group. Verify installation and sign-in from TestFlight before
   treating the release as complete. [Apple build upload](https://developer.apple.com/help/app-store-connect/manage-builds/upload-builds/)

## TLS pinning

Bearer-token traffic to `*.khimba.ai` is SPKI-pinned in
`Core/Networking/TLSPinning.swift` (leaf + WE1 intermediate + GTS Root R4
backup pins, accepted if any presented-chain key matches). Before the
intermediate/root pins approach expiry, recapture the live chain with
`openssl s_client -showcerts`, recompute the SPKI SHA-256 pins, and update
`TLSPinningTests` expectations. Non-DSH hosts keep default trust handling.

## Physical iPhone checks

Use the signed-in build for account access, navigation and RoomPlan checks.
Validate valuation status, follow-up questions, Live Activity UI and voice
controls using the local fixtures. Keep paid requests out of TestFlight
qualification and other [release gates](../../docs/OPERATIONS.md#release-acceptance).

On a LiDAR-equipped iPhone, open a property and choose **Scan room**. Check
camera permission, cancel and retry, then compare the review measurements with
independently measured room dimensions before saving evidence.

### Optional live diagnostics

The following checks require a separately requested live diagnostic and are
disabled as release requirements.

- Use a signed build whose push entitlement matches the gateway APNs environment.
  Start a valuation from a call, tap **Track on Lock Screen**, end the call and
  lock the phone. Verify status updates with the app in the background and tap
  the activity to reopen the same conversation. Repeat for a run that needs
  input. After hang-up, use **Open in Reagent web** in the conversation menu
  to answer structured valuation questions. Verify that switching agency or
  signing out dismisses the activity.
  [Gateway configuration](../../docs/OPERATIONS.md#live-voice-pilot)
- Profile a Release build with Instruments Points of Interest and filter for
  `VoiceGreetingLatency`. Run calls on the speaker, receiver and Bluetooth, then
  repeat with an interruption and a Wi-Fi-to-cellular handover. Compare rendered
  and cancelled attempts. The rendered milestone fires after the entire first
  player buffer has played; it is not a first-sample measurement, so compare
  runs only with controlled buffer sizes. Listen on the device to verify the
  greeting itself.
