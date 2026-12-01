import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  resolvePerceptionReadiness,
  normalizePerceptionCapabilities,
  saveReportFileViaBridge,
  capturePhotoFromCameraViaBridge,
  mapNativeLandmarksToContract,
} from '../../services/nativePerceptionBridge.ts';
import {
  EDGEFACE_XS_MANIFEST,
} from '../../lab/adapters/recognizers/EdgeFaceEmbedder.ts';
import {
  CANONICAL_MODEL_ARTIFACTS,
} from '../contracts.ts';

test('Phase 1 — Shared Perception Bridge & Contracts', async (t) => {
  await t.test('[1] Canonical ONNX artifact manifests match actual bundled .onnx byte sizes and SHA-256 checksums', () => {
    const modelsDir = path.resolve(process.cwd(), 'src/lab/models');
    const yunetBytes = fs.readFileSync(path.join(modelsDir, 'yunet_2023mar.onnx'));
    const edgeBytes = fs.readFileSync(path.join(modelsDir, 'edgeface_xs.onnx'));

    const yunetSha = crypto.createHash('sha256').update(yunetBytes).digest('hex');
    const edgeSha = crypto.createHash('sha256').update(edgeBytes).digest('hex');

    assert.equal(EDGEFACE_XS_MANIFEST.fileSizeBytes, edgeBytes.length);
    assert.equal(EDGEFACE_XS_MANIFEST.fileChecksumSha256, edgeSha);
    assert.equal(CANONICAL_MODEL_ARTIFACTS.yunet.fileSizeBytes, yunetBytes.length);
    assert.equal(CANONICAL_MODEL_ARTIFACTS.yunet.sha256, yunetSha);
    assert.equal(CANONICAL_MODEL_ARTIFACTS.edgefaceXs.fileSizeBytes, edgeBytes.length);
    assert.equal(CANONICAL_MODEL_ARTIFACTS.edgefaceXs.sha256, edgeSha);
  });

  await t.test('[2] resolvePerceptionReadiness evaluates Android and iOS runtime states without fake readiness', () => {
    const androidReady = resolvePerceptionReadiness({
      platform: 'android',
      directPerceptionModule: { initialize: async () => ({}), detectFromCamera: async () => ({}) },
      klasioPerceptionModule: null,
    });
    assert.equal(androidReady.ready, true);
    assert.equal(androidReady.backend, 'direct_perception_view_tag');

    const androidMissing = resolvePerceptionReadiness({
      platform: 'android',
      directPerceptionModule: null,
      klasioPerceptionModule: null,
    });
    assert.equal(androidMissing.ready, false);
    assert.equal(androidMissing.missingReason, 'NATIVE_MODULE_MISSING');
    assert.equal(androidMissing.codeText, 'NativeModules.DirectPerception is missing.');

    const iosMissing = resolvePerceptionReadiness({
      platform: 'ios',
      directPerceptionModule: null,
      klasioPerceptionModule: null,
    });
    assert.equal(iosMissing.ready, false);
    assert.equal(iosMissing.backend, 'unavailable');
    assert.equal(iosMissing.missingReason, 'NATIVE_MODULE_MISSING');

    const iosReady = resolvePerceptionReadiness({
      platform: 'ios',
      directPerceptionModule: null,
      klasioPerceptionModule: {
        getCapabilitiesSync: () => ({
          platform: 'ios',
          backend: 'klasio_perception_frame_processor',
          moduleAvailable: true,
          ready: true,
          frameProcessorAvailable: true,
          executionProviders: ['CPUExecutionProvider'],
          supportsBatchEmbedding: true,
          supportsFrameHandleCache: true,
          supportsFileReportExport: true,
          trueDepth: {
            supported: false,
            availableForFrontCamera: false,
            active: false,
            arKitFaceTrackingSupported: false,
            depthDataOutputSupported: false,
            depthDataFormatsCount: 0,
            rgbFallbackReason: 'Device hardware lacks builtInTrueDepthCamera',
          },
          models: {
            detector: {
              modelName: 'YuNet',
              modelVersion: '2023mar',
              sha256: CANONICAL_MODEL_ARTIFACTS.yunet.sha256,
              fileSizeBytes: CANONICAL_MODEL_ARTIFACTS.yunet.fileSizeBytes,
              executionProvider: 'CPUExecutionProvider',
              verified: true,
            },
            recognizer: {
              modelName: 'EdgeFace-XS',
              modelVersion: 'gamma_0.6',
              sha256: CANONICAL_MODEL_ARTIFACTS.edgefaceXs.sha256,
              fileSizeBytes: CANONICAL_MODEL_ARTIFACTS.edgefaceXs.fileSizeBytes,
              executionProvider: 'CPUExecutionProvider',
              verified: true,
            },
          },
        }),
      },
    });
    assert.equal(iosReady.ready, true);
    assert.equal(iosReady.backend, 'klasio_perception_frame_processor');
  });

  await t.test('[3] resolvePerceptionReadiness reports native model verification errors on iOS', () => {
    const brokenModels = resolvePerceptionReadiness({
      platform: 'ios',
      directPerceptionModule: null,
      klasioPerceptionModule: {
        getCapabilitiesSync: () => ({
          platform: 'ios',
          backend: 'klasio_perception_frame_processor',
          moduleAvailable: true,
          ready: false,
          frameProcessorAvailable: false,
          executionProviders: ['CPUExecutionProvider'],
          supportsBatchEmbedding: true,
          supportsFrameHandleCache: true,
          supportsFileReportExport: true,
          reason: 'MODEL_CHECKSUM_MISMATCH: yunet_2023mar.onnx SHA-256 mismatch',
          trueDepth: {
            supported: false,
            availableForFrontCamera: false,
            active: false,
            arKitFaceTrackingSupported: false,
            depthDataOutputSupported: false,
            depthDataFormatsCount: 0,
          },
          models: {},
        }),
      },
    });
    assert.equal(brokenModels.ready, false);
    assert.equal(brokenModels.missingReason, 'MODEL_CHECKSUM_MISMATCH');
  });

  await t.test('[4] normalizePerceptionCapabilities never fabricates TrueDepth or native support', () => {
    const emptyCaps = normalizePerceptionCapabilities('ios', null);
    assert.equal(emptyCaps.ready, false);
    assert.equal(emptyCaps.moduleAvailable, false);
    assert.equal(emptyCaps.trueDepth.supported, false);
    assert.equal(emptyCaps.backend, 'unavailable');
  });

  await t.test('[5] saveReportFileViaBridge rejects instead of returning mock:// when native export is unavailable', async () => {
    await assert.rejects(
      async () =>
        await saveReportFileViaBridge('attendance.csv', 'id,name\n1,A', 'text/csv', {
          platform: 'ios',
          directPerceptionModule: null,
          klasioPerceptionModule: null,
        }),
      /unavailable/i
    );

    const iosSaved = await saveReportFileViaBridge('attendance.csv', 'id,name\n1,A', 'text/csv', {
      platform: 'ios',
      directPerceptionModule: null,
      klasioPerceptionModule: {
        saveReportFile: async (name, content, mime) => `file:///var/mobile/Documents/Klasio/${name}`,
      },
    });
    assert.equal(iosSaved, 'file:///var/mobile/Documents/Klasio/attendance.csv');
  });

  await t.test('[6] capturePhotoFromCameraViaBridge delegates to Android DirectPerception or iOS KlasioPerception without viewTag dependency on iOS', async () => {
    let androidReceivedTag = null;
    const androidPhoto = await capturePhotoFromCameraViaBridge(42, {
      platform: 'android',
      directPerceptionModule: {
        capturePhotoFromCamera: async (tag) => {
          androidReceivedTag = tag;
          return { success: true, base64: 'AAA=', width: 320, height: 320, sizeBytes: 100 };
        },
      },
      klasioPerceptionModule: null,
    });
    assert.equal(androidReceivedTag, 42);
    assert.equal(androidPhoto.success, true);

    const iosPhoto = await capturePhotoFromCameraViaBridge(0, {
      platform: 'ios',
      directPerceptionModule: null,
      klasioPerceptionModule: {
        captureLatestFramePhoto: async () => ({
          success: true,
          base64: 'BBB=',
          width: 480,
          height: 480,
          sizeBytes: 256,
        }),
      },
    });
    assert.equal(iosPhoto.base64, 'BBB=');
    assert.equal(iosPhoto.width, 480);
  });

  await t.test('[7] mapNativeLandmarksToContract preserves anatomical naming convention without silent inversion', () => {
    // Raw YuNet/DirectPerception spatial points: imageLeftEye=(0.35,0.40), imageRightEye=(0.65,0.40)
    const mappedFromKotlinAnatomical = mapNativeLandmarksToContract(
      {
        rightEye: { x: 0.35, y: 0.40 },
        leftEye: { x: 0.65, y: 0.40 },
        noseTip: { x: 0.50, y: 0.55 },
        rightMouth: { x: 0.38, y: 0.72 },
        leftMouth: { x: 0.62, y: 0.72 },
      },
      'anatomical_klasio_kotlin'
    );
    assert.deepEqual(mappedFromKotlinAnatomical, {
      rightEye: { x: 0.35, y: 0.40 },
      leftEye: { x: 0.65, y: 0.40 },
      noseTip: { x: 0.50, y: 0.55 },
      mouthRight: { x: 0.38, y: 0.72 },
      mouthLeft: { x: 0.62, y: 0.72 },
    });

    // iOS native plugin can directly supply standard contract keys
    const mappedFromContract = mapNativeLandmarksToContract(
      {
        rightEye: { x: 0.35, y: 0.40 },
        leftEye: { x: 0.65, y: 0.40 },
        noseTip: { x: 0.50, y: 0.55 },
        mouthRight: { x: 0.38, y: 0.72 },
        mouthLeft: { x: 0.62, y: 0.72 },
      },
      'anatomical_klasio_kotlin'
    );
    assert.equal(mappedFromContract.mouthRight.x, 0.38);
    assert.equal(mappedFromContract.mouthLeft.x, 0.62);
  });
});
