# Third-Party Licenses and Attribution Audit

This document inventories the third-party software packages, native SDKs, fonts, template scaffolding, container images, machine learning models, and benchmark datasets referenced or bundled by **Klasio**.

While Klasio's original source code and documentation are licensed under the **Apache License 2.0** ([`LICENSE`](LICENSE)), third-party components remain governed by their respective upstream licenses and terms.

> [!IMPORTANT]
> **Verification Status Legend**
> - **Verified (Local File / Metadata)**: License verified directly from local license files, package `METADATA` / `package.json` / `uv.lock` / `package-lock.json`, or repository manifest checksums.
> - **Inferred / Package Metadata Only**: License identifier read from package manager metadata without inspecting every transitive upstream source file.
> - **UNKNOWN / NEEDS REVIEW**: Exact binary provenance, weight license, or commercial redistribution terms could not be confirmed from local artifacts and require manual legal/upstream confirmation before commercial redistribution.

---

## 1. Machine Learning Models, Pretrained Weights & Research Datasets

> [!WARNING]
> **Model Code vs. Pretrained Weights**: A permissive open-source license on a model's training or inference repository (such as MIT or BSD-3-Clause) does **not** automatically grant commercial or redistribution rights to pretrained model weights, especially when trained on academic or non-commercial face datasets.

### 1.1 Bundled / Active Runtime Models

| Component | Version | Purpose | Source | License | Commercial usage | Redistribution | Attribution | Notes |
|---|---|---|---|---|---|---|---|---|
| **YuNet (`yunet_2023mar.onnx`)** | `2023mar` (232,589 bytes; SHA-256: `8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4`) | On-device face detection & 5-point facial landmark extraction (`mobile/src/lab/models/yunet_2023mar.onnx`, `mobile/native/android/assets/models/yunet_2023mar.onnx`, `backend/src/models/yunet_2023mar.onnx`) | `https://github.com/opencv/opencv_zoo/tree/main/models/face_detection_yunet` | **UNKNOWN / NEEDS REVIEW** (Directory license: `MIT`; training provenance: WIDER FACE) | **NEEDS REVIEW** | **NEEDS REVIEW** | OpenCV Zoo / libfacedetection (Wu, Peng, & Yu 2023); preserve OpenCV Zoo MIT notice where applicable | Local SHA-256 matches upstream (`artifact_sha256_upstream_match: true` in `research/face_benchmark/manifests/models/yunet_2023mar.json`). OpenCV Zoo `face_detection_yunet` directory publishes an MIT license, but the weights were trained on WIDER FACE; `research/face_benchmark/reports/antigravity-independent-review.md` flags commercial clearance as unconfirmed. |
| **EdgeFace-XS (`edgeface_xs.onnx`)** | `gamma_0.6` (7,277,264 bytes; SHA-256: `9206e2eb13a2761d7b5b76e13016d4b9acd3fa3535a9a09939f3adacd139a5ff`) | On-device 512-D facial embedding extraction (`mobile/src/lab/models/edgeface_xs.onnx`, `mobile/native/android/assets/models/edgeface_xs.onnx`) | `https://github.com/otroshi/edgeface` and `https://github.com/yakhyo/edgeface-onnx` | **UNKNOWN / NEEDS REVIEW** (Upstream code: `BSD-3-Clause` / `MIT`; pretrained weights & training data: unverified) | **NOT CLEARED / NEEDS REVIEW** | **NOT CLEARED / NEEDS REVIEW** | Idiap Research Institute (`otroshi/edgeface`, BSD-3-Clause) and `yakhyo/edgeface-onnx` (MIT) for code repositories | Local SHA-256 does **not** match verified upstream release hashes (`artifact_sha256_upstream_match: false` in `research/face_benchmark/manifests/models/edgeface_xs.json`). EdgeFace checkpoints are reported as trained on WebFace260M / CASIA-WebFace (academic/non-commercial datasets). Exact binary lineage and checkpoint redistribution rights are unverified. |

