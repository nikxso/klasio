# Klasio iOS GitHub Actions IPA Builder (`Sideloadly` Guide)

This guide explains how to build an unsigned, standalone iOS device `.ipa` for **Klasio** (`com.klasio.app`) using GitHub Actions and install it onto a personal iPhone with **Sideloadly**.

> **Important Scope Note**: Passing GitHub Actions build and bundle verification proves the `.ipa` was compiled for `iphoneos` (`arm64`) with valid metadata, embedded JavaScript, frameworks, and SHA-256 verified ONNX models. It does **not** verify runtime behavior on a physical iPhone—hardware camera, TrueDepth, and Face ID/recognition flows must still be verified on-device after sideloading.

---

## 1. Workflow Overview & Build Environment

- **Workflow file**: `.github/workflows/build-ios-ipa.yml`
- **Workflow name in GitHub Actions**: `Build iOS Unsigned IPA (Sideloadly)`
- **Trigger**: **Manual only** (`workflow_dispatch`). Pushing commits or opening PRs will **never** start an iOS build or consume macOS runner minutes.
- **Runner & Toolchain**:
  - Pinned runner: `macos-26` (Apple Silicon macOS Tahoe)
  - Xcode: Xcode 26.x (explicitly selects highest installed `26.x`, e.g. `26.6`, providing Swift >= 6.2 required by `ExpoModulesJSI`)
  - Node.js: `22` (`npm ci` from `mobile/package-lock.json`)
  - Native generation: `npx expo prebuild --platform ios --no-install` (non-destructive; no `--clean`)
  - CocoaPods: `pod install --repo-update` (`KlasioPerception`, `VisionCamera` with `$VCEnableFrameProcessors=true`, `onnxruntime-objc` `1.20.0`, `EXUpdates`, `react-native-worklets-core`)
- **Build Target**:
  - SDK: `iphoneos` (`generic/platform=iOS`, not Simulator)
  - Architecture: `arm64`
  - Deployment Target: `iOS 16.4`
  - Bundle Identifier: `com.klasio.app`
  - Default Configuration: `Release` (standalone Hermes bytecode `main.jsbundle` embedded; no Metro server or `expo-dev-client` required)
- **Bundled Neural Models**:
  - `yunet_2023mar.onnx` (`232589` bytes, SHA-256 `8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4`)
  - `edgeface_xs.onnx` (`7277264` bytes, SHA-256 `9206e2eb13a2761d7b5b76e13016d4b9acd3fa3535a9a09939f3adacd139a5ff`)

---

## 2. How to Trigger the Workflow

### Option A: GitHub Web UI

1. Open your repository on GitHub and click the **Actions** tab.
2. In the left sidebar, select **Build iOS Unsigned IPA (Sideloadly)**.
3. Click **Run workflow**.
4. Configure the inputs:
   - **Use workflow from**: Choose the branch containing the workflow file (e.g., `master` or `main`).
   - **branch**: Optional branch, tag, or commit SHA to check out and build (leave blank to build the branch selected above).
   - **configuration**: Keep `Release` for a standalone Metro-free IPA.
   - **apiUrl**: Backend HTTPS base URL compiled into `EXPO_PUBLIC_API_URL` (defaults to `https://payment-adaptor-pottery-answered.trycloudflare.com`; must not be `localhost` or `127.0.0.1` in `Release`).
5. Click **Run workflow**.

### Option B: GitHub CLI (`gh`)

```bash
gh workflow run build-ios-ipa.yml \
  --ref master \
  -f configuration=Release \
  -f apiUrl=https://payment-adaptor-pottery-answered.trycloudflare.com
```

To build a specific feature branch while using the workflow definition on `master`:

```bash
gh workflow run build-ios-ipa.yml \
  --ref master \
  -f branch=feature/my-ios-fix \
  -f configuration=Release
```

---

## 3. How to Download the IPA Artifact

1. Wait for **Build iOS Unsigned IPA (Sideloadly)** to finish (green check).
2. Open the completed workflow run and scroll down to the **Artifacts** section.
3. Download **`Klasio-iOS-unsigned-ipa`** (retained for **30 days**).
4. Extract the downloaded ZIP archive from GitHub Actions. Inside you will find:
   - `Klasio-iOS-unsigned.ipa` — the unsigned IPA containing `Payload/Klasio.app`
   - `Klasio-iOS-unsigned.ipa.sha256` — SHA-256 checksum for integrity verification
   - `build-metadata.json` — commit SHA, UTC timestamp, Xcode version, iOS SDK version, deployment target (`16.4`), architecture (`arm64`), IPA byte size, and model checksums

Optional integrity check before sideloading:

```bash
shasum -a 256 -c Klasio-iOS-unsigned.ipa.sha256   # macOS
sha256sum -c Klasio-iOS-unsigned.ipa.sha256      # Linux / Git Bash
```

If the workflow fails during compilation, check the **`Klasio-iOS-build-log-failed`** artifact (retained for 7 days) for the full `xcodebuild archive` log.

---

## 4. What Signing Sideloadly Performs

GitHub Actions compiles with `CODE_SIGNING_ALLOWED=NO`, `CODE_SIGNING_REQUIRED=NO`, and empty signing identity/team so that **no Apple Developer certificates, provisioning profiles, or Apple ID credentials are needed in GitHub Secrets**.

