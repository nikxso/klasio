# Klasio iOS Development & Build Guide

This document describes the iOS native architecture, build pipeline, Android isolation guarantees, and the remaining steps that must be run on a **macOS / Xcode** host or **EAS Build**.

---

## 1. Architecture Overview

Klasio shares 100% of domain contracts, quality gates, temporal tracking, gallery matching (`CosineGalleryMatcher`), guided enrollment (`GuidedFaceEnrollmentController`), SQLite repositories (`expo-sqlite`), Keychain token storage (`expo-secure-store`), and synchronization workers in TypeScript.

| Layer | Android | iOS |
|---|---|---|
| Perception Contracts & Bridge | `src/perception/contracts.ts`, `src/services/nativePerceptionBridge.ts` | Shared |
| Camera Detection Loop | `DirectOnDeviceDetector` -> `NativeModules.DirectPerception` (`viewTag`) | `useIosPerceptionFrameProcessor` -> VisionCamera `klasioPerceptionFrame` -> `KlasioFrameStore` |
| Face Detection Model | `yunet_2023mar.onnx` (CPU/ORT 1.20.0) | `yunet_2023mar.onnx` via `onnxruntime-objc` `1.20.0` (`[1, 3, 640, 640]`) |
| 5-Pt Face Alignment & Crop | Kotlin `createAlignedFaceBitmap` (5-pt + 15% box fallback) | Swift `FaceAlignerIOS` top-left bilinear 5-pt + 15% box fallback |
| Embedding Model | `edgeface_xs.onnx` (`512`-D L2 unit norm) | `edgeface_xs.onnx` via `onnxruntime-objc` `1.20.0` (`512`-D L2 unit norm) |
| Front Enrollment Depth Aid | Not applicable (RGB only) | Optional `KlasioTrueDepthCameraView` (`AVCaptureDataOutputSynchronizer`) with RGB fallback |
| File Export & Share | `DirectPerception.saveReportFile` (`MediaStore` / `FileProvider`) | `KlasioPerception.saveReportFile` (`Documents/KlasioExports` + `UIActivityViewController`) |
| Startup Guard | `resolvePerceptionReadiness()` checks `NativeModules.DirectPerception` | `resolvePerceptionReadiness()` checks `KlasioPerception` + SHA-256 verified `.onnx` bundle models |

### Source-Controlled iOS Files
All durable native changes live outside ignored `mobile/ios/`:
- `mobile/modules/klasio-perception/package.json`
- `mobile/modules/klasio-perception/expo-module.config.json` (`"platforms": ["apple"]`)
- `mobile/modules/klasio-perception/ios/*.swift` & `KlasioFrameProcessorRegistration.m` & `KlasioPerception.podspec`
- `mobile/plugins/withDirectPerception.js` (Android preserved; iOS copies `.onnx` models, updates `Podfile` `$VCEnableFrameProcessors=true`, updates `Info.plist`, and adds `.onnx` files to Xcode `Copy Bundle Resources`)
- `mobile/.gitignore` (negations `!/modules/klasio-perception/ios/` and `!modules/klasio-perception/ios/**`)

---

## 2. Keeping Android Untouched

Installing `react-native-worklets-core@^1.6.3` for iOS VisionCamera Frame Processors would normally cause `VisionCamera/android/build.gradle` to detect `react-native-worklets-core` and turn Frame Processors ON for Android.

`mobile/plugins/withDirectPerception.js` prevents this explicitly:
- Adds `VisionCamera_enableFrameProcessors = false` to `android/gradle.properties` and `ext { VisionCamera_enableFrameProcessors = false }` to `android/build.gradle`.
- `mobile/native/android/**` and Kotlin `DirectPerceptionModule.kt` remain unmodified.
- `useIosPerceptionFrameProcessor` only loads `VisionCameraProxy.initFrameProcessorPlugin` and `Worklets.createRunOnJS` when `Platform.OS === 'ios'`.

