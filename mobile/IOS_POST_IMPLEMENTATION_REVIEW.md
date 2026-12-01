# Klasio — Post-Implementation Technical Audit & Hardening Review

**Audit Date**: 2026-12-01  
**Audit Environment**: Fedora Linux (no macOS / Xcode / `swiftc` / CocoaPods / physical iPhone available)  
**Overall Readiness State**: **Source Implementation Complete & Linux-Verifiable Checks Passed — Native iOS Compilation, Simulator & Physical-Device QA Outstanding (Not Production-Ready for iOS Release Until Executed on macOS/iPhone)**

---

## 1. Confirmed Implementation Findings, Defects & Applied Hardening Fixes

| Area | Audit Finding / Confirmed Defect | Fix Applied | Verification |
|---|---|---|---|
| **1. TrueDepth Data Consumption** | `TrueDepthEnrollmentCameraView.swift` paired `AVCaptureDepthDataOutput` + `AVCaptureVideoDataOutput` via `AVCaptureDataOutputSynchronizer`, computed distance/consistency metrics, and emitted `onTrueDepthFrame`, **but**: (a) did not measure or enforce RGB/depth timestamp delta (`rgbDepthTimestampDeltaMs`), and (b) `useFaceEnrollment.ts` only displayed `trueDepthSignals` text without consuming depth range/consistency to gate sample acceptance. | Added `rgbDepthTimestampDeltaMs` computation + `50.0 ms` sync threshold in `TrueDepthEnrollmentCameraView.swift`; added `evaluateTrueDepthEnrollmentGate()` in `src/services/trueDepthService.ts` and wired it into `useFaceEnrollment.ts` `runLoopTick()` (`EMBEDDINGS` deferral when too close/far/inconsistent while falling back cleanly to RGB when stale/absent). Clarified that `ARFaceTrackingConfiguration.isSupported` is capability-only (`ARFaceAnchor` is not used). | `iosPlatformAndTrueDepth.test.mjs` `[3]`, `tsc --noEmit` |
| **2. YuNet Fixed Input & 320 Logical Scaling** | `yunet_2023mar.onnx` strictly declares static `[1, 3, 640, 640]` tensor input. The initial iOS `320` top-left embedding trick consumed identical `640×640` tensor FLOPs, differed from Android's centered `(640 - fittedW)/2` letterbox padding, and was not mathematically equivalent to native `320×320` or `640×640` detection. | **Disabled `320` logical scaling path on iOS** in `YuNetDetectorIOS.swift` and `useIosPerceptionFrameProcessor.ts` (forced `640`), switched `packCenteredLetterboxBGRTensor640` to centered `(padX, padY)` letterboxing matching `DirectPerceptionModule.kt` lines 657–658, and kept `useCameraDetection.ts` iOS config at `inputSize: 640`. | Python ONNX centered-640 suite + `iosPlatformAndTrueDepth.test.mjs` `[3B]` + `iosReferenceParity.test.mjs` `[1B]` |
| **3. FrameProcessor Capability Flag Check** | `KlasioPerceptionModels.swift` wrapped `#if VISION_CAMERA_ENABLE_FRAME_PROCESSORS` where both `#if` and `#else` returned hardcoded `true`. | Replaced with runtime ObjC symbol verification: `NSClassFromString("FrameProcessorPlugin") != nil && NSClassFromString("KlasioPerceptionFrameProcessorPlugin") != nil`. | Source inspection + TypeScript tests |
| **4. FrameStore Lifecycle & Stale Handle Fallback (Critical)** | In `KlasioFrameStore.swift`, passing a non-nil evicted or unknown `frameHandleId` silently fell back to `framesByHandle[latestHandleId]`, risking silent embedding extraction from a newer/wrong camera frame; lacked total byte ceiling and explicit timestamp expiration (`maxAgeMs`), and `TrueDepthEnrollmentCameraView` did not clear `KlasioFrameStore` on teardown/interruption. | Rewrote `KlasioFrameStore.requireFrame(forHandleId:maxAgeMs:nowMs:)` so explicit handle IDs **never** fall back to `latestHandleId` (`unknownOrEvictedHandle` / `expiredHandle`), enforced `maxRetainedFrames = 3` + `24 MB` hard memory cap + `2500ms` embedding / `5000ms` photo capture TTL, cleared store on `wasInterruptedNotification`, `didEnterBackgroundNotification`, and teardown, and added shared `BoundedFrameHandleTracker` used by `DirectOnDeviceDetector.ts`. | `iosReferenceParity.test.mjs` `[6]`, `tsc --noEmit` |
| **5. Documentation & Test Arithmetic Reconciliation** | `IOS_IMPLEMENTATION_REPORT.md` cited `"21 / 21"` tests for `7 + 5 + 6 = 18` subtests (mixing top-level `test()` blocks with subtests) and recommended `expo prebuild --clean` without warning against overwriting local native work. | Reconciled exact per-script and TAP counts cleanly (`3` test files, `3` top-level suites + `21` sub-tests = `24` TAP test items in `test:ios`; `258` TAP test items + `1` standalone script across all `18` `npm test` scripts); removed premature readiness phrasing; updated `IOS_DEVELOPMENT.md`, `IOS_PHASE1_AUDIT.md`, `IOS_IMPLEMENTATION_REPORT.md`, and created this review. | Re-ran `npm test`, `npm run test:ios`, `tsc --noEmit` |