### 1.2 Research-Only / Candidate Models & Benchmark Datasets (`research/face_benchmark/`)

These items are **not** bundled as production weights in Klasio (manifests only; no dataset images or blocked weights are committed to Git):

| Component | Version | Purpose | Source | License | Commercial usage | Redistribution | Attribution | Notes |
|---|---|---|---|---|---|---|---|---|
| **InsightFace SCRFD-500M** (manifest metadata only) | `500M` | Candidate detector metadata in `research/face_benchmark/manifests/models/scrfd_500m.json` | `https://github.com/deepinsight/insightface/model_zoo` | **Non-Commercial Research Only** (code MIT; weights non-commercial) | **NO** | **NO** | InsightFace / DeepInsight | Blocked from commercial use per InsightFace Model Zoo terms. No ONNX binary tracked in Git. |
| **InsightFace MobileFaceNet (`w600k_mbf`)** (manifest metadata only) | `w600k_mbf` | Candidate recognizer metadata in `research/face_benchmark/manifests/models/mobilefacenet_w600k_mbf.json` | `https://github.com/deepinsight/insightface/model_zoo` | **Non-Commercial Research Only** (trained on WebFace600K) | **NO** | **NO** | InsightFace / DeepInsight | Blocked from commercial use per InsightFace Model Zoo terms. No ONNX binary tracked in Git. |
| **OpenCV SFace (`sface_2021dec`)** (manifest metadata only) | `2021dec` | Candidate recognizer metadata in `research/face_benchmark/manifests/models/sface_2021dec.json` | OpenCV Zoo | **UNKNOWN / NEEDS REVIEW** | **NEEDS REVIEW** | **NEEDS REVIEW** | OpenCV Zoo / SFace authors | Referenced only as a manifest entry in `research/face_benchmark/`; no weights tracked in Git. |
| **FaceLiVTv2-XS** (manifest metadata only) | `v2-xs` | Candidate recognizer metadata in `research/face_benchmark/manifests/models/facelivtv2_xs.json` | `https://github.com/novendrastywn/FaceLiVT` | **UNKNOWN / NEEDS REVIEW** (repo `BSD-3-Clause`; checkpoint `UNRESOLVED`) | **NOT CLEARED** | **NOT CLEARED** | FaceLiVT authors | No local checkpoint present. |
| **Benchmark Face Datasets** (WIDER FACE, LFW, CFP-FP, CPLFW, AgeDB-30, TinyFace, OULU-NPU, SiW, CelebA-Spoof) | Various | Offline research protocol adapters & metadata (`research/face_benchmark/manifests/datasets/registry.json`) | Official academic dataset publishers | **UNKNOWN / NEEDS REVIEW** (AgeDB-30 explicitly **Non-Commercial Research Only**) | **NO / NEEDS REVIEW** | **NO** | Respective academic authors | No dataset images are included in this repository. |

---

## 2. Mobile Application Dependencies (`mobile/`)

All versions below are verified from `mobile/package.json` and `mobile/package-lock.json` (plus `mobile/android/app/build.gradle`, `mobile/plugins/withDirectPerception.js`, and `mobile/modules/klasio-perception/ios/KlasioPerception.podspec`).

### 2.1 Native Inference & Platform SDKs

