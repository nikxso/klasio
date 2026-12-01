# Klasio

Klasio is an open-source, offline-first student attendance monitoring and analytics system built for colleges and universities.

It combines on-device face recognition, mobile attendance management, academic analytics, and offline synchronization to make classroom attendance simpler and more manageable.
### Highlights

- **On-device face recognition:** Face detection and recognition run locally on the Android device.
    
- **Faculty-controlled attendance:** Recognition suggests candidates; faculty members review and authorize attendance.
    
- **Offline-first operation:** Attendance sessions can be finalized without an internet connection and synchronized later.
    
- **Attendance analytics:** Subject-wise statistics, shortage indicators, and institutional reports.
    
- **Guided face enrollment:** Students register their biometric templates through a guided enrollment experience.
    
- **Institution-focused architecture:** Academic structures, teaching assignments, institutional access control, and attendance records are part of the platform.


   <img width="765" height="1024" alt="Gemini_Generated_Image_cq1yducq1yducq1y" src="https://github.com/user-attachments/assets/a33139f4-bd3f-4c42-a0c2-e0ee7d80735c" />
    <img width="765" height="1024" alt="Gemini_Generated_Image_yq4fa3yq4fa3yq4f" src="https://github.com/user-attachments/assets/8c68236b-b973-44ec-8441-e51ba154ad53" />
    <img width="765" height="1024" alt="10525067-397a-4081-b1ed-ae79077a40dd" src="https://github.com/user-attachments/assets/5469df15-cab3-4eac-b677-5270f7bd7552" />

## Technology stack

Klasio combines mobile development, backend services, database infrastructure, and on-device machine learning.

|Component|Technology|
|---|---|
|Mobile Application|React Native, Expo, TypeScript|
|Android Native Integration|Kotlin|
|Backend API|Python, FastAPI|
|Primary Database|PostgreSQL 16|
|Offline Database|SQLite|
|Face Detection|YuNet|
|Face Recognition|EdgeFace-XS|
|Face Alignment|ArcFace 5-point alignment|
|ML Inference|ONNX Runtime|
|Database Migrations|Alembic|
|Containerization|Docker, Docker Compose|
|Reverse Proxy|Nginx|
|Automation|GitHub Actions|


## Physical device validation

The Android perception pipeline has been tested on physical hardware.

<details> <summary><strong>Motorola Moto G54 5G — Android 15</strong></summary>

|Specification|Configuration|
|---|---|
|Device|Motorola Moto G54 5G|
|Operating System|Android 15 (API 35)|
|Processor|MediaTek Dimensity 7020|
|Architecture|arm64-v8a|
|Camera Pipeline|CameraX / VisionCamera|
|Inference|ONNX Runtime|

### Observed perception latency

Measurements recorded from the classroom scanning interface:

|Pipeline Stage|Observed Latency|
|---|---|
|Frame Acquisition|~78 ms|
|Preprocessing|~51 ms|
|Face Detection|~150 ms|
|Face Alignment|~6 ms|
|Face Embedding|~24 ms|
|Gallery Matching|<0.2 ms|
|Total Frame Turnaround|~310–350 ms|

The observed processing rate was approximately 3 FPS under the tested configuration.

These are device-specific observations, not guaranteed performance figures. Actual performance depends on lighting, device hardware, camera configuration, and classroom conditions.

</details>

**Platform status:** The documented physical-device validation is Android-specific. iOS compilation, simulator testing, and physical-device validation are separate outstanding verification requirements.

---

# Getting started

Klasio consists of two main development components:

- **Backend:** FastAPI + PostgreSQL.
    
- **Mobile:** Expo + React Native + native Android Kotlin modules.
    

You can run the backend directly on your computer while using Docker for PostgreSQL. Alternatively, you can run the complete backend infrastructure through Docker Compose.

## 1. Prerequisites

|Requirement|Version / Configuration|
|---|---|
|Git|Recent version|
|Node.js|20 or newer|
|npm|10 or newer|
|Python|3.12 recommended|
|uv|Python package and environment manager|
|Docker|Docker Engine|
|Docker Compose|Compose V2|
|Java|JDK 17|
|Android SDK|API 35|
|Android NDK|27 or newer|
|ADB|Android Debug Bridge|

For Android development, make sure `ANDROID_HOME` or `ANDROID_SDK_ROOT` points to your Android SDK installation.

## 2. Clone the repository