---

## 2. TrueDepth Implementation Status

- **Hardware Discovery**: `TrueDepthCapabilityService.swift` queries `AVCaptureDevice.DiscoverySession(deviceTypes: [.builtInTrueDepthCamera], mediaType: .video, position: .front)`, validates `DepthFloat32` / `DepthFloat16` support across `formats`, reports `ARFaceTrackingConfiguration.isSupported`, and emits explicit `rgbFallbackReason` on Simulator or non-TrueDepth devices without fabrication.
- **Synchronized Capture & Depth Consumption**: `KlasioTrueDepthCameraView` runs an exclusive `AVCaptureSession` with `AVCaptureVideoDataOutput` (`32BGRA`, portrait mirrored) + `AVCaptureDepthDataOutput` (`isFilteringEnabled = true`) paired via `AVCaptureDataOutputSynchronizer`, converts depth maps to `kCVPixelFormatType_DepthFloat32`, rejects stale depth pairs (`rgbDepthTimestampDeltaMs > 50ms`), samples valid `[0.12m, 2.0m]` face-region depth pixels, computes `depthValidRatio`, median `faceDistanceCm`, and relief span, and feeds normalized `TrueDepthQualitySignals` to `evaluateTrueDepthEnrollmentGate()` inside `useFaceEnrollment.ts`.
- **Scope Boundaries Preserved**: Only activated for front-camera single-person enrollment on supported hardware when VisionCamera `<Camera>` is unmounted (`resolveSingleCameraOwner`); rear classroom scanning and EdgeFace-XS 512-D RGB templates never use depth values. No liveness or masked-face recognition claim is made.

---

## 3. YuNet Preprocessing Decision

- `yunet_2023mar.onnx` graph signature inspected via `onnxruntime 1.30.0` (`CPUExecutionProvider`) declares fixed input `input: float32[1, 3, 640, 640]`. Passing `[1, 3, 320, 320]` fails with `INVALID_ARGUMENT: Got invalid dimensions ... Got: 320 Expected: 640`.
- **Decision**: Non-equivalent `320` logical embedding on iOS is disabled (`YuNetDetectorIOS.swift` + `useIosPerceptionFrameProcessor.ts` always execute centered `[1, 3, 640, 640]` letterboxing matching Android `DirectPerceptionModule.kt` centered `(640 - fittedW)/2` / `(640 - fittedH)/2` padding).

---

## 4. ONNX Runtime Compatibility

