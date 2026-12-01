# Klasio — iOS Implementation Status Report

## 1. Executive Summary & Readiness Status

Source implementation and Linux-verifiable checks are complete for Klasio's native iOS perception module (`KlasioPerception`), VisionCamera v4 Frame Processor plugin (`klasioPerceptionFrame`), optional single-owner front-camera TrueDepth capture surface (`KlasioTrueDepthCameraView`), cross-platform TypeScript contracts/adapters, and Expo CNG config plugin integration. Existing Android (`DirectPerceptionModule.kt`), backend FastAPI services, PostgreSQL schema, ReBAC/IAC authorization rules, and student biometric templates remain intact.

> **Verification Scope Boundary**: Executed on **Fedora Linux** without macOS, Xcode, `swiftc`, CocoaPods, or physical iPhone hardware. This implementation is **not yet build-verified on Xcode or physical-device-verified** and therefore must not be described as production-ready on iOS until macOS compilation and physical iPhone QA complete.

| Gate | Status | Notes |
|---|---|---|
| Source implementation complete | **Complete** | Swift, ObjC, Podspec, TS bridge/hooks, CNG plugin, tests |
| Linux-verifiable checks | **Passed** | `tsc`, `git diff --check`, 18 `npm test` scripts, Python ORT parity, Android `assembleDebug`, iOS prebuild idempotency |
| Native Xcode compilation Verified | **Pending** | Requires macOS + Xcode (`pod install` + `xcodebuild` / `npx expo run:ios`) |
| iOS Simulator Verified | **Pending** | Requires macOS Simulator runtime |
| Physical iPhone Verified | **Pending** | Requires iPhone target & signing credentials |
| TrueDepth Hardware Verified | **Pending** | Requires TrueDepth-equipped physical iPhone |

---

## 2. Implemented Architecture Summary

### 2.1 Cross-Platform Shared Boundary
- **Contracts ([src/perception/contracts.ts](mobile/src/perception/contracts.ts))**: Added native capability, readiness, landmark-naming, frame-transform, and TrueDepth contracts (`CANONICAL_MODEL_ARTIFACTS`, `PerceptionCapabilities`, `PerceptionReadinessStatus`, `TrueDepthCapabilities`, `TrueDepthQualitySignals` including `rgbDepthTimestampDeltaMs`).
- **Platform Bridge ([src/services/nativePerceptionBridge.ts](mobile/src/services/nativePerceptionBridge.ts))**: Dispatches Android (`NativeModules.DirectPerception` via `viewTag`) vs iOS (`KlasioPerception` via `frameHandleId`), removes the `mock://` report fallback in [nativePerception.ts](mobile/src/services/nativePerception.ts), and provides `BoundedFrameHandleTracker` (count cap 3, byte cap, `2500ms` TTL, strict lookup, interruption clear).
- **Detectors & Embedders ([DirectOnDeviceDetector.ts](mobile/src/lab/adapters/detectors/DirectOnDeviceDetector.ts), [EdgeFaceEmbedder.ts](mobile/src/lab/adapters/recognizers/EdgeFaceEmbedder.ts))**: Fixed `EDGEFACE_XS_MANIFEST.fileSizeBytes` to `7277264` bytes; routed iOS frame ingestion, expiry rejection, `computeEmbeddingFromFrame`, and batched `embedFaces` without touching Android paths.
- **Startup, Worklet Hook & UX ([_layout.tsx](mobile/src/app/_layout.tsx), [useIosPerceptionFrameProcessor.ts](mobile/src/hooks/useIosPerceptionFrameProcessor.ts), [notificationAlertService.ts](mobile/src/services/notificationAlertService.ts), [notifications/index.tsx](mobile/src/app/notifications/index.tsx))**: Unified startup readiness check via `resolvePerceptionReadiness()`; guarded VisionCamera worklet hooks strictly to `Platform.OS === 'ios'`; surfaced cross-platform HUD alerts beyond `ToastAndroid`.