| Component | Version | Purpose | Source | License | Commercial usage | Redistribution | Attribution | Notes |
|---|---|---|---|---|---|---|---|---|
| **ONNX Runtime Android (`com.microsoft.onnxruntime:onnxruntime-android`)** | `1.20.0` (Note: `README.md` text mentions `1.19.2`, while Gradle & Expo plugin pin `1.20.0`) | On-device neural inference runtime (Android JNI) | `https://github.com/microsoft/onnxruntime` | `MIT` | Yes | Yes | Copyright (c) Microsoft Corporation; preserve MIT notice | Configured in `mobile/android/app/build.gradle` and `mobile/plugins/withDirectPerception.js`. |
| **ONNX Runtime Objective-C (`onnxruntime-objc`)** | `1.20.0` | On-device neural inference runtime (iOS CocoaPods) | `https://github.com/microsoft/onnxruntime` | `MIT` | Yes | Yes | Copyright (c) Microsoft Corporation; preserve MIT notice | Configured in `mobile/modules/klasio-perception/ios/KlasioPerception.podspec`. |
| **Gradle Wrapper** | `9.3.1` | Android build automation | `https://gradle.org` | `Apache-2.0` | Yes | Yes | Gradle Inc.; preserve Apache-2.0 notice | Build tool only (`mobile/android/gradle/wrapper/gradle-wrapper.properties`); not distributed in final APK runtime. |
| **Apple iOS System Frameworks** (`AVFoundation`, `ARKit`, `Accelerate`, `CoreImage`, `CoreMedia`, `CoreVideo`, `UIKit`) | iOS SDK (`>= 16.4`) | Camera capture, TrueDepth, accelerated image ops | Apple Xcode / iOS SDK | Proprietary (Apple SDK Terms) | Yes (for Apple platform apps under Apple Developer terms) | System-provided on iOS | Apple Inc. | Linked dynamically as OS frameworks on iOS. |

### 2.2 Direct JavaScript / TypeScript Dependencies (`mobile/package.json`)