- Parsed raw ONNX protobuf model headers (`backend/.venv/bin/python`):
  - `yunet_2023mar.onnx`: **IR Version 6**, **Opset `ai.onnx` 11** (`cls_{8,16,32}`, `obj_{8,16,32}`, `bbox_{8,16,32}`, `kps_{8,16,32}`).
  - `edgeface_xs.onnx`: **IR Version 8**, **Opset `ai.onnx` 17** (`input: ['batch_size', 3, 112, 112]` -> `embedding: ['batch_size', 512]`).
- Selected iOS runtime `onnxruntime-objc` **`1.20.0`** supports ONNX IR versions up to 10 and opsets up to 21, matching Android's pinned `onnxruntime-android:1.20.0`. Both `.onnx` artifacts were preserved bit-for-bit without re-export.
- **Unverified Without Xcode**: CocoaPods resolution of `onnxruntime-objc` / `onnxruntime-c` `1.20.0` binaries and Apple ARM64 `CPUExecutionProvider` runtime execution remain unverified until macOS `pod install` + Xcode build.

---

## 5. Frame-Store Safety (`KlasioFrameStore.swift` & `BoundedFrameHandleTracker`)

- Bound count (`maxRetainedFrames = 3`) and memory (`maxRetainedBytes = 24 MB`, rejecting single buffers > 24 MB).
- Enforced exact handle lookup (`handleId != nil` throws `unknownOrEvictedHandle` / `expiredHandle` without falling back to `latestHandleId`).
- Enforced TTL (`defaultEmbeddingMaxAgeMs = 2500.0`, `defaultCaptureMaxAgeMs = 5000.0`).
- Cleared frame cache on `AVCaptureSession.wasInterruptedNotification`, `UIApplication.didEnterBackgroundNotification`, view unmount (`willMove(toWindow: nil)`), `dispose()`, and JS detector pause/cleanup (`DirectOnDeviceDetector.clearIosFrameBuffer()`).
- Never retains `CVPixelBuffer` instances across frame processor callback boundaries.

---

## 6. Android Regression Results

- `withDirectPerception.js` pins `VisionCamera_enableFrameProcessors=false` in both `android/build.gradle` and `android/gradle.properties` specifically because installing `react-native-worklets-core@^1.6.3` for iOS would otherwise cause `VisionCamera/android/build.gradle` to activate Android C++ frame processors.
- **`mobile/native/android/**`**: `git diff --stat mobile/native/android/` returned **0 changes**.
- **Android Prebuild & Debug APK Build**:
  - `cd mobile && npx expo prebuild --platform android --no-install` exited `0` cleanly with `VisionCamera_enableFrameProcessors = false`.
  - `cd mobile/android && ./gradlew :app:assembleDebug` exited `0`, producing `mobile/android/app/build/outputs/apk/debug/app-debug.apk` (`329 MB`) across `arm64-v8a`, `armeabi-v7a`, `x86`, and `x86_64`, compiling `DirectPerceptionModule.kt` and `DirectPerceptionPackage.kt` cleanly. (Not installed/executed on physical Android device during this audit because no ADB device was connected.)

---

## 7. Expanded Reference Parity & Alignment Results (Python/ORT Baseline)

> **Important Distinction**: These metrics compare `onnxruntime` Python + `cv2.warpAffine` vs an exact Python numerical replica of `FaceAlignerIOS.swift` (`solveInverseSimilarity2x3` + `warpBilinear112`) and `YuNetDetectorIOS` centered-640 letterboxing (`ios_reference_parity.json`). **Compiled Swift execution on iOS has not yet run.**

