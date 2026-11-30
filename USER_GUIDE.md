# Klasio — Complete Beginner's User Guide (From Zero to Azure & OTA Updates)

Welcome to **Klasio**!  
This guide explains the **entire project** from scratch in simple, everyday language—from turning on the database and backend on your own computer, to building the Android app, to understanding the automated cloud pipelines, and finally pushing **Over-The-Air (OTA)** updates to your **Azure Cloud** server.

---

## 1. The Big Picture (How Everything Fits Together)

Think of Klasio like a restaurant:

1. **PostgreSQL Database (`db`) — The Filing Cabinet**  
   Stores all users, departments, classes, student enrollments, and attendance records. Nothing works if the filing cabinet is locked/off.
2. **FastAPI Backend (`backend/`) — The Kitchen & Brain**  
   Talks to the database, checks logins/permissions, records attendance, and **also acts as your self-hosted OTA Update Server** (`/api/v1/updates/*`).
3. **Nginx (`nginx/`) — The Security Guard (Cloud / Staging Only)**  
   Sits in front of the Backend on Azure. It handles HTTPS encryption, blocks login brute-force attacks (rate limiting), and passes safe requests to FastAPI. *(You don't need Nginx when developing locally on your laptop.)*
4. **Klasio Mobile App (`mobile/`) — The Phone App**  
   Built with Expo + React Native + native Android Kotlin. It runs **face detection & recognition 100% on the phone** (using YuNet + EdgeFace-XS ONNX models), saves data offline in SQLite, and syncs with the Backend.
5. **Azure Cloud VM + Cloudflare Tunnel**  
   Your Backend runs 24/7 on an Azure Linux VM (`20.244.48.12` by default) inside Docker, and is reachable from phones over the internet via your tunnel/public URL (currently configured as `https://payment-adaptor-pottery-answered.trycloudflare.com`).

---

## 2. Running the Backend Locally (On Your Computer)

Do these steps in order whenever you want to run the backend on your own machine.

### Step 1: Start the Database (PostgreSQL)
Open a terminal in the project root (`/home/dope/Documents/atten`) and run:

```bash
docker compose up -d db
```

Check that it is healthy:
```bash
docker ps
# Look for "atten_postgres" with status "Up ... (healthy)" on port 5432
```

### Step 2: Set Up Database Tables & Sample Data (First Time Only)
If this is a fresh database, create the tables and add starter users/classes:

```bash
cd backend

# 1. Create/update all database tables
.venv/bin/alembic upgrade head

# 2. Seed institutional roles & permissions
.venv/bin/python scripts/seed_access_control.py

# 3. Seed sample departments, terms, classes, and test users
.venv/bin/python scripts/seed_catalog.py
```

*(Optional)* If you want richer demo data (more departments, attendance history, notifications, and requests), you can also run:
```bash
.venv/bin/python scripts/seed_rich_combinations.py
```

> **Default Test Accounts** (created by `seed_catalog.py`, password for all is `password`):
> - **Admin**: `admin@attendly.edu`
> - **Faculty**: `prof_alan@attendly.edu`, `prof_ada@attendly.edu`, `prof_grace@attendly.edu`
> - **Student**: `student_s1@attendly.edu`, `student_s2@attendly.edu`, `student_s3@attendly.edu`

### Step 3: Start the FastAPI Backend Server
From the `backend/` folder:

```bash
.venv/bin/uvicorn src.main:app --host 0.0.0.0 --port 8000
```

Verify it's working by opening `http://localhost:8000/docs` in your browser, or running:
```bash
curl http://localhost:8000/health/ready
# Expected: {"status":"ready","database":"connected"}
```

### (Optional) Running the Full Staging Stack Locally (with Nginx)
If you want to test the exact same Docker + Nginx setup that Azure uses:

1. Copy `.env.staging.example` to `.env.staging` and fill in a strong `POSTGRES_PASSWORD` and a 32+ character `SECRET_KEY` (generate one with `openssl rand -hex 32` — **never** include the word `insecure`).
2. Generate self-signed SSL certificates if needed:
   ```bash
   ./nginx/ssl/generate_self_signed.sh
   ```
3. Start everything:
   ```bash
   docker compose -f docker-compose.staging.yml --env-file .env.staging up -d
   ```
   This starts `db`, runs `migration` (`alembic upgrade head`) once, starts `api` (port `8000`), and starts `proxy` (Nginx on HTTP `8001` / HTTPS `8443`).
4. Handy database backup & restore scripts in `scripts/`:
   ```bash
   ./scripts/backup_db.sh
   ./scripts/restore_db.sh ./backups/<backup_file>.dump --confirm
   ```

---

## 3. Building & Running the Mobile App

You have **three** ways to run or build the Android app depending on what you need.

### Option A: Live Development Mode (Fastest for Coding)
Use this when you are editing screens/code and want instant refresh on your Android phone over USB.

1. Connect your Android phone via USB with **USB Debugging** enabled.
2. Tell the phone to forward ports `8000` (Backend) and `8081` (Metro Bundler) to your computer:
   ```bash
   adb reverse tcp:8000 tcp:8000
   adb reverse tcp:8081 tcp:8081
   ```
3. Check `mobile/.env`:
   - To talk to your **Azure/Cloud backend**, keep:
     ```env
     EXPO_PUBLIC_API_URL=https://payment-adaptor-pottery-answered.trycloudflare.com
     ```
   - To talk to your **local laptop backend**, change it to `http://127.0.0.1:8000` (and make sure `adb reverse tcp:8000 tcp:8000` is active).
4. Start Metro in `mobile/`:
   ```bash
   cd mobile
   npx expo start
   ```
   > **Important on Linux**: Do **NOT** pass `--localhost` to `npx expo start`. On Linux, `--localhost` binds only to IPv6 `[::1]:8081`, whereas `adb reverse` uses IPv4 `127.0.0.1:8081` and will fail to connect. Plain `npx expo start` works for both.

### Option B: Build an Android APK on Your Own Computer
Use this when you want a standalone `.apk` file to install on phones without needing a USB cable or Metro running.

1. Install dependencies (first time or after `package.json` changes):
   ```bash
   cd mobile
   npm ci
   ```
2. *(Only if you changed `app.json`, icons, or native Kotlin plugins)* Regenerate the `android/` native project:
   ```bash
   npx expo prebuild --platform android --clean
   ```
3. Build the APK with Gradle:
   ```bash
   cd android

   # For a Debug APK:
   ./gradlew assembleDebug
   # Output: mobile/android/app/build/outputs/apk/debug/app-debug.apk

   # OR for a Release APK (includes OTA updates support):
   ./gradlew assembleRelease
   # Output: mobile/android/app/build/outputs/apk/release/app-release.apk
   ```
4. Install it onto a connected phone:
   ```bash
   adb install -r app/build/outputs/apk/release/app-release.apk
   ```

### Option C: Build the Release APK in the Cloud (GitHub Actions)
You don't even need Android Studio on your laptop! GitHub can build `klasio-release.apk` for you.

1. Go to your GitHub repository -> **Actions** tab -> **Build Android Release APK** (`.github/workflows/build-apk.yml`).
2. It runs automatically whenever you push changes inside `mobile/` to `main`, `master`, or `staging`, **or** you can click **Run workflow** manually and type a custom `apiUrl` if needed.
3. When it finishes (~10-15 mins), scroll down to **Artifacts** and download **`klasio-universal-release-apk`** (contains `klasio-release.apk`).

---

## 4. Understanding the Project Pipelines (`.github/workflows/`)

There are **3 automated pipelines** in `.github/workflows/`:

| Workflow File | Name | When It Runs | What It Does |
| :--- | :--- | :--- | :--- |
| `ci.yml` | **Attendly CI Pipeline** | Every push or PR to `main`, `master`, `staging` | 1. Runs backend `alembic upgrade head`, `pytest` (must pass with **>= 80% coverage**), and checks OpenAPI contract sync.<br>2. Runs `npx tsc --noEmit` and mobile unit tests (`test:storage`, `test:gallery`, `test:sync`, `test:session`, `test:enrollment`).<br>3. Validates `docker-compose.staging.yml` syntax. |
| `deploy-azure.yml` | **Deploy Backend to Azure Linux VM** | Push to `main`/`master`/`staging` touching `backend/**`, `docker-compose.staging.yml`, or `deploy-azure.yml` (or manual trigger) | 1. Builds the `backend/` Docker image and pushes it to `ghcr.io/nikxso/klasio-backend:latest`.<br>2. SSHs into your Azure VM, pulls the latest code & Docker image, and runs `docker compose -p klasio -f docker-compose.staging.yml up -d --remove-orphans`.<br>3. Checks `http://127.0.0.1:8000/docs` to confirm the server is healthy. |
| `build-apk.yml` | **Build Android Release APK** | Push touching `mobile/**`, GitHub Release published, or manual trigger | Compiles `klasio-release.apk` using Java 17 + Gradle and uploads it as a downloadable artifact. |

### Azure Pipeline Secrets & Variables (In GitHub Repo Settings)
For `deploy-azure.yml` to deploy to your Azure VM automatically, make sure these are set in GitHub (**Settings -> Secrets and variables -> Actions**):
- **Variable `AZURE_VM_HOST`**: Your Azure VM IP/domain (falls back to `20.244.48.12` if unset, **but the `deploy-vm` job requires `vars.AZURE_VM_HOST != ''` to run!**).
- **Variable `AZURE_VM_USERNAME`**: SSH username (defaults to `deploy`).
- **Variable `AZURE_SSH_PORT`**: SSH port (defaults to `22`).
- **Variable `AZURE_PROJECT_PATH`**: Folder on the Azure VM (defaults to `/home/deploy/klasio`).
- **Secret `AZURE_SSH_PRIVATE_KEY`**: Your private SSH key that can log into the Azure VM.

---

## 5. How to Push an OTA (Over-The-Air) Update to Azure Cloud

### What is an OTA Update? (Baby Explanation)
Normally, when you change the app, you have to build a brand-new `.apk` file and tell everyone to reinstall it.  
With **OTA Updates**, Klasio downloads only the new JavaScript screens, bug fixes, text, and images directly from your **Azure Backend** the next time the user opens the app!

> **Rule of Thumb — What can & cannot be sent via OTA:**
> - **CAN send via OTA**: UI changes, new screens, bug fixes, API logic, icons/images/fonts.
> - **CANNOT send via OTA** (must build a new APK): New native Android libraries (`package.json` native modules), Kotlin code changes, new permissions in `app.json`, or changing `version` / `runtimeVersion` (`1.0.0`).

### How Klasio's OTA System Works
1. In `mobile/app.json`, the app is configured to check:
   `https://payment-adaptor-pottery-answered.trycloudflare.com/api/v1/updates/manifest`
2. Your FastAPI backend (`backend/src/api/v1/updates.py`) serves the update files from `backend/src/static/updates/`.

### Step-by-Step: Publishing an OTA Update

#### Step 1: Export the New Mobile Bundle
From the `mobile/` folder, compile the Android JavaScript bundle and assets:

```bash
cd /home/dope/Documents/atten/mobile
npx expo export --platform android
```

This creates a `mobile/dist/` folder containing:
- `_expo/static/js/android/entry-<hash>.hbc` (the compiled app code)
- `assets/` (images, icons, fonts)
- `metadata.json` (the table of contents)

#### Step 2: Send the Bundle to Your Azure Backend
You have **two ways** to publish it to Azure:

##### Method A: Via Git + Azure Pipeline (Recommended & Permanent)
Because `deploy-azure.yml` watches `backend/**`, baking the exported bundle into `backend/src/static/updates/` and pushing to GitHub will automatically update your Azure container permanently:

```bash
# 1. Clear old bundle files in backend/src/static/updates/
rm -rf /home/dope/Documents/atten/backend/src/static/updates/*

# 2. Copy the new export from mobile/dist/ into backend/src/static/updates/
cp -r /home/dope/Documents/atten/mobile/dist/* /home/dope/Documents/atten/backend/src/static/updates/

# 3. Commit and push to trigger deploy-azure.yml
cd /home/dope/Documents/atten
git add backend/src/static/updates/
git commit -m "chore(ota): publish new mobile bundle"
git push origin master
```
Wait ~2-3 minutes for the **Deploy Backend to Azure Linux VM** GitHub Action to turn green.

##### Method B: Instant Live Upload via API (No Container Rebuild)
If you want the update live in **5 seconds** without waiting for Docker to rebuild, you can zip `mobile/dist/` and upload it directly to `/api/v1/updates/publish` using an **Admin** account's JWT token:

```bash
# 1. Zip the contents of mobile/dist/
cd /home/dope/Documents/atten/mobile/dist
zip -r ../Archive.zip .

# 2. Log in as Admin to get an access token
TOKEN=$(curl -s -X POST "https://payment-adaptor-pottery-answered.trycloudflare.com/api/v1/auth/login" \
  -H "Content-Type: application/json" \
  -d '{"email":"admin@attendly.edu","password":"password"}' | python3 -c "import sys, json; print(json.load(sys.stdin)['access_token'])")

# 3. Upload Archive.zip to the OTA publish endpoint
curl -X POST "https://payment-adaptor-pottery-answered.trycloudflare.com/api/v1/updates/publish" \
  -H "Authorization: Bearer $TOKEN" \
  -F "bundle_zip=@../Archive.zip"
```

> **Note on Method B**: Direct upload writes into the running container's `/app/src/static/updates` directory. If the container is recreated later without a persistent volume, it will revert to whatever is in Git (`backend/src/static/updates/`). So even if you use Method B for an instant hotfix, commit `backend/src/static/updates/` to Git afterwards!

#### Step 3: Verify the Update Is Live on Azure
Run this command from anywhere:

```bash
curl -s https://payment-adaptor-pottery-answered.trycloudflare.com/api/v1/updates/status | python3 -m json.tool
```

You should see `"status": "ready"`, the new `"update_id"`, `"bundle"`, and `"bundle_size_bytes"`.

#### Step 4: Receive the Update on the Phone
1. Open the **Klasio** release APK on your phone.
2. Because `checkAutomatically` is `"ON_LOAD"`, it checks for updates automatically when opened.
3. You can also check manually inside the app via the **App Update Card** (in Profile/Settings) -> tap **Check for Updates** -> download and tap **Reload** to apply immediately!

---

## 6. Quick Troubleshooting Cheat Sheet

- **Phone says "Network Error" when using local laptop backend**:
  1. Run `adb reverse tcp:8000 tcp:8000`
  2. Make sure `uvicorn` is running with `--host 0.0.0.0 --port 8000`
  3. Make sure `mobile/.env` has `EXPO_PUBLIC_API_URL=http://127.0.0.1:8000` (or you're in `__DEV__` mode).
- **Metro Bundler stuck or "Unable to load script" on phone**:
  Run `adb reverse tcp:8081 tcp:8081` and start Metro with `npx expo start` (without `--localhost`).
- **OTA Update doesn't show up on phone**:
  1. Check `/api/v1/updates/status` to confirm the new `update_id` is on the server.
  2. Remember: **Debug builds / Expo Go** do not apply `expo-updates` OTA bundles the same way a **Release APK** (`./gradlew assembleRelease` or `build-apk.yml`) does. Always test OTA on a Release APK.
  3. Check that `app.json` `version` (`1.0.0`) still matches `runtimeVersion` (`appVersion`).
- **Staging Docker Compose fails to start API**:
  Check `.env.staging`: `SECRET_KEY` must be at least 32 characters and must **not** contain the word `insecure`.