```
git clone https://github.com/nikxso/klasio.git

cd klasio
```

## 3. Start PostgreSQL using Docker

The root `docker-compose.yml` provides a lightweight PostgreSQL service for local development.

From the repository root:

```
docker compose up -d db
```

Check the running container:

```
docker compose ps
```

The development database uses these defaults:

|Configuration|Default|
|---|---|
|Container|`atten_postgres`|
|Database|`atten_db`|
|Username|`atten_user`|
|Password|`atten_password`|
|Port|`5432`|

These are development defaults only. Do not use them in production.

The backend's default database connection matches this local Docker configuration, so no additional database URL configuration is necessary for the basic local setup.

## 4. Set up the backend

Open another terminal.

```
cd backend
```

Install the backend dependencies:

```
uv sync --extra dev
```

This creates the project virtual environment and installs the application and development dependencies.

### Initialize the database

Apply the Alembic migrations:

```
uv run alembic upgrade head
```

For a fresh development database, initialize the access-control data:

```
uv run python scripts/seed_access_control.py
```

Add sample academic records and development users:

```
uv run python scripts/seed_catalog.py
```

Optional: Populate additional demonstration combinations and attendance data:

```
uv run python scripts/seed_rich_combinations.py
```

The seed scripts are intended for development and demonstration environments. Do not use their sample credentials or data in production.

### Start the FastAPI server

```
uv run uvicorn src.main:app --host 0.0.0.0 --port 8000
```

The backend will be available at:

- API: `http://localhost:8000`
    
- Swagger documentation: `http://localhost:8000/docs`
    
- Health check: `http://localhost:8000/health/ready`
    

Verify the backend:

```
curl http://localhost:8000/health/ready
```

The response should indicate that the API is ready and the database is connected.

For development, you can append `--reload` to the Uvicorn command to reload the server when backend source files change.

---

# Running the mobile application

Klasio uses Expo, React Native, VisionCamera, and a custom native Android perception module written in Kotlin.

**Important:** Expo Go is not sufficient for running Klasio's full mobile application because the project depends on native modules and custom Android integration. You need a development build.

## 1. Install mobile dependencies

Open another terminal:

```
cd mobile

npm ci
```

## 2. Generate the Android native project

Klasio keeps its custom Kotlin implementation and model assets under:

```
mobile/native/android/
```

The custom Expo config plugin:

```
mobile/plugins/withDirectPerception.js
```

copies the native Kotlin implementation and model assets into the generated Android project and configures the ONNX Runtime dependency.

Generate the Android project:

```
npx expo prebuild --platform android
```

This generates:

```
mobile/android/
```

The generated Android directory is ignored by Git and can be recreated from the Expo configuration and native project sources.

Use `--clean` when you deliberately need to regenerate the native project from scratch:

```
npx expo prebuild --platform android --clean
```

Remember that `--clean` removes the existing generated Android project. Keep custom native source changes in `mobile/native/android/` and the Expo config plugin, not in generated files.

## 3. Connect your Android device

Enable USB debugging on your Android phone and connect it to your development machine.

Verify the connection:

```
adb devices
```

Build and install the development application:

```
npx expo run:android
```

Expo generates the native application, compiles it, and installs it on the connected device.

## 4. Connect the application to your local backend

Klasio reads its backend URL from:

```
EXPO_PUBLIC_API_URL
```

For development builds, the application defaults to:

```
http://127.0.0.1:8000
```

When using a physical Android device over USB, forward the backend and Metro ports:

```
adb reverse tcp:8000 tcp:8000
adb reverse tcp:8081 tcp:8081
```

This allows the phone to access the development computer's local services.

You can verify the forwarded ports with:

```
adb reverse --list
```

## 5. Start Expo / Metro

Once the development build is installed, start the Metro bundler from the `mobile/` directory:

```
npx expo start
```

Keep the backend and Metro terminals running while developing.

**Linux note:** When using the USB `adb reverse` workflow, use plain `npx expo start` rather than `npx expo start --localhost`. The project’s development guide documents an IPv4/IPv6 binding issue with the localhost option on this setup.

### Using a different backend URL

You can override the development URL by creating `mobile/.env`:

```
EXPO_PUBLIC_API_URL=http://127.0.0.1:8000
```

For a phone connected over Wi-Fi instead of USB, use the development machine's reachable LAN address and make sure the backend is accessible through the network firewall.