| Subject / Variant | Size / Aspect | Centered 640 Scale / Pad | YuNet Conf | Pixel MAE (`0..255`) | Max Abs Pixel Err | `FaceAlignerIOS` Math vs OpenCV Cosine | Cosine to Upright Base |
|---|---|---|---|---|---|---|---|
| `student_s1.jpg` | `640×640` (`1:1`) | `1.000 / (0, 0)` | `0.9546` | `0.2468` | `0.500` (`0 > 1`) | `0.999894` | `1.0000` |
| `student_karan.jpg` | `640×640` (`1:1`) | `1.000 / (0, 0)` | `0.9490` | `0.2481` | `0.501` (`0 > 1`) | `0.999965` | — |
| `student_s3.jpg` | `511×511` (`1:1`) | `1.000 / (0, 0)` | `0.9149` | `0.2182` *(was `0.2247`)* | `0.500` *(was `58–62` before boundary fix)* | `0.999984` | — |
| `student_unknown.jpg` | `640×640` (`1:1`) | `1.000 / (0, 0)` | `0.9484` | `0.2470` | `0.501` (`0 > 1`) | `0.999970` | — |
| `aspect_16_9_1280x720` | `1280×720` (`16:9`) | `0.500 / (0, 140)` | `0.9413` | — | — | — | `0.9404` |
| `aspect_4_3_640x480` | `640×480` (`4:3`) | `1.000 / (0, 80)` | `0.9518` | — | — | — | `0.8860` |
| `aspect_9_16_720x1280` | `720×1280` (`9:16`) | `0.500 / (140, 0)` | `0.9413` | — | — | — | `0.9434` |
| `rotated_90cw_normalized` | `720×1280` | `0.500 / (140, 0)` | `0.9413` | — | — | — | `0.9434` |
| `rotated_180_normalized` | `720×1280` | `0.500 / (140, 0)` | `0.9413` | — | — | — | `0.9434` |
| `rotated_270cw_normalized` | `720×1280` | `0.500 / (140, 0)` | `0.9413` | — | — | — | `0.9434` |
| `mirrored_selfie_normalized` | `720×1280` | `0.500 / (140, 0)` | `0.9413` | — | — | — | `0.9434` |
| `mirrored_raw_flipped` | `720×1280` | `0.500 / (140, 0)` | `0.9345` | — | — | — | `0.9157` |

- `FaceAligner.computeSimilarityTransform` transform parameter deltas vs Python/Kotlin `solve_similarity_kotlin` (`|da|, |db|, |dtx|, |dty|`) verified `< 1e-4` across all 4 reference subjects.

---

## 8. Dependency, Expo Configuration & Prebuild Idempotency

- **Packages Verified**: `react-native-vision-camera` `4.7.3` (`^4.6.3`), `react-native-worklets` `0.10.1`, `react-native-worklets-core` `1.6.3` (`^1.6.3`), `expo` `~57.0.26`, `react-native` `0.86.3`.
- **Autolinking**: `npx expo-modules-autolinking resolve --platform apple --json` detects `klasio-perception` (`KlasioPerceptionModule`).
- **Podspec & Deployment Target**: `KlasioPerception.podspec` targets iOS `16.4` (matching `ios/Podfile.properties.json` & `project.pbxproj`), `static_framework = true`, `ExpoModulesCore`, `VisionCamera`, `onnxruntime-objc` `1.20.0`.
- **Babel & Worklets**: `babel-preset-expo` transforms `useIosPerceptionFrameProcessor.ts` with `'react-compiler': true` producing `__workletHash`, `__initData`, and `__closure` keys compatible with `react-native-worklets-core`'s `isWorklet()`.
- **Repeated Prebuild Idempotency**: Running `npx expo prebuild --platform ios --no-install` twice without `--clean` kept `yunet_2023mar.onnx` at exact `4` lines (`2` `in Resources` refs), `edgeface_xs.onnx` at exact `4` lines (`2` `in Resources` refs), and `$VCEnableFrameProcessors=true` at exact `1` line in `Podfile`.

---

## 9. Complete Reconciled Verification Counts

