# GitHub Actions Workflow & Manual Control Report

All GitHub Actions workflows in this repository are configured for **100% manual execution** (`workflow_dispatch` only).

- **No automatic triggers exist**: `push`, `pull_request`, `schedule`, `release`, and `workflow_run` triggers have been removed from every workflow.
- **Zero unrequested runner consumption**: Pushing commits, opening pull requests, or creating tags will **not** trigger CI tests, Azure deployments, Android APK/AAB builds, or iOS IPA builds until you explicitly click **Run workflow** in GitHub Actions (or run `gh workflow run`).

---

## Workflow Inventory

| Workflow Name (Actions Tab) | File | Runner | Purpose |
|---|---|---|---|
| **Klasio CI & Verification Tests** | `.github/workflows/ci.yml` | `ubuntu-latest` | Backend pytest/alembic/OpenAPI checks, Mobile TypeScript + Node test suites, Docker Compose validation |
| **Deploy Backend to Azure Linux VM** | `.github/workflows/deploy-azure.yml` | `ubuntu-latest` | Builds & pushes backend Docker image to GHCR and deploys via SSH to Azure VM |
| **Build Android APK / AAB** | `.github/workflows/build-apk.yml` | `ubuntu-latest` | Runs Expo Android prebuild and Gradle to produce APK or AAB artifacts |
| **Build iOS Unsigned IPA (Sideloadly)** | `.github/workflows/build-ios-ipa.yml` | `macos-15` | Runs Expo iOS prebuild, CocoaPods, and unsigned `iphoneos` `arm64` Xcode archive for Sideloadly |

---

## How to Run Each Workflow

### 1. Klasio CI & Verification Tests (`ci.yml`)

- **Trigger**: Manual (`workflow_dispatch`)
- **Inputs**:
  - `branch`: Optional branch, tag, or commit SHA to test (defaults to the branch selected in the GitHub UI).
  - `suite`: `all` (default), `backend`, `mobile`, or `staging-lint`.
- **Web UI**: **Actions → Klasio CI & Verification Tests → Run workflow**
- **CLI**:
  ```bash
  gh workflow run ci.yml --ref master -f suite=all
  ```

### 2. Deploy Backend to Azure Linux VM (`deploy-azure.yml`)

- **Trigger**: Manual (`workflow_dispatch`)
- **Inputs**:
  - `branch`: Optional branch to build & deploy (defaults to the branch selected in the GitHub UI).
  - `environment`: `production` (default) or `staging`.
- **Preserved Configuration & Secrets**:
  - Uses existing `GITHUB_TOKEN` for `ghcr.io/nikxso/klasio-backend` (`latest` and `<commit-sha>`).
  - Uses existing `vars.AZURE_VM_HOST` / `secrets.AZURE_VM_HOST`, `vars.AZURE_VM_USERNAME` / `secrets.AZURE_VM_USERNAME`, `secrets.AZURE_SSH_PRIVATE_KEY`, `vars.AZURE_SSH_PORT`, and `vars.AZURE_PROJECT_PATH`.
  - Runs `docker compose -p klasio -f docker-compose.production.yml --env-file .env` and verifies `/health/ready` and `/health/live` endpoints.
- **Web UI**: **Actions → Deploy Backend to Azure Linux VM → Run workflow**
- **CLI**:
  ```bash
  gh workflow run deploy-azure.yml --ref master -f environment=production
  ```

### 3. Build Android APK / AAB (`build-apk.yml`)

- **Trigger**: Manual (`workflow_dispatch`)
- **Inputs**:
  - `branch`: Optional branch, tag, or commit SHA to build (defaults to the selected workflow branch).
  - `buildType`: `release` (default) or `debug`.
  - `targetFormat`: `apk` (default) or `aab`.
  - `apiUrl`: Backend API URL embedded as `EXPO_PUBLIC_API_URL` (defaults to `https://payment-adaptor-pottery-answered.trycloudflare.com`, or repository `vars.EXPO_PUBLIC_API_URL` / `secrets.EXPO_PUBLIC_API_URL`).
- **Downloadable Artifacts** (30-day retention):
  - Default (`release` + `apk`): `klasio-universal-release-apk` containing `klasio-release.apk`
  - Other combinations: `klasio-universal-<buildType>-<targetFormat>` containing `klasio-<buildType>.<targetFormat>`
- **Web UI**: **Actions → Build Android APK / AAB → Run workflow**
- **CLI**:
  ```bash
  gh workflow run build-apk.yml --ref master -f buildType=release -f targetFormat=apk
  ```

### 4. Build iOS Unsigned IPA (Sideloadly) (`build-ios-ipa.yml`)

- **Trigger**: Manual (`workflow_dispatch`)
- **Inputs**:
  - `branch`: Optional branch, tag, or commit SHA to build (defaults to the selected workflow branch).
  - `configuration`: `Release` (default, standalone with embedded `main.jsbundle`) or `Debug`.
  - `apiUrl`: Non-loopback HTTPS backend URL embedded as `EXPO_PUBLIC_API_URL` (defaults to `https://payment-adaptor-pottery-answered.trycloudflare.com`).
- **Downloadable Artifact** (30-day retention):
  - `Klasio-iOS-unsigned-ipa` containing:
    - `Klasio-iOS-unsigned.ipa`
    - `Klasio-iOS-unsigned.ipa.sha256`
    - `build-metadata.json`
- **Web UI**: **Actions → Build iOS Unsigned IPA (Sideloadly) → Run workflow**
- **CLI**:
  ```bash
  gh workflow run build-ios-ipa.yml --ref master -f configuration=Release
  ```
- **Detailed Sideloading Instructions**: See [`mobile/IOS_GITHUB_ACTIONS.md`](../mobile/IOS_GITHUB_ACTIONS.md).