### 2.2 Native iOS Module (`mobile/modules/klasio-perception/`)
- **Bundle & Runtime ([KlasioPerceptionModels.swift](mobile/modules/klasio-perception/ios/KlasioPerceptionModels.swift), [KlasioPerceptionErrors.swift](mobile/modules/klasio-perception/ios/KlasioPerceptionErrors.swift))**: Byte-size and `CryptoKit.SHA256` verification of `yunet_2023mar.onnx` (`232,589` bytes, IR 6, opset 11) and `edgeface_xs.onnx` (`7,277,264` bytes, IR 8, opset 17) prior to `onnxruntime-objc` `1.20.0` session init; runtime Objective-C class check (`NSClassFromString`) for frame processor availability.
- **YuNet Preprocessing Decision ([YuNetDetectorIOS.swift](mobile/modules/klasio-perception/ios/YuNetDetectorIOS.swift))**: Because `yunet_2023mar.onnx` declares static `[1, 3, 640, 640]` inputs, the non-equivalent `320` top-left embedding path was **disabled** on iOS; all iOS detections execute centered `[1, 3, 640, 640]` letterboxing matching Android's centered `(640 - fittedW)/2, (640 - fittedH)/2` padding.
- **Alignment & Embedding ([FaceAlignerIOS.swift](mobile/modules/klasio-perception/ios/FaceAlignerIOS.swift), [EdgeFaceRecognizerIOS.swift](mobile/modules/klasio-perception/ios/EdgeFaceRecognizerIOS.swift))**: Top-left bilinear 5-point similarity transform + 15%-padded fallback crop and 512-D L2 normalization with `0.999` single-vs-batch cosine parity guard.
- **Frame Store & Plugin ([KlasioFrameStore.swift](mobile/modules/klasio-perception/ios/KlasioFrameStore.swift), [KlasioFrameProcessorPlugin.swift](mobile/modules/klasio-perception/ios/KlasioFrameProcessorPlugin.swift))**: Strict handle-based cache (`maxRetainedFrames = 3`, `24 MB` memory ceiling, `2500ms` embedding TTL, zero fallback from invalid/evicted handles to `latestHandleId`, cleared on teardown/interruption/backgrounding).
- **Optional TrueDepth ([TrueDepthCapabilityService.swift](mobile/modules/klasio-perception/ios/TrueDepthCapabilityService.swift), [TrueDepthEnrollmentCameraView.swift](mobile/modules/klasio-perception/ios/TrueDepthEnrollmentCameraView.swift))**: `AVCaptureDataOutputSynchronizer` + `AVDepthDataOutput` (`DepthFloat32`) timestamp-matched (`rgbDepthTimestampDeltaMs <= 50ms`) distance/relief gating consumed by `evaluateTrueDepthEnrollmentGate` in [useFaceEnrollment.ts](mobile/src/hooks/useFaceEnrollment.ts), strictly single-owner for front enrollment with transparent RGB fallback. `ARFaceTrackingConfiguration.isSupported` is checked for hardware capability reporting only (no `ARFaceAnchor` session is run).

---

## 3. Reconciled Verification Ledger (Linux Host)

- **`npx tsc --noEmit`**: Passed (`TSC_OK`, 0 errors).
- **`git diff --check`**: Passed (0 whitespace errors); `git diff --stat mobile/native/android/` = 0 changes.
- **Full `npm test` Suite (18 scripts, 258 TAP test items + 1 standalone SQLite script)**: **All passed, 0 failed, 0 skipped**:
  - `test:storage` (standalone assertion script passed)
  - `test:ios` (3 files, 3 top-level suites + 21 sub-tests = **24** TAP test items passed: `nativePerceptionBridge` 7 sub-tests + 1 block, `iosReferenceParity` 7 sub-tests + 1 block, `iosPlatformAndTrueDepth` 7 sub-tests + 1 block)
  - Remaining 16 scripts: `test:provenance` (3), `test:perception` (5), `test:tracker` (8), `test:quality` (11), `test:embedder` (12), `test:matcher` (14), `test:accumulator` (16), `test:enrollment` (21), `test:review` (33), `test:sync` (14), `test:session` (11), `test:gallery` (11), `test:student` (5), `test:requests` (4), `test:nav` (47), `test:workflow` (19).
- **Android Prebuild & Build Regression**: `npx expo prebuild --platform android --no-install` + `./gradlew :app:assembleDebug` succeeded across all 4 ABIs (`329 MB` `app-debug.apk`), with `VisionCamera_enableFrameProcessors=false` preserved.
- **iOS Prebuild Idempotency**: Repeated `npx expo prebuild --platform ios --no-install` runs (without `--clean`) kept exact single Podfile `$VCEnableFrameProcessors=true`, exact 4 lines (`2` `Resources` refs) per `.onnx` model in `project.pbxproj`, and autolinked `klasio-perception`.

For detailed per-section audit findings, defect fixes, and expanded Python parity numbers, see [IOS_POST_IMPLEMENTATION_REVIEW.md](./IOS_POST_IMPLEMENTATION_REVIEW.md).