- **`git diff --check`**: Passed (exit `0`).
- **`npx tsc --noEmit`**: Passed (`TSC_OK`, 0 errors).
- **Mobile `npm test` (18 scripts, all exited `0`, 0 failed, 0 skipped)**:
  - `test:storage`: standalone Node assertion script passed
  - `test:ios`: `24/24` TAP test items (3 files, 3 top-level blocks + 21 sub-tests: `nativePerceptionBridge` 7 sub-tests, `iosReferenceParity` 7 sub-tests, `iosPlatformAndTrueDepth` 7 sub-tests)
  - `test:provenance` (`3/3`), `test:perception` (`5/5`), `test:tracker` (`8/8`), `test:quality` (`11/11`), `test:embedder` (`12/12`), `test:matcher` (`14/14`), `test:accumulator` (`16/16`), `test:enrollment` (`21/21`), `test:review` (`33/33`), `test:sync` (`14/14`), `test:session` (`11/11`), `test:gallery` (`11/11`), `test:student` (`5/5`), `test:requests` (`4/4`), `test:nav` (`47/47`), `test:workflow` (`19/19`).
  - Total Node `--test` TAP items across the 17 TAP scripts: **`258 / 258` passed** (+ `test:storage`).

---

## 10. Remaining macOS / Xcode Requirements & Exact Next Build Commands

The following steps are required before declaring the iOS app buildable/shippable:
1. **CocoaPods & Xcode Compile** (requires macOS + Xcode 16+):
   ```bash
   cd mobile
   npx expo prebuild --platform ios
   cd ios && pod install --repo-update && cd ..
   npx expo run:ios
   ```
   *(Or for signed cloud development builds once Apple Developer credentials exist: `cd mobile && npx eas-cli build --platform ios --profile development`.)*
2. **Physical iPhone & Simulator QA**:
   - Run iOS Simulator (`iPhone 16` / latest) to verify Expo boot guard, fallback `rgbFallbackReason`, SQLite + Keychain session persistence, and `UIActivityViewController` report export.
   - Run a **TrueDepth-capable iPhone** and a **non-TrueDepth iPhone**: verify `klasioPerceptionFrame` live worklet detections & orientation, cross-platform matching against existing Android-enrolled templates, front-camera TrueDepth gating vs camera switch/interruption recovery, and thermal/CPU stability.

---

## 11. Final RGB Fallback, Coordinate Mapping, Synchronization & Error Distribution Review

### 11.1 TrueDepth RGB Fallback Correctness (`trueDepthService.ts` & `useFaceEnrollment.ts`)
Verified deterministically in `iosPlatformAndTrueDepth.test.mjs` (`[1]`, `[2]`, `[3]`):
- **Unsupported hardware / Simulator**: `shouldUseTrueDepthCameraSession()` returns `false`, `resolveSingleCameraOwner()` selects `'vision_camera'`, and `evaluateTrueDepthEnrollmentGate(null)` returns `{ allowCapture: true, usedDepth: false }`. Ordinary RGB enrollment proceeds uninterrupted.
- **Missing or insufficient depth (`NO_DEPTH` / `RGB_FALLBACK` / `faceDistanceCm == null` / `depthValidRatio < 0.45`)**: Treated strictly as unavailable depth (`{ allowCapture: true, usedDepth: false }`), never as a failed quality gate.
- **Stale depth (`rgbDepthTimestampDeltaMs > maxSyncDeltaMs` or `signalAgeMs > maxSignalAgeMs`)**: Triggers transparent per-frame RGB fallback (`{ allowCapture: true, usedDepth: false }`).
- **Valid depth failure**: Only when `hasDepth === true`, fresh (`delta <= maxSyncDeltaMs`, `signalAgeMs <= maxSignalAgeMs`), `depthValidRatio >= 0.45`, finite `faceDistanceCm`, and not `NO_DEPTH`/`RGB_FALLBACK` will unacceptable distance (`TOO_CLOSE` / `TOO_FAR` / `!distanceInRange`) or `!depthConsistencyOk` block capture (`allowCapture: false, usedDepth: true`).
- **Mid-session failure recovery without app restart**: `onTrueDepthSessionError` synchronously sets `useTrueDepthRef.current = false`, clears `KlasioFrameStore` / cached signals, and flips `trueDepthFallbackReason` so `cameraOwner` switches immediately to `'vision_camera'` + `iosFrameProcessor` within the active session.

