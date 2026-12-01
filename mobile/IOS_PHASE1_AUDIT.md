# Klasio iOS Port — Phase 1 Audit and Implementation Plan

## Current architecture

Klasio is an Expo SDK 57 / React Native 0.86.3 application. The app routes, attendance workflows, tracking, matching, quality checks, enrollment controller, local repositories, synchronization queue, and most services are TypeScript and are already shared by Android and iOS. A separate Swift application is not needed.

`mobile/ios/` and `mobile/android/` are ignored generated projects. Native changes must live in source-controlled module/plugin inputs and be reproduced by Expo autolinking or config plugins. The existing `withDirectPerception` plugin changes Android Gradle/MainApplication and copies Kotlin sources and ONNX files. It has no iOS implementation. Android's `DirectPerceptionPackage` registers one legacy React Native module named `DirectPerception`.

The existing shared domain contracts in `src/perception/contracts.ts` already cover normalized face boxes, five named landmarks, raw frames, detections, model manifests, embedder/recognizer/detector interfaces, galleries, enrollment, and attendance workflows. The production native adapter layer does not yet honor that separation: `DirectOnDeviceDetector`, `EdgeFaceEmbedder`, and `nativePerception.ts` reach into `NativeModules.DirectPerception`; detection and embedding calls take an Android camera view tag.

## Native implementation found

`native/android/.../DirectPerceptionModule.kt` is 1,090 lines. It owns ONNX Runtime setup, native `CameraView` lookup, camera preview bitmap capture, YuNet preprocessing/decoding/NMS, five-point affine alignment, EdgeFace inference, batched inference verification, profile-photo crop/encoding, report export/share, and session cleanup. It uses reflection to read VisionCamera's Android `previewView`, and stores the latest bitmap as mutable module state for later embedding calls.

The current frame path is not a VisionCamera frame processor. The app runs a JS timer, calls native detection through a view tag, and the Kotlin module reads a bitmap from the preview view. Another detector path calls `Camera.takeSnapshot()` and passes a JPEG URI. This differs from the requested iOS design: iOS should process VisionCamera's native `CVPixelBuffer` inside a frame processor, without reading preview screenshots or serializing camera frames over the React Native bridge.

## Model and preprocessing facts from source

The same two ONNX files are present in `src/lab/models/` and `native/android/assets/models/`; their duplicate copies have matching SHA-256 hashes. `EdgeFaceEmbedder`'s manifest says `fileSizeBytes: 7276467`, but the actual EdgeFace file is 7,277,264 bytes (797 bytes larger). Resolve that stale manifest value before using it for runtime validation.

| Model | Source-declared input | Source-declared output/use | SHA-256 |
| --- | --- | --- | --- |
| `yunet_2023mar.onnx` | `input`, float32 NCHW `[1, 3, S, S]`, where `S` is 320 or 640; BGR planes; pixel values 0–255; letterboxed with black padding | For strides 8/16/32, reads `cls_S` and `obj_S` with `(S/stride)^2` values, `bbox_S` with four values per location, and `kps_S` with ten values per location. Score is `sqrt(cls*object)`; boxes use center offsets and exponentiated width/height; landmarks are five ordered points; NMS IoU threshold is 0.4. | `8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4` |
| `edgeface_xs.onnx` | `float32 [1, 3, 112, 112]`, RGB NCHW; each channel value `(pixel - 127.5) / 127.5` | Kotlin validates 512 output values, then L2-normalizes. Batch inference expects `batch * 512` values and compares batch output to single inference at cosine ≥ 0.999 before trusting batching. | `9206e2eb13a2761d7b5b76e13016d4b9acd3fa3535a9a09939f3adacd139a5ff` |

These are source-declared tensor contracts, not independently parsed ONNX graph metadata: the local environment has no `onnx` or `onnxruntime` Python package. Phase 2 must validate the model's actual graph names, shapes, and types using ONNX Runtime on an Apple build host (or a model inspection tool) before relying on these contracts.

### Landmark-order issue to resolve before porting alignment

Kotlin's detector exports `rightEye`, `leftEye`, `noseTip`, `rightMouth`, `leftMouth`, where the first point is the eye on the image-left side. Its native aligner passes that sequence to canonical points beginning at x=38.2946. The TypeScript `FaceAligner` instead constructs source points as `leftEye`, `rightEye`, `noseTip`, `mouthLeft`, `mouthRight`, and maps them to those same canonical points. The labels/documentation therefore appear semantically reversed between implementations. Existing Android alignment is the compatibility reference; iOS must reproduce its actual coordinate ordering, mirror behavior, and matrix convention, not infer equivalence from Apple's landmark names. A paired image/output test is required to resolve this.