---

## 3. Running Commands on Linux vs macOS

### Available on Linux (verified)
```bash
cd mobile

# TypeScript strict check
npx tsc --noEmit

# Full JavaScript/TypeScript & iOS contract/parity/TrueDepth/Babel test suite
npm test

# iOS-focused suite only
npm run test:ios

# Regenerate ignored native iOS project (no CocoaPods install on Linux)
npx expo prebuild --platform ios --no-install
```

### Required on macOS + Xcode (Not Yet Verified)
```bash
cd mobile

# 1. Generate/update iOS Xcode project + bundle canonical ONNX models (preserves user edits)
npx expo prebuild --platform ios

# 2. Install CocoaPods (ExpoModulesCore, VisionCamera/FrameProcessors, react-native-worklets-core, onnxruntime-objc 1.20.0)
cd ios && pod install --repo-update && cd ..

# 3. Build & run custom Development Build on Simulator or connected iPhone
npx expo run:ios
# Or open workspace in Xcode directly:
open ios/Klasio.xcworkspace
```
> Note: Avoid `npx expo prebuild --clean` unless you have confirmed there are no uncommited/user-owned customizations inside `mobile/ios/` or `mobile/android/`.

### Optional EAS Cloud Build (Requires Apple Developer Account & EAS credentials)
```bash
cd mobile
npx eas-cli build --platform ios --profile development
```

---

## 4. Device Verification Checklist (macOS + Physical iPhone QA)

Before signing off on physical hardware, verify the following runtime matrix on both a **TrueDepth-capable iPhone** (e.g., iPhone 12+) and a **non-TrueDepth iPhone or iOS Simulator**:

1. **Startup & Model Verification (`_layout.tsx`)**:
   - Confirm Expo Go / broken binary displays the iOS `KlasioPerception` missing guard screen.
   - Confirm dev/release build boots cleanly and `getCapabilities()` reports `detector.verified === true`, `recognizer.verified === true`, and SHA-256 matching `CANONICAL_MODEL_ARTIFACTS`.
2. **Classroom Multi-Face Scanning (`(faculty)/session/scan.tsx`)**:
   - Rear camera scans multi-face scene cleanly via `klasioPerceptionFrame` without TrueDepth.
   - Verify overlay boxes/landmarks track upright in portrait orientation without mirrored/rotated boxes.
   - Verify batch & fallback `EdgeFaceRecognizerIOS` produces high cosine matching against enrolled Android templates.
3. **Guided Enrollment & TrueDepth (`(student)/enrollment.tsx` & `(faculty)/enrollment.tsx`)**:
   - On TrueDepth iPhone (front camera): `TrueDepthEnrollmentView` mounts alone (VisionCamera unmounted), surfaces live `faceDistanceCm` guidance (`READY`, `TOO_CLOSE`, `TOO_FAR`, `TURN_CENTER`), completes 4 poses + profile photo via `captureLatestFramePhoto()`, and tears down session on unmount / backgrounding.
   - Switch camera to rear lens (`(faculty)/enrollment.tsx`): cleanly tears down TrueDepth session and remounts VisionCamera RGB without `AVCaptureSession` contention.
   - On Simulator / non-TrueDepth iPhone: `probeTrueDepthCapabilitiesSync()` reports `supported: false` + `rgbFallbackReason`, and VisionCamera RGB enrollment completes end-to-end.
4. **Reports & Platform Services**:
   - CSV export (`reports.tsx` & calibration CSV in `scan.tsx`) saves into `Documents/KlasioExports/<file>.csv` and opens `UIActivityViewController` on iPhone & iPad (popover anchored) without crashes or `mock://` URIs.
   - Notification deletion/clearing triggers in-app HUD banner feedback on iOS.
   - Offline finalization + SQLite `cached_embeddings` + `expo-secure-store` Keychain persistence survive app restart.