### 11.2 RGB / Depth Coordinate Alignment (`TrueDepthCapabilityService.swift` & `TrueDepthEnrollmentCameraView.swift`)
- **Orientation & Mirroring**: `AVCaptureVideoDataOutput` and `AVCaptureDepthDataOutput` both configure `.portrait` and `isVideoMirrored = true`; `dataOutputSynchronizer` now explicitly verifies `isDepthOrientationAligned` (`vConn.videoOrientation == dConn.videoOrientation && vConn.isVideoMirrored == dConn.isVideoMirrored`) before reading depth pixels.
- **Format & Resolution**: Depth buffers are converted to `kCVPixelFormatType_DepthFloat32` (meters) at the hardware depth resolution (`CVPixelBufferGetWidth/Height`); `TrueDepthCapabilityService.selectTrueDepthDeviceAndFormat()` now penalizes mismatched video-vs-depth aspect ratios so `4:3` RGB pairs match `4:3` depth when available.
- **Face-Region Projection & Distance/Invalid Handling**: Samples normalized inner `[20%..80%]` face oval points with centered FOV aspect-ratio adjustment when `rgbAspect` differs from `depthAspect`, filters finite meters in `(0.12, 2.0)`, requires `>= 5` valid samples, computes median `faceDistanceCm`, `[26, 80] cm` range check, and `p85 - p15` relief span (`[0.6, 18.0] cm`).
- **Documented Limitations**:
  - `AVDepthData.cameraCalibrationData` (`intrinsicMatrix`, `intrinsicMatrixReferenceDimensions`, lens distortion tables) is **not** applied yet; coordinate mapping relies on matching `.portrait` orientation/mirroring + centered aspect-crop projection.
  - Capture connections are fixed to `.portrait`; landscape/upside-down rotation during front enrollment and physical-sensor optical offset parallax are untested on Linux and require TrueDepth device verification.

### 11.3 Synchronization Threshold Behavior
- `TrueDepthEnrollmentCameraView` computes `abs(CMTimeGetSeconds(syncedVideo.timestamp) - CMTimeGetSeconds(syncedDepth.timestamp)) * 1000.0` for `AVCaptureDataOutputSynchronizer` pairs and drops `depthData` (`nil` -> `NO_DEPTH` RGB fallback) whenever the delta exceeds configurable `depthSyncThresholdMs` (default `50.0 ms`, exposed via `Prop("depthSyncThresholdMs")` in `KlasioPerceptionModule.swift` and `TrueDepthEnrollmentView.tsx`; min `10.0 ms`), matching `DEFAULT_TRUEDEPTH_MAX_SYNC_DELTA_MS = 50.0` in `trueDepthService.ts`.
- **Important**: `50 ms` (~1.5 frames at 30 fps) is a **software synchronization tolerance heuristic** to prevent pairing lagged depth with a newer RGB face position — it is **not** a hardware shutter-sync guarantee.

### 11.4 Alignment Error Distribution & Boundary Fix Analysis (`FaceAlignerIOS.swift`)
- **Root Cause of Prior `student_s3.jpg` Spike (`58–62` pixel error)**: On `student_s3.jpg` (`511×511`), the similarity warp mapped 3 border pixels on the outer right rim (`col=110..111`, `row=3, 11, 12` -> `sx in [510.559, 510.903]`) strictly far from facial landmarks (`>= 37 px` from eyes/nose/mouth). `FaceAlignerIOS.sampleBilinearRGB` previously had an early cutoff at `rgba.width - 1 + 0.5` (`510.5`), returning `[0, 0, 0]`, whereas OpenCV `BORDER_CONSTANT` blends edge pixel `510` against border `0` across `(510.0, 511.0)`.
- **Measured Before vs After Fix (Python vs Exact Swift `sampleBilinearRGB` Equation)**:
  - **Before fix on `student_s3.jpg`**: `MAE = 0.2247`, `max = 58.000` (up to `62.0` under uint8 rounding), pixels `>1`: `3/12544`, `>5`: `3`, `>10`: `3`, `>30`: `1` (all 3 at `col >= 110`); `cos = 0.999984`.
  - **After fix (`sx <= -1.0 || sy <= -1.0 || sx >= Double(rgba.width) || sy >= Double(rgba.height)`)**: Across all 4 reference images (`student_s1`, `student_karan`, `student_s3`, `student_unknown`), pixels `>1`: **`0/12544`**, `>5`: **`0`**, `>10`: **`0`**, `>30`: **`0`**, `maxAbsPixelError`: **`0.500–0.501`**, `MAE`: **`0.2182–0.2481`**, `EdgeFace cos >= 0.999894`. Both before and after, interior facial features were virtually identical (`<= 0.501` quantization rounding) and fully acceptable for EdgeFace inference.