The shared `FaceAlignmentMode` and `ModelManifest` do not currently encode landmark ordering, coordinate orientation, or detector model/version. Also, the biometric config says model version `gamma_0.6`, the manifest/gallery default uses `EdgeFace-XS-v1`, and the native Kotlin recognizer name is `EdgeFace-XS`; the gallery compatibility version needs explicit treatment before changing enrollment or matching.

## Workflow trace and platform gaps

- **Enrollment:** `useFaceEnrollment` runs the shared guided controller and `DirectOnDeviceDetector`, then requests native `computeEmbedding`/`embedFaces` through `EdgeFaceEmbedder`. It also uses VisionCamera photo capture for profile upload; its native base64 crop fallback only exists on Android. Without the native module, production embedding correctly throws instead of synthesizing a template.
- **Classroom scanning:** `useCameraDetection` feeds a shared tracker, quality gate, temporal confirmation, session-scoped gallery matcher, accumulator, review flow, and local attendance/session controller. The default direct detector requires `NativeModules.DirectPerception` and a camera view tag; iOS currently cannot detect faces through this path. Attendance remains faculty-reviewed and finalization/sync are separate from recognition.
- **Gallery and offline data:** `GallerySyncService` fetches the server-authorized assignment gallery and stores templates in the shared `expo-sqlite` `cached_embeddings` table. The in-memory gallery is restricted to the selected assignment/session. Attendance and amendments use local SQLite records plus a sync queue. This database/sync architecture is already cross-platform; do not duplicate it in Swift or change authorization boundaries for iOS.
- **Secure session tokens:** `secureTokenStore.ts` dynamically loads `expo-secure-store`; its memory adapter is for tests/non-native environments, not a production persistence option. Validate keychain behavior and accessibility on iOS during platform-services work.
- **Startup:** `_layout.tsx` blocks Android if `NativeModules.DirectPerception` is absent, but does not require the module on iOS. iOS can therefore open the UI while the direct scan/enrollment path is nonfunctional. Replace platform checks with a shared capability/initialization result when an iOS engine exists.
- **Photo/report services:** `nativePerception.ts` delegates capture and report sharing only on Android. Its report fallback currently returns `mock://<fileName>` in non-Android runtimes; that must be removed from production paths and replaced with an iOS file/share implementation. Profile photo upload already accepts a VisionCamera file URI.
- **Other Android UI assumptions:** `notificationAlertService.ts` uses `ToastAndroid` only on Android and has other feedback paths. The notification screen also invokes `ToastAndroid` conditionally. These need review, but they do not block the perception contract work. `Alert`, app lifecycle, `expo-sqlite`, and `expo-secure-store` are cross-platform APIs already in use.

## VisionCamera and build baseline

The declared dependency is `react-native-vision-camera ^4.6.3`; the installed version is 4.7.3. Its installed types expose `frameProcessor`, `VisionCameraProxy.initFrameProcessorPlugin`, a native `Frame` backed by an Android hardware buffer or iOS `CVPixelBufferRef`, frame orientation, mirroring, and timestamps. The app has `react-native-worklets` 0.10.1 but does not have the separate `react-native-worklets-core` package that this VisionCamera version imports for frame processors. Frame-processor runtime setup is therefore a Phase 2 dependency/build gate; do not assume the runtime is registered merely because TypeScript declarations exist.

`app.json` already contains bundle identifier `com.klasio.app`, `NSCameraUsageDescription`, and the VisionCamera config plugin. It declares Expo SDK 57.0.26, React Native 0.86.3, iOS generated project support, and a custom plugin that is Android-only. The generated iOS deployment target in the ignored project is currently 16.4. The iOS dependency, Swift/Objective-C++ integration, resource bundling, deployment target, and EAS signing/build settings have not been validated on macOS/Xcode.

Android pins `com.microsoft.onnxruntime:onnxruntime-android:1.20.0`. The ONNX Runtime upstream documents an Objective-C CocoaPod usable from Swift and supports CPU/CoreML execution providers. The iOS pod/version and execution provider remain implementation choices to validate for SDK/Xcode/model compatibility; they are not yet selected. VisionCamera native frame processors are the intended way to pass the native frame to inference.

## Optional TrueDepth assistance