| Component | Version | Purpose | Source | License | Commercial usage | Redistribution | Attribution | Notes |
|---|---|---|---|---|---|---|---|---|
| **Expo SDK & Core Modules** (`expo`, `expo-router`, `expo-sqlite`, `expo-secure-store`, `expo-updates`, `expo-constants`, `expo-device`, `expo-font`, `expo-glass-effect`, `expo-image`, `expo-linking`, `expo-splash-screen`, `expo-status-bar`, `expo-symbols`, `expo-system-ui`, `expo-web-browser`, `@expo/ui`) | `57.0.x` (e.g. `expo@57.0.26`, `expo-router@57.0.24`, `expo-sqlite@57.0.3`, `expo-updates@57.0.29`, `@expo/ui@57.0.21`) | React Native app framework, routing, SQLite, secure storage, OTA updates, native UI | `https://github.com/expo/expo` | `MIT` | Yes | Yes | Copyright (c) 650 Industries, Inc. (Expo); preserve MIT notice | Verified from `mobile/node_modules/*/package.json`. |
| **@expo-google-fonts/changa-one** | `0.4.1` | Display font package (`ChangaOne-Regular`) | `https://github.com/expo/google-fonts` | `MIT AND OFL-1.1` (code: `MIT`; font: `OFL-1.1`) | Yes (cannot sell font by itself under OFL-1.1) | Yes (bundled with software under OFL-1.1) | Copyright (c) 2020 Expo (MIT); Font Copyright (c) 2011, Eduardo Tunni, Reserved Font Name "Changa" (`OFL-1.1`) | See bundled font entry in Section 3. |
| **React & React DOM** | `19.2.3` | UI component runtime | `https://github.com/facebook/react` | `MIT` | Yes | Yes | Copyright (c) Meta Platforms, Inc. and affiliates; preserve MIT notice | Verified from `package-lock.json`. |
| **React Native** | `0.86.3` | Cross-platform native UI runtime | `https://github.com/facebook/react-native` | `MIT` | Yes | Yes | Copyright (c) Meta Platforms, Inc. and affiliates; preserve MIT notice | Verified from `package-lock.json`. |
| **react-native-web** | `0.21.3` | React Native web compatibility | `https://github.com/necolas/react-native-web` | `MIT` | Yes | Yes | Copyright (c) Nicolas Gallagher; preserve MIT notice | Verified from `package-lock.json`. |
| **react-native-vision-camera** | `4.7.3` | Camera preview & iOS frame processors | `https://github.com/mrousavy/react-native-vision-camera` | `MIT` | Yes | Yes | Copyright (c) Marc Rousavy; preserve MIT notice | Verified from `package.json`. |
| **react-native-gesture-handler** | `2.32.0` | Native touch & gesture handling | `https://github.com/software-mansion/react-native-gesture-handler` | `MIT` | Yes | Yes | Copyright (c) Software Mansion; preserve MIT notice | Verified from `package-lock.json`. |
| **react-native-reanimated** | `4.5.1` | Native-thread animations | `https://github.com/software-mansion/react-native-reanimated` | `MIT` | Yes | Yes | Copyright (c) Software Mansion; preserve MIT notice | Verified from `package-lock.json`. |
| **react-native-screens** | `4.26.2` | Native navigation screen primitives | `https://github.com/software-mansion/react-native-screens` | `MIT` | Yes | Yes | Copyright (c) Software Mansion; preserve MIT notice | Verified from `package-lock.json`. |
| **react-native-svg** | `15.15.5` | SVG rendering | `https://github.com/software-mansion/react-native-svg` | `MIT` | Yes | Yes | Copyright (c) Software Mansion / contributors; preserve MIT notice | Verified from `package-lock.json`. |
| **react-native-worklets** | `0.10.1` | JS worklet runtime for Reanimated | `https://github.com/software-mansion/react-native-reanimated` | `MIT` | Yes | Yes | Copyright (c) Software Mansion; preserve MIT notice | Verified from `package-lock.json`. |
| **react-native-worklets-core** | `1.6.3` | Worklet runtime for VisionCamera frame processors | `https://github.com/margelo/react-native-worklets-core` | `MIT` | Yes | Yes | Copyright (c) Margelo / Marc Rousavy; preserve MIT notice | Verified from `package-lock.json`. |
| **react-native-safe-area-context** | `5.7.0` | Safe-area insets handling | `https://github.com/AppAndFlow/react-native-safe-area-context` | `MIT` | Yes | Yes | Copyright (c) App & Flow; preserve MIT notice | Verified from `package-lock.json`. |
| **@react-native-community/netinfo** | `11.5.2` | Network connectivity detection | `https://github.com/react-native-netinfo/react-native-netinfo` | `MIT` | Yes | Yes | Copyright (c) React Native Community; preserve MIT notice | Verified from `package-lock.json`. |
| **lucide-react-native** | `1.52.0` | Vector icon components | `https://github.com/lucide-icons/lucide` | `ISC` | Yes | Yes | Copyright (c) Lucide Contributors; preserve ISC notice | Verified from `package-lock.json`. |
| **TypeScript** (`devDependency`) | `6.0.3` | Static type checking & compiler | `https://github.com/microsoft/TypeScript` | `Apache-2.0` | Yes | Yes | Copyright (c) Microsoft Corporation; preserve Apache-2.0 notice | Dev/build dependency. |
| **@types/react** (`devDependency`) | `19.2.18` | TypeScript declarations for React | `https://github.com/DefinitelyTyped/DefinitelyTyped` | `MIT` | Yes | Yes | Copyright (c) DefinitelyTyped contributors; preserve MIT notice | Dev dependency. |

### 2.3 Notable Non-MIT Transitive Dependencies in `mobile/package-lock.json`

`mobile/package-lock.json` contains 652 resolved packages, the vast majority under `MIT` (547), `ISC` (36), `Apache-2.0` (12), `BSD-2-Clause` (11), `BlueOak-1.0.0` (11), `BSD-3-Clause` (9), `0BSD` (2), `Unlicense` (2), `CC0-1.0` (1), and `Python-2.0` (1). The following transitive dependencies carry weak-copyleft, dual, or attribution licenses and are highlighted for transparency:

| Component | Version | Purpose | Source | License | Commercial usage | Redistribution | Attribution | Notes |
|---|---|---|---|---|---|---|---|---|
| **lightningcss** (+ platform binaries) | `1.33.0` | CSS parser/minifier used by `@expo/metro-config` | `https://github.com/parcel-bundler/lightningcss` | `MPL-2.0` | Yes | Yes (MPL-2.0 file-level copyleft applies if modifying `lightningcss` files) | Preserve MPL-2.0 notice if redistributing `lightningcss` itself | Build-time tooling transitive dependency via `@expo/metro-config`; does not infect Klasio source files. |
| **node-forge** | `1.4.0` | TLS/certificate utilities used by `@expo/cli` and `@expo/code-signing-certificates` | `https://github.com/digitalbazaar/forge` | `(BSD-3-Clause OR GPL-2.0)` | Yes (elect `BSD-3-Clause`) | Yes (under `BSD-3-Clause`) | Copyright (c) Digital Bazaar, Inc.; preserve BSD-3-Clause notice | Build/CLI transitive dependency; electing `BSD-3-Clause` avoids GPL-2.0 obligations. |
| **caniuse-lite** | `1.0.30001814` | Browser compatibility database used by `browserslist` | `https://github.com/browserslist/caniuse-lite` | `CC-BY-4.0` | Yes | Yes (with attribution) | Attribute CanIUse / caniuse-lite contributors if redistributed | Build-time tooling dependency via `browserslist`. |

---

## 3. Bundled Fonts, Template Scaffolding & Assets

| Component | Version | Purpose | Source | License | Commercial usage | Redistribution | Attribution | Notes |
|---|---|---|---|---|---|---|---|---|
| **Changa One Font (`ChangaOne-Regular.ttf`)** | `2011` (bundled via `@expo-google-fonts/changa-one@0.4.1`) | Brand display typography in `mobile/assets/fonts/ChangaOne-Regular.ttf` | `http://www.tipo.net.ar` / `https://github.com/expo/google-fonts` | `OFL-1.1` (SIL Open Font License 1.1) | Yes (bundled with software; cannot be sold standalone) | Yes (must retain OFL-1.1 notice; Reserved Font Name `"Changa"`) | Copyright (c) 2011, Eduardo Tunni (`http://www.tipo.net.ar`), with Reserved Font Name `"Changa"` | OFL-1.1 applies to the font file itself; documents/UIs rendered with the font are unrestricted. |
| **Expo Template Scaffolding & Default Assets** (`mobile/LICENSE`, `mobile/scripts/reset-project.js`, `mobile/assets/images/expo-*.png`, `react-logo*.png`, `tutorial-web.png`) | `create-expo 5.0.3` | Initial Expo app scaffold & placeholder template icons | `https://github.com/expo/expo` | `MIT` | Yes | Yes | Copyright (c) 2015-present 650 Industries, Inc. (aka Expo) | Retained verbatim in `mobile/LICENSE`; original Expo copyright preserved. |

---

## 4. Backend Python Dependencies (`backend/`)

Versions and license identifiers below are verified from `backend/pyproject.toml`, `backend/uv.lock`, and installed `.dist-info/METADATA` in `backend/.venv`. Note: `backend/requirements.txt` in the repository contains an unrelated host environment snapshot; `backend/pyproject.toml` and `backend/uv.lock` are the authoritative dependency definitions used by `backend/Dockerfile` and `uv`.

### 4.1 Direct Dependencies (`backend/pyproject.toml`)