When you load `Klasio-iOS-unsigned.ipa` into **Sideloadly** on your own Windows or macOS computer:
1. Sideloadly unpacks `Payload/Klasio.app` and removes any placeholder signature state.
2. It authenticates directly with Apple using the Apple ID you enter locally in Sideloadly.
3. It generates or reuses a development signing certificate and a personal provisioning profile tied to your iPhone's UDID.
4. For a **free Apple ID**, Sideloadly typically appends a unique suffix to the bundle ID (`com.klasio.app.<your-id>`) if `com.klasio.app` is already registered to another team, and signs the app binary, embedded frameworks (`hermes.framework`, etc.), and resources.
5. It installs the signed app onto your connected iPhone.

**Never** store your Apple ID password or app-specific credentials in GitHub Secrets or repository files.

---

## 5. How to Install the IPA with Sideloadly

1. **Prerequisites**:
   - Install [Sideloadly](https://sideloadly.io/) on Windows or macOS (on Windows, ensure iTunes/Apple Devices and iCloud non-Microsoft-Store drivers are installed as required by Sideloadly).
   - Connect your iPhone via USB and tap **Trust This Computer** on the iPhone.
2. **Load and Sign**:
   - Open Sideloadly.
   - Confirm your iPhone appears in the **iDevice** dropdown.
   - Drag and drop `Klasio-iOS-unsigned.ipa` into the **IPA** box.
   - Enter your **Apple ID** email.
   - Leave **Signing mode** on `Apple ID Sideload` (Normal install).
   - Click **Start** and enter your Apple ID password / 2FA code when prompted.
3. **Trust Developer & Enable Developer Mode on iPhone (iOS 16.4+)**:
   - On first install with a free Apple ID: go to **Settings → General → VPN & Device Management**, tap your Apple ID under **Developer App**, and tap **Trust**.
   - On iOS 16+: if prompted that Developer Mode is required, go to **Settings → Privacy & Security → Developer Mode**, enable it, and restart the iPhone.
4. **Launch Klasio**:
   - Open **Klasio** from the Home Screen and grant **Camera** permission when prompted.

---

## 6. Free Apple ID Expiration & Sideloading Limitations

If you sign with a **free personal Apple ID** (no $99/year Apple Developer Program membership):
- **7-day expiration**: The provisioning profile expires **7 days** after signing. After 7 days, Klasio will no longer launch until you re-sign it with Sideloadly (you do not need to delete the app—re-installing over it preserves local SQLite data).
- **3-app limit**: Free Apple IDs can have at most **3 active sideloaded apps** installed on a device simultaneously.
- **10 App IDs per 7 days**: Apple limits free accounts to registering 10 App IDs per rolling 7-day window.
- **No restricted entitlements**: Klasio's `Klasio.entitlements` is empty (`<dict/>`), so it does not require paid-only capabilities such as Push Notifications or Associated Domains.

A paid Apple Developer account removes the 3-app cap and extends certificate/profile validity to 1 year.

---

## 7. How to Rebuild After a New Commit

Because all GitHub Actions workflows in this repository are manually triggered:
1. Commit and push your changes to your branch.
2. Open **Actions → Build iOS Unsigned IPA (Sideloadly) → Run workflow** (or run `gh workflow run build-ios-ipa.yml`).
3. Download the updated `Klasio-iOS-unsigned-ipa` artifact and re-install over the existing app in Sideloadly.

---

## 8. Troubleshooting

| Symptom | Likely Cause | Fix |
|---|---|---|
| CI fails at `Validate Release API URL` | `apiUrl` was set to `localhost` or `127.0.0.1` in `Release` | `mobile/src/config/api.ts` rejects loopback URLs in non-dev builds. Pass your reachable `https://...` backend URL in the `apiUrl` input. |
| CI fails at `Install CocoaPods Dependencies` | Transient CocoaPods CDN or `onnxruntime-objc` spec fetch issue | Re-run the workflow manually. Check `pod install --repo-update` logs for network or Podspec version conflicts. |
| CI fails at `Archive Unsigned iOS Device App` | Swift/ObjC compile error or Xcode signing override | Download `Klasio-iOS-build-log-failed` artifact and inspect the error lines near the end of `xcodebuild-archive.log`. |
| Sideloadly fails with `ApplicationVerificationFailed` or `Bundle ID already exists` | `com.klasio.app` is claimed by another Apple team | Enable Sideloadly's automatic bundle ID mangling (default in Apple ID Sideload mode) or change the bundle ID in Sideloadly **Advanced Options** (`Use custom Bundle ID`). |
| App crashes immediately on launch after sideloading | Missing Developer Trust, expired 7-day profile, or missing `main.jsbundle` | Re-check **VPN & Device Management** trust, verify `build-metadata.json` shows `buildConfiguration: "Release"`, or re-sign if 7 days elapsed. |
| App launches to error screen about `KlasioPerception` or missing `.onnx` models | Corrupted IPA or non-standard repackaging | Verify `Klasio-iOS-unsigned.ipa.sha256` matches the downloaded file and check `verify-ios-ipa.sh` logs in the CI run. |
