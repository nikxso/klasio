import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import {
  evaluateTrueDepthEnrollmentGate,
  normalizeTrueDepthSignals,
  probeTrueDepthCapabilitiesSync,
  resolveSingleCameraOwner,
  shouldUseTrueDepthCameraSession,
} from '../../services/trueDepthService.ts';

const require = createRequire(import.meta.url);
const babel = require('@babel/core');
const withDirectPerception = require('../../../plugins/withDirectPerception.js');

test('Phase 6 — TrueDepth Policy, Babel Worklets & Expo Config Plugin Suite', async (t) => {
  await t.test('[1] TrueDepth capability probe never fabricates hardware support on Android or Simulator/non-TrueDepth iPhone', () => {
    const androidCaps = probeTrueDepthCapabilitiesSync({
      platform: 'android',
      klasioModule: {
        getTrueDepthCapabilitiesSync: () => ({ supported: true }),
      },
    });
    assert.equal(androidCaps.supported, false);
    assert.ok(androidCaps.rgbFallbackReason);

    const iosNoModule = probeTrueDepthCapabilitiesSync({
      platform: 'ios',
      klasioModule: null,
    });
    assert.equal(iosNoModule.supported, false);
    assert.match(iosNoModule.rgbFallbackReason || '', /unavailable/i);

    const iosSimulatorCaps = probeTrueDepthCapabilitiesSync({
      platform: 'ios',
      klasioModule: {
        getTrueDepthCapabilitiesSync: () => ({
          supported: false,
          availableForFrontCamera: false,
          active: false,
          arKitFaceTrackingSupported: false,
          depthDataOutputSupported: false,
          depthDataFormatsCount: 0,
          rgbFallbackReason: 'iOS Simulator does not expose TrueDepth camera hardware',
        }),
      },
    });
    assert.equal(iosSimulatorCaps.supported, false);
    assert.match(iosSimulatorCaps.rgbFallbackReason || '', /Simulator/);

    const iosHardwareCaps = probeTrueDepthCapabilitiesSync({
      platform: 'ios',
      klasioModule: {
        getTrueDepthCapabilitiesSync: () => ({
          supported: true,
          availableForFrontCamera: true,
          active: false,
          arKitFaceTrackingSupported: true,
          depthDataOutputSupported: true,
          depthDataFormatsCount: 4,
        }),
      },
    });
    assert.equal(iosHardwareCaps.supported, true);
    assert.equal(iosHardwareCaps.depthDataFormatsCount, 4);
  });

  await t.test('[2] TrueDepth is enabled ONLY for iOS front-camera enrollment/verify when hardware permits and falls back cleanly on runtime error', () => {
    const capsSupported = {
      supported: true,
      availableForFrontCamera: true,
      active: false,
      arKitFaceTrackingSupported: true,
      depthDataOutputSupported: true,
      depthDataFormatsCount: 4,
    };

    assert.equal(
      shouldUseTrueDepthCameraSession({
        platform: 'ios',
        cameraFacing: 'front',
        isEnrollmentOrVerify: true,
        trueDepthCaps: capsSupported,
      }),
      true
    );

    // Classroom rear-camera scan must ALWAYS stay on VisionCamera RGB
    assert.equal(
      shouldUseTrueDepthCameraSession({
        platform: 'ios',
        cameraFacing: 'back',
        isEnrollmentOrVerify: true,
        trueDepthCaps: capsSupported,
      }),
      false
    );

    // Classroom multi-face mode never uses TrueDepth
    assert.equal(
      shouldUseTrueDepthCameraSession({
        platform: 'ios',
        cameraFacing: 'front',
        isEnrollmentOrVerify: false,
        trueDepthCaps: capsSupported,
      }),
      false
    );

    // Runtime fallback cleanly switches back to RGB
    assert.equal(
      shouldUseTrueDepthCameraSession({
        platform: 'ios',
        cameraFacing: 'front',
        isEnrollmentOrVerify: true,
        trueDepthCaps: capsSupported,
        runtimeFallbackTriggered: true,
      }),
      false
    );

    // Strict mutual exclusion of physical AVCaptureSession owners
    assert.equal(
      resolveSingleCameraOwner({ sessionActive: true, hasPermission: true, useTrueDepth: true }),
      'truedepth_native_view'
    );
    assert.equal(
      resolveSingleCameraOwner({ sessionActive: true, hasPermission: true, useTrueDepth: false }),
      'vision_camera'
    );
    assert.equal(
      resolveSingleCameraOwner({ sessionActive: false, hasPermission: true, useTrueDepth: true }),
      'none'
    );
  });

  await t.test('[3] normalizeTrueDepthSignals and evaluateTrueDepthEnrollmentGate consume depth range/sync without blocking RGB fallback', () => {
    const ready = normalizeTrueDepthSignals({
      hasDepth: true,
      rgbDepthTimestampDeltaMs: 8.5,
      depthValidRatio: 0.88,
      faceDistanceCm: 44.5,
      distanceInRange: true,
      yawDegrees: 2.1,
      rollDegrees: -1.3,
      frontalPoseOk: true,
      depthConsistencyOk: true,
      guidanceCode: 'READY',
      guidanceMessage: 'TrueDepth ready (45 cm)',
    });
    assert.equal(ready?.guidanceCode, 'READY');
    assert.equal(ready?.faceDistanceCm, 44.5);
    assert.equal(ready?.rgbDepthTimestampDeltaMs, 8.5);
    assert.deepEqual(evaluateTrueDepthEnrollmentGate(ready), {
      allowCapture: true,
      usedDepth: true,
    });

    const tooClose = normalizeTrueDepthSignals({
      hasDepth: true,
      rgbDepthTimestampDeltaMs: 5.0,
      depthValidRatio: 0.75,
      faceDistanceCm: 19,
      distanceInRange: false,
      depthConsistencyOk: true,
      guidanceCode: 'TOO_CLOSE',
      guidanceMessage: 'Move slightly back (19 cm)',
    });
    assert.equal(tooClose?.guidanceCode, 'TOO_CLOSE');
    const closeGate = evaluateTrueDepthEnrollmentGate(tooClose);
    assert.equal(closeGate.allowCapture, false);
    assert.equal(closeGate.usedDepth, true);
    assert.equal(closeGate.guidanceState, 'MOVE_AWAY');

    const tooFar = normalizeTrueDepthSignals({
      hasDepth: true,
      rgbDepthTimestampDeltaMs: 5.0,
      depthValidRatio: 0.75,
      faceDistanceCm: 92,
      distanceInRange: false,
      depthConsistencyOk: true,
      guidanceCode: 'TOO_FAR',
      guidanceMessage: 'Move slightly closer (92 cm)',
    });
    const farGate = evaluateTrueDepthEnrollmentGate(tooFar);
    assert.equal(farGate.allowCapture, false);
    assert.equal(farGate.guidanceState, 'MOVE_CLOSER');

    // Stale RGB/depth timestamp pair (>50ms) bypasses depth gating and preserves RGB flow
    const staleDepth = normalizeTrueDepthSignals({
      hasDepth: true,
      rgbDepthTimestampDeltaMs: 120.0,
      depthValidRatio: 0.85,
      faceDistanceCm: 19,
      distanceInRange: false,
      depthConsistencyOk: true,
      guidanceCode: 'TOO_CLOSE',
      guidanceMessage: 'Move slightly back',
    });
    assert.deepEqual(evaluateTrueDepthEnrollmentGate(staleDepth), {
      allowCapture: true,
      usedDepth: false,
    });

    // Missing depth falls back seamlessly to RGB (including null signals, hasDepth:false, null distance, low valid ratio, NO_DEPTH guidance)
    assert.deepEqual(evaluateTrueDepthEnrollmentGate(null), {
      allowCapture: true,
      usedDepth: false,
    });

    const noDepth = normalizeTrueDepthSignals({
      hasDepth: false,
      depthValidRatio: 0.0,
      guidanceCode: 'NO_DEPTH',
      guidanceMessage: 'RGB fallback',
    });
    assert.deepEqual(evaluateTrueDepthEnrollmentGate(noDepth), {
      allowCapture: true,
      usedDepth: false,
    });

    const partialMissingDistance = normalizeTrueDepthSignals({
      hasDepth: true,
      rgbDepthTimestampDeltaMs: 12.0,
      depthValidRatio: 0.65,
      faceDistanceCm: null,
      distanceInRange: false,
      depthConsistencyOk: false,
      guidanceCode: 'NO_DEPTH',
      guidanceMessage: 'Depth distance unavailable',
    });
    assert.deepEqual(evaluateTrueDepthEnrollmentGate(partialMissingDistance), {
      allowCapture: true,
      usedDepth: false,
    });

    const insufficientValidRatio = normalizeTrueDepthSignals({
      hasDepth: true,
      rgbDepthTimestampDeltaMs: 10.0,
      depthValidRatio: 0.30,
      faceDistanceCm: 18,
      distanceInRange: false,
      depthConsistencyOk: false,
      guidanceCode: 'TOO_CLOSE',
      guidanceMessage: 'Depth partial occlusion',
    });
    assert.deepEqual(evaluateTrueDepthEnrollmentGate(insufficientValidRatio), {
      allowCapture: true,
      usedDepth: false,
    });

    // Stale JS signal age (> 1500ms) or tighter custom sync threshold bypasses TrueDepth gate
    assert.deepEqual(evaluateTrueDepthEnrollmentGate(tooClose, 50.0, 2000.0, 1500.0), {
      allowCapture: true,
      usedDepth: false,
    });
    const customTightDelta = normalizeTrueDepthSignals({
      ...tooClose,
      rgbDepthTimestampDeltaMs: 30.0,
    });
    assert.deepEqual(evaluateTrueDepthEnrollmentGate(customTightDelta, 25.0), {
      allowCapture: true,
      usedDepth: false,
    });

    // Valid depth with failed depthConsistencyOk blocks current capture
    const inconsistentDepth = normalizeTrueDepthSignals({
      hasDepth: true,
      rgbDepthTimestampDeltaMs: 8.0,
      depthValidRatio: 0.80,
      faceDistanceCm: 45,
      distanceInRange: true,
      depthConsistencyOk: false,
      guidanceCode: 'TURN_CENTER',
      guidanceMessage: 'Hold steady for TrueDepth capture',
    });
    const badConsistencyGate = evaluateTrueDepthEnrollmentGate(inconsistentDepth);
    assert.equal(badConsistencyGate.allowCapture, false);
    assert.equal(badConsistencyGate.usedDepth, true);

    // Unsupported/Simulator hardware & runtime session recovery into RGB without app restart
    assert.equal(
      shouldUseTrueDepthCameraSession({
        platform: 'ios',
        cameraFacing: 'front',
        isEnrollmentOrVerify: true,
        trueDepthCaps: {
          supported: false,
          availableForFrontCamera: false,
          active: false,
          arKitFaceTrackingSupported: false,
          depthDataOutputSupported: false,
          depthDataFormatsCount: 0,
          rgbFallbackReason: 'iOS Simulator does not expose TrueDepth camera hardware',
        },
      }),
      false
    );
    const enrollmentHookSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/hooks/useFaceEnrollment.ts'),
      'utf8'
    );
    assert.match(enrollmentHookSrc, /useTrueDepthRef\.current = false/);
    assert.match(enrollmentHookSrc, /setTrueDepthFallbackReason\(msg\)/);
  });

  await t.test('[3B] iOS YuNet pipeline enforces static [1,3,640,640] centered letterboxing and disables non-equivalent 320 scaling', () => {
    const yunetSwift = fs.readFileSync(
      path.resolve(process.cwd(), 'modules/klasio-perception/ios/YuNetDetectorIOS.swift'),
      'utf8'
    );
    assert.match(yunetSwift, /packCenteredLetterboxBGRTensor640/);
    assert.doesNotMatch(yunetSwift, /logicalInputSize\s*<\s*modelTensorSize/);

    const hookSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/hooks/useIosPerceptionFrameProcessor.ts'),
      'utf8'
    );
    assert.match(hookSrc, /const size = 640;/);
  });

  await t.test('[4] babel-preset-expo compiles useIosPerceptionFrameProcessor worklet with react-native-worklets-core compatible metadata', () => {
    const hookPath = path.resolve(
      process.cwd(),
      'src/hooks/useIosPerceptionFrameProcessor.ts'
    );
    const source = fs.readFileSync(hookPath, 'utf8');

    const prevEnv = process.env.BABEL_ENV;
    process.env.BABEL_ENV = 'production';
    let compiled;
    try {
      compiled = babel.transformSync(source, {
        filename: hookPath,
        presets: [
          [
            require.resolve('babel-preset-expo'),
            {
              native: { disableImportExportTransform: false },
              reanimated: true,
              'react-compiler': true,
            },
          ],
        ],
        babelrc: false,
        configFile: false,
        caller: { name: 'metro', platform: 'ios', bundler: 'metro' },
      });
    } finally {
      process.env.BABEL_ENV = prevEnv;
    }

    assert.ok(compiled && compiled.code, 'Babel output must be non-empty');
    assert.match(compiled.code, /__workletHash/, 'Worklet hash must be generated for VisionCamera');
    assert.match(compiled.code, /__initData/, 'Worklet initData must be generated for worklets-core compatibility');
    assert.match(compiled.code, /__closure/, 'Worklet closure must be generated');
    assert.match(compiled.code, /klasioPerceptionFrame/, 'Frame processor plugin name must remain intact');
  });

  await t.test('[5] Generated iOS prebuild artifacts contain verified ONNX bundle resources, Info.plist permissions, and FrameProcessors flag', () => {
    const iosRoot = path.resolve(process.cwd(), 'ios');
    const podfile = fs.readFileSync(path.join(iosRoot, 'Podfile'), 'utf8');
    const infoPlist = fs.readFileSync(path.join(iosRoot, 'Klasio', 'Info.plist'), 'utf8');
    const pbxproj = fs.readFileSync(
      path.join(iosRoot, 'Klasio.xcodeproj', 'project.pbxproj'),
      'utf8'
    );

    const podfileMatches = podfile.match(/\$VCEnableFrameProcessors\s*=\s*true/g) || [];
    assert.equal(podfileMatches.length, 1, 'Podfile must define $VCEnableFrameProcessors exactly once');
    assert.match(infoPlist, /NSCameraUsageDescription/);
    assert.match(infoPlist, /UIFileSharingEnabled/);
    assert.ok(fs.existsSync(path.join(iosRoot, 'Klasio', 'yunet_2023mar.onnx')));
    assert.ok(fs.existsSync(path.join(iosRoot, 'Klasio', 'edgeface_xs.onnx')));
    const pbxLines = pbxproj.split('\n');
    const yunetLines = pbxLines.filter((l) => l.includes('yunet_2023mar.onnx'));
    const edgeLines = pbxLines.filter((l) => l.includes('edgeface_xs.onnx'));
    assert.equal(yunetLines.length, 4, 'Must not duplicate YuNet pbxproj lines across prebuilds');
    assert.equal(edgeLines.length, 4, 'Must not duplicate EdgeFace pbxproj lines across prebuilds');
    // 1 entry in PBXBuildFile + 1 entry in PBXResourcesBuildPhase = 2 resource references
    assert.equal((pbxproj.match(/yunet_2023mar\.onnx in Resources/g) || []).length, 2);
    assert.equal((pbxproj.match(/edgeface_xs\.onnx in Resources/g) || []).length, 2);
    assert.equal(typeof withDirectPerception, 'function');
  });

  await t.test('[6] SecureStore and notification alert source preserve non-Android iOS compatibility without Android-only crashes', () => {
    const secureStoreSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/storage/secureTokenStore.ts'),
      'utf8'
    );
    assert.doesNotMatch(secureStoreSrc, /ToastAndroid|DirectPerception|Platform\.OS\s*===\s*'android'/);

    const notifSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/services/notificationAlertService.ts'),
      'utf8'
    );
    assert.match(notifSrc, /Platform\.OS === 'android'/);
    assert.match(notifSrc, /listeners\.forEach/);
  });
});