| Component | Version (`uv.lock`) | Purpose | Source | License | Commercial usage | Redistribution | Attribution | Notes |
|---|---|---|---|---|---|---|---|---|
| **FastAPI** | `0.142.2` | Backend REST API framework | `https://github.com/fastapi/fastapi` | `MIT` | Yes | Yes | Preserve MIT notice | Core web framework. |
| **Uvicorn** | `0.54.0` | ASGI HTTP server | `https://github.com/Kludex/uvicorn` | `BSD-3-Clause` | Yes | Yes | Preserve BSD-3-Clause notice | Server runtime. |
| **SQLAlchemy** | `2.1.3` | Async ORM & database toolkit | `https://github.com/sqlalchemy/sqlalchemy` | `MIT` | Yes | Yes | Preserve MIT notice | Database layer. |
| **greenlet** | `3.5.6` | Cooperative concurrency primitives for SQLAlchemy async | `https://github.com/python-greenlet/greenlet` | `MIT AND PSF-2.0` | Yes | Yes | Preserve MIT & PSF-2.0 notices | Transitive/declared runtime dep. |
| **asyncpg** | `0.31.0` | Async PostgreSQL driver | `https://github.com/MagicStack/asyncpg` | `Apache-2.0` | Yes | Yes | Preserve Apache-2.0 notice | Database driver. |
| **Pydantic** | `2.13.5` | Data validation & schema serialization | `https://github.com/pydantic/pydantic` | `MIT` | Yes | Yes | Preserve MIT notice | Core schema validation. |
| **pydantic-settings** | `2.15.0` | Environment & settings management | `https://github.com/pydantic/pydantic-settings` | `MIT` | Yes | Yes | Preserve MIT notice | Configuration loading. |
| **Alembic** | `1.20.0` | Database schema migrations | `https://github.com/sqlalchemy/alembic` | `MIT` | Yes | Yes | Preserve MIT notice | Schema migrations. |
| **PyJWT** | `2.15.1` | JSON Web Token signing & verification | `https://github.com/jpadilla/pyjwt` | `MIT` | Yes | Yes | Preserve MIT notice | Authentication tokens. |
| **passlib** | `1.7.4` | Password hashing framework | `https://passlib.readthedocs.io` | `BSD` (PyPI metadata: `BSD`; upstream: `BSD-3-Clause`) | Yes | Yes | Preserve BSD notice | Legacy/compatibility password context. |
| **argon2-cffi** | `25.1.0` | Argon2 password hashing | `https://github.com/hynek/argon2-cffi` | `MIT` | Yes | Yes | Preserve MIT notice | Password hashing. |
| **bcrypt** | `5.0.0` | Bcrypt password hashing | `https://github.com/pyca/bcrypt` | `Apache-2.0` | Yes | Yes | Preserve Apache-2.0 notice | Password hashing. |
| **python-multipart** | `0.0.32` | Multipart form & file upload parsing | `https://github.com/Kludex/python-multipart` | `Apache-2.0` | Yes | Yes | Preserve Apache-2.0 notice | Used for photo/OTA uploads. |
| **Pillow** | `12.3.0` | Image decoding & resizing | `https://github.com/python-pillow/Pillow` | `MIT-CMU` | Yes | Yes | Preserve MIT-CMU notice | Image processing. |
| **opencv-python-headless** | `5.0.0.93` | Server-side portrait alignment (`cv2.FaceDetectorYN_create`) | `https://github.com/opencv/opencv-python` | `MIT` (packaging) / `Apache-2.0` (OpenCV library) | Yes | Yes | Copyright (c) Olli-Pekka Heinisuo (MIT); OpenCV (`Apache-2.0`) + bundled codec/math notices in `cv2/LICENSE-3RD-PARTY.txt` | Prebuilt wheels bundle third-party C/C++ libraries documented in `LICENSE-3RD-PARTY.txt`. |
| **pytest** (`dev`) | `9.1.1` | Python test runner | `https://github.com/pytest-dev/pytest` | `MIT` | Yes | Yes | Preserve MIT notice | Dev/test dependency. |
| **pytest-asyncio** (`dev`) | `1.4.0` | Async pytest plugin | `https://github.com/pytest-dev/pytest-asyncio` | `Apache-2.0` | Yes | Yes | Preserve Apache-2.0 notice | Dev/test dependency. |
| **httpx** (`dev`) | `0.28.1` | Async HTTP test client | `https://github.com/encode/httpx` | `BSD-3-Clause` | Yes | Yes | Preserve BSD-3-Clause notice | Dev/test dependency. |
| **aiosqlite** (`dev`) | `0.22.1` | Async SQLite driver for tests | `https://github.com/omnilib/aiosqlite` | `MIT` | Yes | Yes | Preserve MIT notice | Dev/test dependency. |
| **pytest-cov** (`dev`) | `7.1.0` | Coverage reporting plugin | `https://github.com/pytest-dev/pytest-cov` | `MIT` | Yes | Yes | Preserve MIT notice | Dev/test dependency. |