TrueDepth is an optional capture aid for individual front-camera enrollment and verification. The current YuNet + EdgeFace-XS RGB pipeline remains authoritative and unchanged. Depth/AR data is used only to guide capture and choose a suitable RGB observation; it is never appended to the current embedding or template. Rear-camera classroom scanning remains the existing RGB workflow and must work without TrueDepth.

### Runtime capability service

Add an iOS capability service that queries the current device at runtime and returns a structured result, rather than deriving support from an iPhone model name or a compile-time assumption. Report separately:

- Whether an `AVCaptureDevice` discovery query finds `builtInTrueDepthCamera`.
- Whether the selected device's active format offers `supportedDepthDataFormats` and a compatible depth format.
- Whether a configured capture session can add and run `AVCaptureDepthDataOutput` alongside the video output.
- Whether `ARFaceTrackingConfiguration.isSupported` is true.
- The selected capability path and an explicit RGB-only fallback reason when no depth path is usable.

The presence of the `AVCaptureDepthDataOutput` API itself is not evidence that the current camera/session can provide depth. Query device formats and validate output configuration. Treat permission denial, camera contention, interruptions, invalid depth samples, and session setup errors as normal reasons to continue or return to RGB-only behavior.

### Camera ownership and capture options

There must be one active owner for the physical camera in each workflow. Do not mount VisionCamera and start an independent `AVCaptureSession` or `ARSession` at the same time.

| Workflow/path | Camera owner | Data used |
| --- | --- | --- |
| Rear-camera classroom scanning | Existing VisionCamera session | RGB frame and unchanged YuNet/EdgeFace-XS path; independent of TrueDepth. |
| General/front RGB fallback | Existing VisionCamera session | RGB frame and unchanged YuNet/EdgeFace-XS path. |
| Individual enrollment with synchronized depth (candidate) | A dedicated native Swift capture view/session, only after the VisionCamera view has stopped and released the camera | `AVCaptureVideoDataOutput` + `AVCaptureDepthDataOutput`, paired through `AVCaptureDataOutputSynchronizer`; submit only the selected RGB sample to the existing embedding path. |
| Individual enrollment with AR face tracking (candidate alternative) | A dedicated ARKit view/session, only after VisionCamera has stopped | RGB camera frame plus `ARFaceAnchor` position/orientation/geometry for guidance. Do not start a second AVFoundation session beside ARKit. |

The AVFoundation option directly matches the request for RGB/depth timestamp synchronization and lets Klasio inspect `AVDepthData` coverage and validity. It requires the native enrollment camera surface to own lifecycle, interruption handling, teardown, and return-to-VisionCamera sequencing. Apple documents synchronized callbacks for video and depth outputs and warns that depth delivery can increase system load and lower video frame rate.

ARKit provides face pose/position and facial geometry through `ARFaceAnchor` and has an explicit `ARFaceTrackingConfiguration.isSupported` check. It is a plausible alternative for face guidance, but its output and lifecycle are different from a synchronized `AVDepthData` stream. A prototype must establish whether ARKit exposes the exact depth-map coverage and sampling signals needed by the proposed quality gates; do not assume it is equivalent to the AVFoundation depth output. Compare these as alternative single-session owners, not parallel camera sessions. No choice between them is made in Phase 1.

### Safe use of depth signals

Initially, depth/AR signals may drive only:

- Approximate face-to-camera distance and move-closer/move-away guidance.
- Face pose/orientation guidance.
- Depth validity, coverage, and confidence checks.
- Capture stability and selection of a suitable RGB frame for embedding.
- Experimental spoof-resistance inputs that do not change attendance decisions until separately evaluated.

Depth cannot reveal face features physically occluded by a mask, sunglasses, or other objects. Do not present a depth signal as proof of identity, liveness, or masked-face recognition. Do not upload or persist raw depth maps or face meshes. Process them transiently on-device and expose only the minimum capture-quality result needed by the shared enrollment controller. If ARKit face geometry is used, document face-data handling in the app privacy policy, as Apple's face-tracking guidance requires.

Every unsupported or failed depth path must fall back to the same RGB-only enrollment/verification flow, with the same YuNet model, EdgeFace-XS model, 112×112 RGB NCHW tensor, normalization, 512-D L2 embedding, and template format. Do not mix depth values into the embedding. Any future RGB-plus-depth model needs a distinct model ID/version, its own training/evaluation and migration, and implementations on both platforms.

### TrueDepth validation matrix

Runtime feature reporting and QA must cover a TrueDepth-capable iPhone and an iPhone without TrueDepth, plus:

- Distance, yaw/pitch/roll, and RGB/depth synchronization by sample timestamp.
- Depth-map valid-pixel coverage and failure behavior.
- Normal glasses, sunglasses, hats, masks, varied lighting, and partial occlusion.
- Permission denial, incoming call/backgrounding, camera interruption, unmount/remount, and app lifecycle transitions.
- CPU/GPU use, frame rate, battery, thermal state, and fallback behavior while depth is enabled.

Report capability and fallback per device. The current repository has no iOS implementation or device measurements, so no TrueDepth availability matrix, accuracy improvement, or liveness claim is asserted here. Apple also notes that depth streaming may reduce frame rate under thermal limits.

## Phase plan

### Phase 1 — Audit and contracts (this phase)

Use the existing domain contracts as the base. Specify and review the missing platform-neutral engine boundary, explicit camera-frame orientation/mirroring semantics, detector/recognizer metadata, and native error/capability behavior. Do not fork enrollment, matching, offline attendance, or gallery authorization logic. Add contract-level checks for model dimensions, normalization and 512-D output where they fit the existing test harness.

### Phase 2 — iOS native foundation

Create a local Expo native module/config integration from source-controlled inputs. Add iOS native model resources, camera permission/build properties, and ONNX Runtime iOS linkage. Confirm VisionCamera frame-processor setup in a development build. Define an iOS camera capability service that reports RGB and optional TrueDepth/ARKit availability and an explicit fallback reason. Keep Android Kotlin, Gradle dependency, and plugin output unchanged. Add explicit capabilities and failure reporting; no mock success path.

### Phase 3 — Face detection and alignment

Implement native iOS RGB processing on the VisionCamera frame buffer. Run the same YuNet model and port its BGR/NCHW letterbox, stride decode, confidence, NMS, landmark ordering, orientation, and mirror mapping. Port Kotlin's five-point similarity transform and fallback crop exactly. Add fixed-image tests for tensor contents, boxes, landmark ordering, orientation, and aligned image pixels against Android reference outputs. Separately prototype the optional individual-capture AVFoundation synchronized RGB/depth path and ARKit face-tracking alternative; do not change the production embedding input during that comparison.

### Phase 4 — ONNX embedding parity

Run the exact EdgeFace-XS ONNX model on iOS with RGB/NCHW/112×112 and the same normalization and L2 normalization. Validate 512 dimensions, non-finite/zero norm behavior, initialization failures, and single-vs-batch behavior. Compare identical aligned image fixtures and record numerical tolerances and measured device results. Keep the current biometric model version unless comparison evidence requires a versioned migration decision.

### Phase 5 — Enrollment and attendance integration

Route enrollment and scanning through platform adapters implementing the shared contracts. Keep the existing TypeScript quality, tracking, matching, session-scoped gallery, faculty review, offline attendance, and sync logic. Gate depth assistance behind runtime capability detection and use it only for individual front-camera enrollment/verification. Keep rear-camera classroom scanning independent. Avoid transferring raw frame bytes or persisting additional biometric data. Test permission/lifecycle failures, RGB fallback, depth-assisted guidance, enrollment, face verification, scoped gallery use, offline finalization, and synchronization.

### Phase 6 — Platform services and build validation

Implement iOS photo capture and file/share behavior, remove production mock report URIs, confirm keychain/database lifecycle and app startup, and review Android-only notification affordances. On supported and unsupported iPhones, validate the runtime capability report, RGB fallback, interruption recovery, RGB/depth timestamp synchronization, and performance/thermal costs. Run mobile tests, TypeScript/lint, Android regression build, iOS simulator/device build, and EAS build where signing is available. Document separate Android and iOS build commands and actual verification outcomes.

## Phase 1 review boundary

This audit does not claim iOS support or embedding parity. An iOS implementation cannot be compiled or device-validated in this Linux environment. No native implementation, dependency upgrade, model conversion, biometric schema change, or authorization change should begin until this audit/contract baseline is reviewed.

---

## Implementation Execution & Post-Implementation Audit Summary (Dec 2026)

All Linux-feasible implementation and audit-hardening work was executed while keeping Android `DirectPerceptionModule.kt`, backend APIs, database schemas, and IAC authorization boundaries intact:

1. **Manifest & Model Graph Resolution**:
   - Verified `yunet_2023mar.onnx` (`232,589` bytes, SHA-256 `8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4`, **IR version 6, opset 11**) declares a static `[1, 3, 640, 640]` input tensor via ONNX Runtime (`1.30.0` Python); `[1, 3, 320, 320]` fails with `INVALID_ARGUMENT: Expected: 640`.
   - Disabled the non-equivalent `320` top-left embedding path on iOS during post-implementation audit; `YuNetDetectorIOS` now always executes **centered** `[1, 3, 640, 640]` letterboxing matching Android's centered `(640 - fittedW)/2, (640 - fittedH)/2` padding.
   - Fixed stale `EDGEFACE_XS_MANIFEST.fileSizeBytes` from `7276467` to `7277264` (`src/lab/adapters/recognizers/EdgeFaceEmbedder.ts`) matching `edgeface_xs.onnx` (`9206e2eb13a2761d7b5b76e13016d4b9acd3fa3535a9a09939f3adacd139a5ff`, **IR version 8, opset 17**).
2. **Landmark-Order & Alignment Parity Resolution**:
   - Verified on `student_s1.jpg`, `student_karan.jpg`, `student_s3.jpg`, and `student_unknown.jpg` that YuNet `kps[0..4]` are ordered spatially (`[imageLeftEye, imageRightEye, noseTip, imageLeftMouth, imageRightMouth]`) and map to `CANONICAL_5PT` starting at `(38.2946, 51.6963)`.
   - Preserved Android `DirectPerceptionModule.kt` and `DirectOnDeviceDetector` anatomical key contract (`rightEye`/`leftEye`/`mouthRight`/`mouthLeft`) while explicitly supporting both `rightMouth`/`leftMouth` and `mouthRight`/`mouthLeft` with spatial left-to-right ordering in `FaceAlignerIOS.swift` (Python/OpenCV reference verification: pixel MAE `< 0.25`, cosine `>= 0.999945` across all 4 lab subjects) plus a 15%-padded box crop fallback.
3. **Source-Controlled Native iOS Module (`mobile/modules/klasio-perception/`), Frame-Store Safety & Build Pipeline**:
   - Added Expo autolinked Apple module (`KlasioPerceptionModule`), VisionCamera v4 `FrameProcessorPlugin` (`klasioPerceptionFrame`), ONNX Runtime `onnxruntime-objc` (`1.20.0`), hardened `KlasioFrameStore.swift` (enforcing `<= 3` handles, `24 MB` memory cap, `2500ms` embedding TTL, exact handle resolution with zero silent fallback to latest frame, and clearing on interruption/teardown), and real iOS file export/share (`KlasioPlatformServices.swift`, removing `mock://` report fallback).
   - Installed `react-native-worklets-core@^1.6.3` (`1.6.3`) and configured `plugins/withDirectPerception.js` + `.gitignore` so iOS enables `$VCEnableFrameProcessors=true` and idempotently bundles `.onnx` resources into `Copy Bundle Resources`, while Android pins `VisionCamera_enableFrameProcessors = false` (`:app:assembleDebug` verified cleanly).
4. **Optional TrueDepth Single-Owner Enrollment View**:
   - Added runtime hardware discovery (`TrueDepthCapabilityService.swift`), synchronized RGB/depth capture (`KlasioTrueDepthCameraView` via `AVCaptureDataOutputSynchronizer`, tracking `rgbDepthTimestampDeltaMs <= 50ms`), and TS capture-gating (`evaluateTrueDepthEnrollmentGate` inside `useFaceEnrollment.ts`) strictly for front-camera individual enrollment while preserving full RGB fallback. (`ARFaceTrackingConfiguration.isSupported` is queried only for capability reporting; no `ARSession`/`ARFaceAnchor` is run.)
5. **Verification Taxonomy Summary**:
   - **Source Implementation Complete & Linux-Verifiable Checks Passed**: `tsc --noEmit`, `git diff --check`, 18 `npm test` scripts (`258` TAP test items + `test:storage`), Android prebuild + `:app:assembleDebug`, repeated iOS prebuild idempotency, `babel-preset-expo` worklet compilation, and Python ORT parity fixtures.
   - **Not Yet Verified (Blocked without macOS / Apple Hardware)**: `pod install`, Xcode Swift/ObjC compilation (`Native Compilation`), `iOS Simulator`, `Physical Device`, and `TrueDepth Hardware` QA. See [`IOS_DEVELOPMENT.md`](./IOS_DEVELOPMENT.md) and [`IOS_POST_IMPLEMENTATION_REVIEW.md`](./IOS_POST_IMPLEMENTATION_REVIEW.md).
