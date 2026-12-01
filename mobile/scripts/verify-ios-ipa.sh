#!/usr/bin/env bash
# Verify an unsigned iOS IPA produced for Klasio (Sideloadly / physical iPhone target).
# Must be run on macOS with Xcode command-line tools (plutil, PlistBuddy, lipo, otool, vtool).
set -euo pipefail

if [[ $# -lt 1 ]]; then
  echo "Usage: $0 <path-to-ipa>" >&2
  exit 1
fi

IPA_PATH="$1"
EXPECTED_BUNDLE_ID="${EXPECTED_BUNDLE_ID:-com.klasio.app}"
EXPECTED_MIN_IOS="${EXPECTED_MIN_IOS:-16.4}"
EXPECTED_CONFIG="${EXPECTED_CONFIG:-Release}"
PODS_FRAMEWORKS_SCRIPT="${PODS_FRAMEWORKS_SCRIPT:-}"

YUNET_FILE="yunet_2023mar.onnx"
YUNET_SIZE=232589
YUNET_SHA256="8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4"

EDGEFACE_FILE="edgeface_xs.onnx"
EDGEFACE_SIZE=7277264
EDGEFACE_SHA256="9206e2eb13a2761d7b5b76e13016d4b9acd3fa3535a9a09939f3adacd139a5ff"

if [[ ! -f "$IPA_PATH" ]]; then
  echo "FAIL: IPA file not found at $IPA_PATH" >&2
  exit 1
fi

echo "==> 1. Verifying IPA zip archive integrity: $IPA_PATH"
unzip -tq "$IPA_PATH"

ARCHIVE_LIST="$(unzip -Z1 "$IPA_PATH")"
if echo "$ARCHIVE_LIST" | grep -q '^__MACOSX/'; then
  echo "FAIL: IPA contains __MACOSX metadata entries" >&2
  exit 1
fi
if ! echo "$ARCHIVE_LIST" | grep -q '^Payload/Klasio\.app/Info\.plist$'; then
  echo "FAIL: IPA does not contain Payload/Klasio.app/Info.plist" >&2
  exit 1
fi

WORK_DIR="$(mktemp -d)"
trap 'rm -rf "$WORK_DIR"' EXIT

unzip -qq "$IPA_PATH" -d "$WORK_DIR"
APP_DIR="$WORK_DIR/Payload/Klasio.app"

echo "==> 2. Verifying Payload/Klasio.app exists"
if [[ ! -d "$APP_DIR" ]]; then
  echo "FAIL: Payload/Klasio.app directory missing after extraction" >&2
  exit 1
fi

echo "==> 3. Validating Info.plist"
PLIST="$APP_DIR/Info.plist"
if [[ ! -f "$PLIST" ]]; then
  echo "FAIL: Info.plist missing inside Payload/Klasio.app" >&2
  exit 1
fi
plutil -lint "$PLIST"

BUNDLE_ID="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$PLIST")"
if [[ "$BUNDLE_ID" != "$EXPECTED_BUNDLE_ID" ]]; then
  echo "FAIL: CFBundleIdentifier='$BUNDLE_ID' (expected '$EXPECTED_BUNDLE_ID')" >&2
  exit 1
fi

MIN_OS="$(/usr/libexec/PlistBuddy -c 'Print :MinimumOSVersion' "$PLIST")"
if [[ "$MIN_OS" != "$EXPECTED_MIN_IOS" ]]; then
  echo "FAIL: MinimumOSVersion='$MIN_OS' (expected '$EXPECTED_MIN_IOS')" >&2
  exit 1
fi

PLATFORM_NAME="$(/usr/libexec/PlistBuddy -c 'Print :DTPlatformName' "$PLIST")"
if [[ "$PLATFORM_NAME" != "iphoneos" ]]; then
  echo "FAIL: DTPlatformName='$PLATFORM_NAME' (expected 'iphoneos', not simulator)" >&2
  exit 1
fi

CAMERA_DESC="$(/usr/libexec/PlistBuddy -c 'Print :NSCameraUsageDescription' "$PLIST" 2>/dev/null || true)"
if [[ -z "$CAMERA_DESC" ]]; then
  echo "FAIL: NSCameraUsageDescription is missing or empty" >&2
  exit 1
fi

if /usr/libexec/PlistBuddy -c 'Print :CFBundleURLTypes' "$PLIST" 2>/dev/null | grep -qi 'expo-development-client'; then
  echo "FAIL: Info.plist contains expo-development-client URL scheme" >&2
  exit 1
fi

echo "    Info.plist OK: bundleId=$BUNDLE_ID minOS=$MIN_OS platform=$PLATFORM_NAME"

echo "==> 4. Verifying main executable & arm64 device architecture"
EXEC_NAME="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleExecutable' "$PLIST")"
EXEC_PATH="$APP_DIR/$EXEC_NAME"
if [[ ! -f "$EXEC_PATH" || ! -s "$EXEC_PATH" ]]; then
  echo "FAIL: Main executable missing or empty at $EXEC_PATH" >&2
  exit 1
fi

ARCHS="$(lipo -archs "$EXEC_PATH")"
echo "    Executable '$EXEC_NAME' architectures: $ARCHS"
if ! echo "$ARCHS" | grep -qw 'arm64'; then
  echo "FAIL: Executable does not include arm64 architecture ($ARCHS)" >&2
  exit 1
fi
if echo "$ARCHS" | grep -Eq '\b(x86_64|i386)\b'; then
  echo "FAIL: Executable contains simulator architecture ($ARCHS)" >&2
  exit 1
fi

if command -v vtool >/dev/null 2>&1; then
  BUILD_INFO="$(vtool -show-build "$EXEC_PATH")"
  echo "$BUILD_INFO" | sed 's/^/    /'
  if echo "$BUILD_INFO" | grep -qi 'IOSSIMULATOR'; then
    echo "FAIL: Executable targets IOSSIMULATOR instead of iOS device" >&2
    exit 1
  fi
  if ! echo "$BUILD_INFO" | grep -qi 'platform IOS'; then
    echo "FAIL: Executable Mach-O build platform is not IOS" >&2
    exit 1
  fi
fi

echo "==> 5. Verifying ONNX model resources and SHA-256 checksums"
verify_model() {
  local name="$1"
  local expected_size="$2"
  local expected_sha="$3"
  local model_path="$APP_DIR/$name"

  if [[ ! -f "$model_path" ]]; then
    echo "FAIL: ONNX model missing from app bundle: $model_path" >&2
    exit 1
  fi
  local actual_size
  actual_size="$(stat -f%z "$model_path")"
  local actual_sha
  actual_sha="$(shasum -a 256 "$model_path" | awk '{print $1}')"
  if [[ "$actual_size" != "$expected_size" || "$actual_sha" != "$expected_sha" ]]; then
    echo "FAIL: ONNX model mismatch for $name (size=$actual_size expected=$expected_size, sha256=$actual_sha expected=$expected_sha)" >&2
    exit 1
  fi
  echo "    Verified $name: size=$actual_size sha256=$actual_sha"
}

verify_model "$YUNET_FILE" "$YUNET_SIZE" "$YUNET_SHA256"
verify_model "$EDGEFACE_FILE" "$EDGEFACE_SIZE" "$EDGEFACE_SHA256"

echo "==> 6. Verifying embedded production JavaScript bundle"
if [[ "$EXPECTED_CONFIG" == "Release" ]]; then
  JS_BUNDLE="$APP_DIR/main.jsbundle"
  if [[ ! -f "$JS_BUNDLE" || ! -s "$JS_BUNDLE" ]]; then
    echo "FAIL: Production JS bundle (main.jsbundle) missing or empty in Release IPA" >&2
    exit 1
  fi
  JS_SIZE="$(stat -f%z "$JS_BUNDLE")"
  echo "    Verified main.jsbundle: size=$JS_SIZE bytes ($(file -b "$JS_BUNDLE"))"
else
  echo "    Skipping main.jsbundle strict check for non-Release configuration ($EXPECTED_CONFIG)"
fi

if [[ -d "$APP_DIR/EXUpdates.bundle" ]]; then
  echo "    Found EXUpdates.bundle"
fi

echo "==> 7. Verifying embedded frameworks and native dynamic link references"
FRAMEWORKS_DIR="$APP_DIR/Frameworks"

if [[ -n "$PODS_FRAMEWORKS_SCRIPT" && -f "$PODS_FRAMEWORKS_SCRIPT" ]]; then
  EXPECTED_FRAMEWORKS="$(
    awk -v cfg="$EXPECTED_CONFIG" '
      /if \[\[ "\$CONFIGURATION" == / {
        in_block = ($0 ~ "\"" cfg "\"") ? 1 : 0
        next
      }
      /^fi$/ { in_block = 0; next }
      in_block && /install_framework / {
        line = $0
        sub(/.*install_framework[[:space:]]+/, "", line)
        gsub(/"/, "", line)
        n = split(line, parts, "/")
        print parts[n]
      }
    ' "$PODS_FRAMEWORKS_SCRIPT" | sort -u
  )"

  if [[ -n "$EXPECTED_FRAMEWORKS" ]]; then
    while IFS= read -r fw; do
      [[ -z "$fw" ]] && continue
      if [[ ! -d "$FRAMEWORKS_DIR/$fw" ]]; then
        echo "FAIL: Expected CocoaPods embedded framework missing: Frameworks/$fw" >&2
        exit 1
      fi
      echo "    Verified embedded CocoaPods framework: Frameworks/$fw"
    done <<< "$EXPECTED_FRAMEWORKS"
  else
    echo "    CocoaPods reported no dynamic frameworks to embed for $EXPECTED_CONFIG (static linkage)."
  fi
fi

check_macho_refs() {
  local bin="$1"
  local label="$2"

  local bin_archs
  bin_archs="$(lipo -archs "$bin" 2>/dev/null || true)"
  if [[ -n "$bin_archs" ]]; then
    if ! echo "$bin_archs" | grep -qw 'arm64'; then
      echo "FAIL: Binary $label lacks arm64 slice ($bin_archs)" >&2
      exit 1
    fi
    if echo "$bin_archs" | grep -Eq '\b(x86_64|i386)\b'; then
      echo "FAIL: Binary $label contains simulator slice ($bin_archs)" >&2
      exit 1
    fi
  fi

  local deps
  deps="$(otool -L "$bin" | tail -n +2 | awk '{print $1}')"
  while IFS= read -r dep; do
    [[ -z "$dep" ]] && continue
    case "$dep" in
      @rpath/*)
        local rel="${dep#@rpath/}"
        if [[ ! -e "$FRAMEWORKS_DIR/$rel" ]]; then
          echo "FAIL: Unresolved @rpath dependency in $label: $dep (missing $FRAMEWORKS_DIR/$rel)" >&2
          exit 1
        fi
        ;;
      @executable_path/*)
        local rel="${dep#@executable_path/}"
        if [[ ! -e "$APP_DIR/$rel" ]]; then
          echo "FAIL: Unresolved @executable_path dependency in $label: $dep (missing $APP_DIR/$rel)" >&2
          exit 1
        fi
        ;;
      /Users/*|/opt/homebrew/*|*iphonesimulator*|*iPhoneSimulator*)
        echo "FAIL: Invalid host/simulator dylib reference in $label: $dep" >&2
        exit 1
        ;;
    esac
  done <<< "$deps"
}

check_macho_refs "$EXEC_PATH" "$EXEC_NAME"

if [[ -d "$FRAMEWORKS_DIR" ]]; then
  while IFS= read -r -d '' fw_dir; do
    fw_name="$(basename "$fw_dir" .framework)"
    fw_bin="$fw_dir/$fw_name"
    if [[ -f "$fw_bin" ]]; then
      check_macho_refs "$fw_bin" "Frameworks/$(basename "$fw_dir")/$fw_name"
    fi
  done < <(find "$FRAMEWORKS_DIR" -maxdepth 1 -name '*.framework' -type d -print0)

  while IFS= read -r -d '' dylib_file; do
    check_macho_refs "$dylib_file" "Frameworks/$(basename "$dylib_file")"
  done < <(find "$FRAMEWORKS_DIR" -maxdepth 1 -name '*.dylib' -type f -print0)
fi

echo "==> SUCCESS: All iOS IPA verification checks passed."