### 4.2 Notable Transitive Dependencies in `backend/uv.lock`

| Component | Version | Purpose | Source | License | Commercial usage | Redistribution | Attribution | Notes |
|---|---|---|---|---|---|---|---|---|
| **Starlette** | `1.7.0` | ASGI toolkit underlying FastAPI | `https://github.com/Kludex/starlette` | `BSD-3-Clause` | Yes | Yes | Preserve BSD-3-Clause notice | Core ASGI layer. |
| **NumPy** | `2.5.3` | Array operations for OpenCV & perception tools | `https://github.com/numpy/numpy` | `BSD-3-Clause AND 0BSD AND MIT AND Zlib AND CC0-1.0` | Yes | Yes | Preserve NumPy BSD-3-Clause & bundled sub-notices | Scientific array runtime. |
| **certifi** | `2026.7.22` | Root CA certificate bundle (via `httpx`) | `https://github.com/certifi/python-certifi` | `MPL-2.0` | Yes | Yes (MPL-2.0 applies to modifications of certifi files) | Preserve MPL-2.0 notice | Transitive dev/test dependency via `httpx`. |
| **uvloop** | `0.23.0` | High-performance asyncio event loop | `https://github.com/MagicStack/uvloop` | `MIT OR Apache-2.0` | Yes | Yes | Preserve MIT/Apache-2.0 notice | Transitive via `uvicorn[standard]`. |
| **Other `uv.lock` Transitives** (`alembic`/`fastapi`/`uvicorn` deps: `anyio`, `argon2-cffi-bindings`, `cffi`, `click`, `colorama`, `coverage`, `h11`, `httpcore`, `httptools`, `idna`, `iniconfig`, `mako`, `markupsafe`, `opentelemetry-api`, `packaging`, `pluggy`, `pycparser`, `pydantic-core`, `pygments`, `python-dotenv`, `pyyaml`, `tomli`, `typing-extensions`, `typing-inspection`, `watchfiles`, `websockets`) | Per `backend/uv.lock` | Core parsing, CLI, async I/O, crypto bindings, templating | PyPI / respective upstream repos | Permissive (`MIT`, `MIT-0`, `BSD-2-Clause`, `BSD-3-Clause`, `Apache-2.0`, `PSF-2.0`) | Yes | Yes | Preserve respective notices when redistributing binaries | Verified via `backend/.venv` `.dist-info/METADATA`. |

### 4.3 Developer / Benchmark Python Tools (`mobile/tools/`, `research/face_benchmark/`)

| Component | Version | Purpose | Source | License | Commercial usage | Redistribution | Attribution | Notes |
|---|---|---|---|---|---|---|---|---|
| **ONNX Runtime (Python)** | `1.30.0` (installed in `backend/.venv`); `1.31.1` (pinned in `research/face_benchmark/requirements-onnxruntime-cpu.txt`) | Host CPU ONNX evaluation & developer perception server (`mobile/tools/perception_server.py`, `mobile/tools/benchmark_*.py`) | `https://github.com/microsoft/onnxruntime` | `MIT` | Yes | Yes | Copyright (c) Microsoft Corporation; preserve MIT notice & `ThirdPartyNotices.txt` | Optional developer/research runtime. |
| **Protobuf** | `7.36.2` | ONNX Runtime transitive dependency | `https://github.com/protocolbuffers/protobuf` | `BSD-3-Clause` | Yes | Yes | Preserve BSD-3-Clause notice | Transitive via `onnxruntime`. |