For release builds, configure a publicly reachable HTTPS backend URL. Localhost URLs are rejected by the application's production API configuration.

Do not put passwords, private keys, or other secrets in `EXPO_PUBLIC_` variables. These values are included in the mobile application bundle.

---

# Building the Android application

You can compile standalone Android APKs locally using Gradle or use GitHub Actions to build them remotely.

## 1. Local Android build

Make sure the Android SDK, NDK, and JDK 17 are installed and configured.

From the `mobile/` directory:

```
npm ci
```

Generate the Android project:

```
npx expo prebuild --platform android --clean
```

Move into the generated Android directory:

```
cd android
```

### Debug APK

```
./gradlew assembleDebug
```

Generated APK:

```
mobile/android/app/build/outputs/apk/debug/app-debug.apk
```

Install it on a connected device:

```
adb install -r app/build/outputs/apk/debug/app-debug.apk
```

### Release APK

Before building a release version, configure the backend URL.

For example:

```
EXPO_PUBLIC_API_URL=https://your-backend-domain.example \
./gradlew assembleRelease
```

Generated APK:

```
mobile/android/app/build/outputs/apk/release/app-release.apk
```

Install the generated APK:

```
adb install -r app/build/outputs/apk/release/app-release.apk
```

The release API URL must point to a reachable backend rather than `localhost` or `127.0.0.1`.

# Docker deployment

Klasio includes two Docker Compose configurations for different purposes.

|Configuration|Purpose|
|---|---|
|`docker-compose.yml`|Local PostgreSQL database for development.|
|`docker-compose.production.yml`|Full backend deployment with PostgreSQL, migrations, FastAPI, and Nginx.|

## Development: Database only

This is the recommended setup when you want to develop the mobile application and backend directly on your computer.

Start PostgreSQL:

```
docker compose up -d db
```

Start the backend separately:

```
cd backend
uv run uvicorn src.main:app --host 0.0.0.0 --port 8000
```

Stop the database container:

```
docker compose down
```

The named PostgreSQL volume is preserved when using `down` without `-v`.

## Production-style deployment: Full Docker stack

The production Compose configuration runs four services:

|Service|Responsibility|
|---|---|
|`db`|PostgreSQL 16 database.|
|`migration`|Executes Alembic migrations once before the API starts.|
|`api`|FastAPI application.|
|`proxy`|Nginx reverse proxy with request handling and rate limiting.|

### 1. Prepare environment variables

From the repository root:

```
cp .env.production.example .env
```

Generate a secure secret:

```
openssl rand -hex 32
```

Edit `.env` and replace the placeholders.

At minimum, configure:

- `POSTGRES_PASSWORD`
    
- `DATABASE_URL`
    
- `SECRET_KEY`
    
- `CORS_ORIGINS`
    
- `ENVIRONMENT`
    
- `DEBUG`
    

Make sure the PostgreSQL credentials in `DATABASE_URL` match the database configuration.

Use explicit allowed origins rather than wildcard CORS settings in production.

Never commit `.env` or production credentials.

### 2. Validate the Compose configuration

```
docker compose -f docker-compose.production.yml \
  --env-file .env config
```

Resolve any configuration or environment-variable errors before deployment.

### 3. Build and start the services

```
docker compose -f docker-compose.production.yml \
  --env-file .env up -d --build
```

The startup process:

1. Starts PostgreSQL.
    
2. Waits for the database health check.
    
3. Runs the Alembic migration container.
    
4. Starts the FastAPI API after successful migrations.
    
5. Starts Nginx after the API becomes healthy.
    

### 4. Inspect containers and logs

Check the running services:

```
docker compose -f docker-compose.production.yml \
  --env-file .env ps
```

Inspect API logs:

```
docker compose -f docker-compose.production.yml \
  --env-file .env logs -f api
```

Inspect migration logs:

```
docker compose -f docker-compose.production.yml \
  --env-file .env logs migration
```

### 5. Verify deployment health

The Compose configuration binds the API and proxy to local host interfaces.

API:

```
curl http://127.0.0.1:8000/health/ready
```

Nginx proxy:

```
curl http://127.0.0.1:8001/health/ready
```

### 6. Stop the deployment

```
docker compose -f docker-compose.production.yml \
  --env-file .env down
```

This stops the containers while preserving the named database volume.

**Warning:** Using `down -v` removes the associated named volumes and can permanently delete database data. Back up your database before performing destructive cleanup.