---

## 12. Cross-Platform Transformed-Image Analysis & Final Acceptance Statement

### 12.1 Algorithmic Android Math vs iOS Swift Math (`crossPlatformAlgorithmicTransforms`)
> **Separation Notice**: Table metrics below compare **exact mathematical replicas** of Android `DirectPerceptionModule.kt` (`fitScale`, `Bitmap` center letterbox + `mirrorInputHorizontally`, `Matrix` alignment) vs iOS `YuNetDetectorIOS` / `FaceAlignerIOS` running under Python ONNX Runtime `1.30.0` + OpenCV `5.0.0`. **Live compiled Android ART (`DirectPerceptionModule.kt`) and compiled iOS Swift (`KlasioPerception`) native binaries were NOT executed** on this Fedora Linux host (no connected ADB device and no macOS/Xcode).

| Transform Case (`student_s1.jpg`) | Output W×H | Front Unmirror | Android Conf | iOS Conf | 112×112 Crop MAE | `cos(Android Algo, iOS Algo)` |
|---|---|---|---|---|---|---|
| Normal upright portrait | `720×1280` | No | `0.9484` | `0.9485` | `0.448` | `0.999841` |
| Rotated `90° CW` -> upright | `720×1280` | No | `0.9484` | `0.9485` | `0.448` | `0.999841` |
| Rotated `180°` -> upright | `720×1280` | No | `0.9484` | `0.9485` | `0.448` | `0.999841` |
| Rotated `270° CW` -> upright | `720×1280` | No | `0.9484` | `0.9485` | `0.448` | `0.999841` |
| Horizontal mirror (raw flipped) | `720×1280` | No | `0.9477` | `0.9478` | `0.495` | `0.999813` |
| Front camera orientation & unmirror | `720×1280` | Yes | `0.9484` | `0.9485` | `0.448` | `0.999841` |
| Aspect `1:1` | `640×640` | No | `0.9546` | `0.9546` | `0.248` | `0.999931` |
| Aspect `4:3` | `640×480` | No | `0.9547` | `0.9547` | `0.247` | `0.999932` |
| Aspect `16:9` | `1280×720` | No | `0.9484` | `0.9485` | `0.462` | `0.999869` |

### 12.2 Final Acceptance Statement: EAS iOS Development Build Readiness
- **Source Implementation Readiness**: **YES — ready to generate and run an EAS iOS development build** *(provided the team adds `mobile/eas.json` with a `development` profile and connects an Apple Developer account / signing credentials; `app.json` already configures `ios.bundleIdentifier: "com.klasio.app"`, permissions, and plugins).*
- **Android Preservation**: Verified untouched (`git diff --stat mobile/native/android/` is empty; Android debug APK assembled cleanly).
- **Remaining Native Blockers (Before Production Release)**:
  1. CocoaPods (`onnxruntime-objc` `1.20.0`, `VisionCamera` `4.7.3`) and Xcode Swift compilation of `KlasioPerception`.
  2. Live device execution on non-TrueDepth iPhone, TrueDepth iPhone, and iOS Simulator (verifying live frame processor orientation, `AVDepthData` physical coordinate overlap vs `cameraCalibrationData`, mid-session RGB fallback under hardware interruption, and real cross-device cosine parity against live Android detections).