---

## 5. Infrastructure, Container Images & Optional Local Prototype (`desings/`)

| Component | Version | Purpose | Source | License | Commercial usage | Redistribution | Attribution | Notes |
|---|---|---|---|---|---|---|---|---|
| **PostgreSQL (`postgres:16-alpine`)** | `16` (Alpine container image) | Primary backend relational database (`docker-compose.yml`, `docker-compose.production.yml`) | `https://www.postgresql.org/` / Docker Official Image | `PostgreSQL` License (permissive; base OS Alpine packages vary) | Yes | Yes (if redistributing container images, comply with Alpine base OS package licenses) | PostgreSQL Global Development Group | Deployed as a separate service container. |
| **Nginx (`nginx:alpine`)** | Alpine container image | Reverse proxy (`docker-compose.production.yml`, `nginx/`) | `https://nginx.org/` | `BSD-2-Clause` (Nginx; Alpine base OS packages vary) | Yes | Yes (comply with base OS package licenses if redistributing images) | Nginx, Inc. / F5 | Deployed as a separate reverse-proxy container. |
| **Python Slim (`python:3.12-slim`)** | `3.12` (Debian slim container base) | Backend container base image (`backend/Dockerfile`) | `https://hub.docker.com/_/python` | `PSF-2.0` (Python) + Debian base OS licenses (including GPL/LGPL system libraries) | Yes | Yes (comply with Debian base package licenses if redistributing built Docker images) | Python Software Foundation & Debian contributors | Base image for backend Docker builds. |
| **Local Design Prototype (`desings/`)** | `1.0.0` (gitignored local workspace) | Vite + React + Tailwind + Lucide design prototype (`figma-make-app`) | Local workspace (`desings/package.json`) | Dependencies: `MIT` (`react`, `vite`, `tailwindcss`), `ISC` (`lucide-react`), `MPL-2.0` (`lightningcss` transitive) | Yes (for listed OSS deps) | Yes (for listed OSS deps) | Upstream package authors | `desings/` is gitignored and not part of tracked Klasio production builds. |

---

## 6. Summary of Commercial-Use & Redistribution Caveats

1. **Klasio Source Code**: Licensed under **Apache License 2.0**. Personal, educational, institutional, commercial use, self-hosting, modification, and redistribution are permitted with no fees or royalties.
2. **Bundled ML Model Weights (`edgeface_xs.onnx`, `yunet_2023mar.onnx`)**:
   - `edgeface_xs.onnx` **cannot** be treated as Apache-2.0 or commercially cleared; its exact checksum is unverified against upstream releases and EdgeFace weights are associated with academic non-commercial datasets (WebFace260M / CASIA-WebFace).
   - `yunet_2023mar.onnx` resides in an MIT-licensed OpenCV Zoo directory, but its training provenance (WIDER FACE) warrants independent review prior to commercial redistribution of the model weights.
   - Organizations deploying Klasio commercially should independently verify or replace pretrained face model checkpoints with commercially cleared weights.
3. **Weak-Copyleft / Dual-Licensed Build & Transitive Dependencies**:
   - `certifi` (`MPL-2.0`, test/dev transitive via `httpx`) and `lightningcss` (`MPL-2.0`, mobile build tooling transitive via `@expo/metro-config`) are file-level copyleft only if you modify those third-party files directly.
   - `node-forge` (`BSD-3-Clause OR GPL-2.0`, Expo CLI tooling transitive) should be used under the `BSD-3-Clause` option.
   - `ChangaOne-Regular.ttf` (`OFL-1.1`) may be bundled with the mobile app as long as its copyright/OFL notice is preserved and the font is not sold standalone.