**Deployment note:** The supplied production Compose configuration is a deployment reference, not a turnkey public hosting setup. It binds service ports to loopback interfaces and expects an upstream TLS/reverse-proxy or tunnel arrangement. Configure your own domain, HTTPS termination, firewall, CORS origins, and production credentials before deploying it for an institution.

---

## Testing and verification

Klasio includes automated mobile and backend tests.

### Mobile tests

From `mobile/`:

```
npm test
```

TypeScript validation:

```
npx tsc --noEmit
```

Lint:

```
npm run lint
```

### Backend tests

From `backend/`:

```
uv sync --extra dev
```

Run the test suite:

```
uv run pytest
```

Run tests with coverage:

```
uv run pytest \
  --cov=src \
  --cov-report=term-missing \
  --cov-fail-under=80
```

The CI workflow also validates PostgreSQL migrations, OpenAPI synchronization, mobile type checking, regression tests, and Docker Compose configuration.

Test results should be rerun against the current source before using them as release claims.

---

## Project structure

A simplified view of the repository:

```
klasio/
│
├── backend/
│   ├── alembic/               # Database migrations
│   ├── scripts/               # Seeding and maintenance scripts
│   ├── src/                   # FastAPI application
│   ├── tests/                 # Backend tests
│   ├── Dockerfile
│   ├── pyproject.toml
│   └── uv.lock
│
├── mobile/
│   ├── native/
│   │   └── android/           # Custom Kotlin perception module and models
│   ├── plugins/               # Expo config plugins
│   ├── src/                   # React Native application
│   ├── app.json
│   └── package.json
│
├── nginx/                     # Reverse proxy configuration
├── scripts/                   # Database backup and restore utilities
├── media/
│   └── readme/                # README screenshots
│
├── .github/
│   └── workflows/             # CI, deployment and APK build workflows
│
├── docker-compose.yml
├── docker-compose.production.yml
├── README.md
├── LICENSE
├── NOTICE
└── THIRD_PARTY_LICENSES.md
```

---


## License

Klasio is open-source software licensed under the **Apache License 2.0**.

You are free to:

- Use Klasio for personal, educational, institutional, and commercial purposes.
    
- Modify the source code and create your own versions.
    
- Fork, redistribute, and self-host the project.
    
- Integrate Klasio into other software and commercial products.
    

There are no licensing fees or royalties required for these permissions.

When redistributing Klasio or derivative works, applicable original copyright, license, and attribution notices must be preserved in accordance with Apache 2.0.

**Original project:** [github.com/nikxso/klasio](https://github.com/nikxso/klasio)

See [LICENSE](LICENSE) and [NOTICE](NOTICE) for the complete terms.

Third-party libraries, machine learning models, pretrained weights, datasets, and other external components may carry separate licensing conditions. Refer to [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md) for third-party licensing information.

## Third-Party Models & Attribution

Klasio uses third-party machine learning models for its on-device face detection and recognition pipeline.

These models are developed and maintained by their respective authors and organizations. They are **not relicensed under Klasio's Apache License 2.0** and remain subject to their own licensing terms.

|Model|Purpose|Original Source|License|
|---|---|---|---|
|YuNet|Face Detection|[OpenCV Zoo](https://github.com/opencv/opencv_zoo/tree/main/models/face_detection_yunet)|MIT|
|EdgeFace-XS|Face Recognition|[Idiap – EdgeFace](https://huggingface.co/Idiap/EdgeFace-XS-GAMMA)|CC BY-NC-SA 4.0|

Please refer to the original repositories and model documentation for complete licensing terms, attribution requirements, and usage permissions.

**Important:** The upstream EdgeFace-XS model is published under a non-commercial license. Commercial use or redistribution of the corresponding model weights requires appropriate additional permission or a separately licensed alternative. The exact provenance of Klasio's bundled ONNX conversion must also be verified.

Klasio's Apache 2.0 license applies to the original project code and does not override third-party licensing restrictions.

For additional dependency and attribution information, see [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md).
---

## Acknowledgements

Klasio is built using open-source technologies and the work of their respective maintainers and contributors.

We appreciate everyone who develops, tests, documents, and improves the open-source ecosystem that makes projects like Klasio possible.

---

**Klasio — Every class, in sync.**

[GitHub Repository](https://github.com/nikxso/klasio) · [Report an Issue](https://github.com/nikxso/klasio/issues)
