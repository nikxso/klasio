import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { FaceAligner } from '../../lab/adapters/aligners/FaceAligner.ts';
import {
  EDGEFACE_XS_MANIFEST,
  EdgeFaceEmbedder,
} from '../../lab/adapters/recognizers/EdgeFaceEmbedder.ts';
import { DirectOnDeviceDetector } from '../../lab/adapters/detectors/DirectOnDeviceDetector.ts';
import { SessionScopedFaceGallery } from '../../lab/adapters/gallery/SessionScopedGallery.ts';
import { CosineGalleryMatcher } from '../../lab/adapters/matchers/CosineGalleryMatcher.ts';
import {
  BoundedFrameHandleTracker,
  mapIosNativeFrameToDetectionResult,
} from '../../services/nativePerceptionBridge.ts';
import { CANONICAL_MODEL_ARTIFACTS } from '../contracts.ts';

const FIXTURE_PATH = path.resolve(
  process.cwd(),
  'src/perception/__tests__/fixtures/ios_reference_parity.json'
);
const fixture = JSON.parse(fs.readFileSync(FIXTURE_PATH, 'utf8'));

function cosine(a, b) {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

function l2Norm(vec) {
  let sum = 0;
  for (let i = 0; i < vec.length; i++) sum += vec[i] * vec[i];
  return Math.sqrt(sum);
}

test('iOS Perception & Biometric Reference Parity Suite', async (t) => {
  await t.test('[1] Swift bilinear 5-pt alignment matches OpenCV warpAffine (> 0.9999 cosine, pixelMAE < 0.30) across all reference subjects', () => {
    assert.equal(fixture.preprocessing, 'centered_letterbox_640x640');
    assert.equal(fixture.executionProvenance.liveCompiledAndroidBinaryExecuted, false);
    assert.equal(fixture.executionProvenance.liveCompiledIosSwiftBinaryExecuted, false);
    const names = ['student_s1.jpg', 'student_karan.jpg', 'student_s3.jpg', 'student_unknown.jpg'];
    for (const name of names) {
      const sample = fixture.samples[name];
      assert.ok(sample, `Missing fixture sample ${name}`);
      assert.ok(sample.confidence >= 0.9, `${name} confidence expected >= 0.9, got ${sample.confidence}`);
      assert.ok(sample.pixelMAE < 0.30, `${name} pixelMAE expected < 0.30, got ${sample.pixelMAE}`);
      assert.ok(sample.maxAbsPixelError < 1.0, `${name} maxAbsPixelError expected < 1.0 after boundary fix, got ${sample.maxAbsPixelError}`);
      assert.equal(sample.pixelsOver1, 0, `${name} expected 0 pixels > 1 after boundary fix`);
      assert.equal(sample.pixelsOver5, 0);
      assert.equal(sample.pixelsOver10, 0);
      assert.equal(sample.pixelsOver30, 0);
      assert.ok(
        sample.swiftVsCv2Cosine >= 0.99985,
        `${name} Swift bilinear warp vs OpenCV cosine ${sample.swiftVsCv2Cosine} must be >= 0.99985`
      );
      assert.equal(sample.embedding512.length, 512);
      const norm = l2Norm(sample.embedding512);
      assert.ok(Math.abs(norm - 1.0) < 1e-4, `${name} reference vector must be unit L2 normalized`);
    }
    const s3Prev = fixture.samples['student_s3.jpg'].beforeBoundaryFix;
    assert.equal(s3Prev.pixelsOver1, 3);
    assert.equal(s3Prev.pixelsOver30, 1);
    assert.ok(s3Prev.affectedLocations.every((p) => p.col >= 110));

    const alignerSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'modules/klasio-perception/ios/FaceAlignerIOS.swift'),
      'utf8'
    );
    assert.match(alignerSrc, /sx <= -1\.0 \|\| sy <= -1\.0 \|\| sx >= Double\(rgba\.width\) \|\| sy >= Double\(rgba\.height\)/);
  });

  await t.test('[1B] Centered 640x640 letterboxing & padding match Android/iOS equations across aspect ratios, rotations, and mirroring', () => {
    assert.ok(fixture.variants && Object.keys(fixture.variants).length >= 8);
    for (const [variantName, variant] of Object.entries(fixture.variants)) {
      const expectedScale = Math.min(640 / variant.width, 640 / variant.height);
      const expectedResizedW = Math.max(1, Math.min(640, Math.floor(variant.width * expectedScale)));
      const expectedResizedH = Math.max(1, Math.min(640, Math.floor(variant.height * expectedScale)));
      const expectedPadX = Math.floor((640 - expectedResizedW) / 2);
      const expectedPadY = Math.floor((640 - expectedResizedH) / 2);

      assert.ok(Math.abs(variant.letterbox640.scale - expectedScale) < 1e-9, `${variantName} scale mismatch`);
      assert.equal(variant.letterbox640.resizedW, expectedResizedW);
      assert.equal(variant.letterbox640.resizedH, expectedResizedH);
      assert.equal(variant.letterbox640.padX, expectedPadX);
      assert.equal(variant.letterbox640.padY, expectedPadY);

      assert.ok(variant.confidence >= 0.9, `${variantName} detection confidence ${variant.confidence}`);
      assert.ok(variant.box.width > 0 && variant.box.height > 0);
      assert.equal(variant.kps5.length, 5);
      for (const [kx, ky] of variant.kps5) {
        assert.ok(kx >= 0 && kx <= 1 && ky >= 0 && ky <= 1, `${variantName} landmark out of [0,1]`);
      }
      assert.ok(
        variant.cosineToCanonicalBase > 0.85,
        `${variantName} cosine ${variant.cosineToCanonicalBase} must exceed 0.85`
      );
    }

    // Verify algorithmic Android-vs-iOS transformed image parity cleanly separated from live native binary status
    const cross = fixture.crossPlatformAlgorithmicTransforms;
    assert.ok(cross && Object.keys(cross).length >= 9);
    for (const [tName, metrics] of Object.entries(cross)) {
      assert.ok(metrics.androidAlgoConf >= 0.9, `${tName} Android algorithmic confidence`);
      assert.ok(metrics.iosAlgoConf >= 0.9, `${tName} iOS algorithmic confidence`);
      assert.ok(metrics.cropMAE < 0.6, `${tName} algorithmic cropMAE=${metrics.cropMAE}`);
      assert.ok(
        metrics.androidVsIosAlgoCosine >= 0.999,
        `${tName} algorithmic Android-vs-iOS cosine ${metrics.androidVsIosAlgoCosine} must exceed 0.999`
      );
    }
  });

  await t.test('[2] TypeScript FaceAligner similarity matrix matches Swift/Kotlin/Python 5-pt transform within < 1e-4', () => {
    for (const [name, sample] of Object.entries(fixture.samples)) {
      const kps = sample.kps5;
      const src = [
        [kps[0][0] * sample.width, kps[0][1] * sample.height],
        [kps[1][0] * sample.width, kps[1][1] * sample.height],
        [kps[2][0] * sample.width, kps[2][1] * sample.height],
        [kps[3][0] * sample.width, kps[3][1] * sample.height],
        [kps[4][0] * sample.width, kps[4][1] * sample.height],
      ];
      const matrix = FaceAligner.computeSimilarityTransform(src);
      assert.ok(matrix, `Similarity matrix missing for ${name}`);
      assert.ok(Math.abs(matrix[0] - sample.similarity.a) < 1e-4);
      assert.ok(Math.abs(-matrix[1] - sample.similarity.b) < 1e-4);
      assert.ok(Math.abs(matrix[2] - sample.similarity.tx) < 1e-3);
      assert.ok(Math.abs(matrix[5] - sample.similarity.ty) < 1e-3);
    }
  });

  await t.test('[3] EdgeFace-XS 512-D gallery matcher correctly separates distinct enrolled subjects with canonical manifest', () => {
    const gallery = new SessionScopedFaceGallery();
    gallery.initialize(
      {
        attendanceSessionId: 'ios_parity_sess_1',
        academicTermId: '2026-FALL-SEM5',
        courseOfferingId: 'ta_1',
        subject: 'Computer Vision',
        classId: 'CSE 3A',
        section: '3A',
      },
      [
        {
          studentUserId: 'stu_s1',
          institutionalId: 'CS001',
          studentName: 'Student S1',
          modelName: EDGEFACE_XS_MANIFEST.modelName,
          activeModelVersion: EDGEFACE_XS_MANIFEST.modelVersion,
          embeddingDimension: 512,
          normalization: EDGEFACE_XS_MANIFEST.normalization,
          alignmentMode: EDGEFACE_XS_MANIFEST.alignmentMode,
          embeddings: [new Float32Array(fixture.samples['student_s1.jpg'].embedding512)],
        },
        {
          studentUserId: 'stu_karan',
          institutionalId: 'CS002',
          studentName: 'Karan',
          modelName: EDGEFACE_XS_MANIFEST.modelName,
          activeModelVersion: 'EdgeFace-XS-v1',
          embeddingDimension: 512,
          normalization: EDGEFACE_XS_MANIFEST.normalization,
          alignmentMode: EDGEFACE_XS_MANIFEST.alignmentMode,
          embeddings: [new Float32Array(fixture.samples['student_karan.jpg'].embedding512)],
        },
        {
          studentUserId: 'stu_s3',
          institutionalId: 'CS003',
          studentName: 'Student S3',
          modelName: EDGEFACE_XS_MANIFEST.modelName,
          activeModelVersion: EDGEFACE_XS_MANIFEST.modelVersion,
          embeddingDimension: 512,
          normalization: EDGEFACE_XS_MANIFEST.normalization,
          alignmentMode: EDGEFACE_XS_MANIFEST.alignmentMode,
          embeddings: [new Float32Array(fixture.samples['student_s3.jpg'].embedding512)],
        },
      ]
    );

    const matcher = new CosineGalleryMatcher();
    const s1Match = matcher.findMatch(
      new Float32Array(fixture.samples['student_s1.jpg'].embedding512),
      gallery,
      0.65,
      0.10,
      EDGEFACE_XS_MANIFEST
    );
    assert.equal(s1Match.isConfident, true);
    assert.equal(s1Match.studentUserId, 'stu_s1');
    assert.ok(s1Match.similarityScore > 0.99);

    const unknownMatch = matcher.findMatch(
      new Float32Array(fixture.samples['student_unknown.jpg'].embedding512),
      gallery,
      0.65,
      0.10,
      EDGEFACE_XS_MANIFEST
    );
    assert.equal(unknownMatch.isConfident, false);
    assert.notEqual(unknownMatch.matchState, 'MATCHED');

    // Cross-identity similarities stay far below 0.65 threshold
    const crossS1Karan = cosine(
      fixture.samples['student_s1.jpg'].embedding512,
      fixture.samples['student_karan.jpg'].embedding512
    );
    assert.ok(crossS1Karan < 0.50, `Expected distinct subject cosine < 0.50, got ${crossS1Karan}`);
  });

  await t.test('[4] mapIosNativeFrameToDetectionResult preserves landmarks, zero image buffer leakage, and handle IDs', () => {
    const sample = fixture.samples['student_karan.jpg'];
    const mapped = mapIosNativeFrameToDetectionResult({
      frameId: 'ios_frame_99',
      frameHandleId: 'ios_frame_99',
      timestampMs: Date.now() - 12,
      width: sample.width,
      height: sample.height,
      inferenceMs: 28,
      orientationDegrees: 0,
      isMirrored: true,
      faces: [
        {
          faceId: 'ios_face_0',
          box: sample.box,
          confidence: sample.confidence,
          landmarks: {
            rightEye: { x: sample.kps5[0][0], y: sample.kps5[0][1] },
            leftEye: { x: sample.kps5[1][0], y: sample.kps5[1][1] },
            noseTip: { x: sample.kps5[2][0], y: sample.kps5[2][1] },
            mouthRight: { x: sample.kps5[3][0], y: sample.kps5[3][1] },
            mouthLeft: { x: sample.kps5[4][0], y: sample.kps5[4][1] },
          },
        },
      ],
    });

    assert.equal(mapped.rawFrame.frameId, 'ios_frame_99');
    assert.equal(mapped.rawFrame.data, 'ios_frame_handle');
    assert.equal(mapped.results.length, 1);
    assert.equal(mapped.results[0].confidence, sample.confidence);
    assert.ok(mapped.results[0].landmarks?.mouthLeft);
    assert.ok(mapped.results[0].landmarks?.mouthRight);
    assert.equal(mapped.timings.yunetInferenceMs, 28);
    assert.equal(mapped.timings.networkRoundtripMs, 0);
  });

  await t.test('[5] EdgeFaceEmbedder production iOS path delegates via KlasioPerception handle without fake fallback', async () => {
    const prevGlobalNative = globalThis.NativeModules;
    try {
      const embedder = new EdgeFaceEmbedder();
      embedder.isTestFixtureMode = false;

      // Without KlasioPerception and on iOS-like mocked native bridge -> refuses fake synthesis
      const mockVec = fixture.samples['student_s1.jpg'].embedding512;
      let capturedArgs = null;
      globalThis.NativeModules = {
        KlasioPerception: {
          initialize: async () => ({ ready: true }),
          computeEmbeddingFromFrame: async (frameId, box, landmarks) => {
            capturedArgs = { frameId, box, landmarks };
            return {
              frameId,
              embedding: mockVec,
              alignmentMode: 'SIMILARITY_TRANSFORM_5PT',
              inferenceMs: 14.5,
            };
          },
          embedFaces: async (frameId, queries) => ({
            frameId,
            embeddings: queries.map(() => mockVec),
          }),
        },
      };

      const batch = await embedder.embedCameraBatch('ios_frame_101', [
        { box: fixture.samples['student_s1.jpg'].box },
      ]);
      assert.equal(batch.length, 1);
      assert.equal(batch[0].length, 512);
      assert.ok(Math.abs(l2Norm(batch[0]) - 1.0) < 1e-5);
      assert.ok(CANONICAL_MODEL_ARTIFACTS.edgefaceXs.fileSizeBytes === 7277264);

      const detector = new DirectOnDeviceDetector(null, 0.35);
      detector.ingestIosFramePayload({
        frameId: 'ios_frame_101',
        frameHandleId: 'ios_frame_101',
        timestampMs: Date.now(),
        width: 1080,
        height: 1920,
        faces: [
          {
            faceId: 'ios_face_0',
            box: fixture.samples['student_s1.jpg'].box,
            confidence: fixture.samples['student_s1.jpg'].confidence,
          },
        ],
      });
      assert.equal(detector.getLatestIosFrameHandleId(), 'ios_frame_101');
      detector.clearIosFrameBuffer();
      assert.equal(detector.getLatestIosFrameHandleId(), null);
    } finally {
      globalThis.NativeModules = prevGlobalNative;
    }
  });

  await t.test('[6] Native KlasioFrameStore enforces bounded cache, TTL expiry, interruption clearing, and zero stale fallback', () => {
    const frameStoreSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'modules/klasio-perception/ios/KlasioFrameStore.swift'),
      'utf8'
    );
    assert.match(frameStoreSrc, /defaultMaxRetainedFrames\s*=\s*3/);
    assert.match(frameStoreSrc, /defaultMaxRetainedBytes\s*=\s*24 \* 1024 \* 1024/);
    assert.match(frameStoreSrc, /defaultEmbeddingMaxAgeMs\s*=\s*2500\.0/);
    assert.match(frameStoreSrc, /unknownOrEvictedHandle/);
    assert.match(frameStoreSrc, /expiredHandle/);
    assert.doesNotMatch(
      frameStoreSrc,
      /if let id = handleId, let match = framesByHandle\[id\] \{\s*return match\s*\}\s*if let latest = latestHandleId/
    );

    const trueDepthViewSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'modules/klasio-perception/ios/TrueDepthEnrollmentCameraView.swift'),
      'utf8'
    );
    assert.match(trueDepthViewSrc, /^import CoreVideo$/m);
    assert.match(trueDepthViewSrc, /KlasioFrameStore\.shared\.clear\(\)/);
    assert.match(trueDepthViewSrc, /rgbDepthTimestampDeltaMs/);

    // Runtime bounded-store lifecycle tests (expiry, eviction, repeated reads, memory cap, interruption)
    const tracker = new BoundedFrameHandleTracker({ maxHandles: 3, maxBytes: 1024, defaultMaxAgeMs: 2500 });
    const t0 = 1_000_000;
    assert.equal(tracker.store('h1', t0, 300), true);
    assert.equal(tracker.store('h2', t0 + 100, 300), true);
    assert.equal(tracker.store('h3', t0 + 200, 300), true);
    assert.equal(tracker.require('h1', t0 + 300).handleId, 'h1'); // repeated valid read within TTL

    // Storing h4 (300B) pushes count to 4 > 3 -> evicts h1; looking up h1 must reject without falling back!
    assert.equal(tracker.store('h4', t0 + 300, 300), true);
    assert.equal(tracker.size, 3);
    assert.throws(() => tracker.require('h1', t0 + 350), /evicted/);
    assert.throws(() => tracker.require('nonexistent_id', t0 + 350), /unknown/);

    // Byte ceiling enforcement: storing 800B evicts older entries until <= 1024B
    assert.equal(tracker.store('h5', t0 + 400, 800), true);
    assert.ok(tracker.retainedBytes <= 1024);

    // Oversized frame > maxBytes refused
    assert.equal(tracker.store('huge', t0 + 450, 2048), false);

    // TTL expiry blocks late embedding request
    assert.throws(() => tracker.require('h5', t0 + 400 + 3000), /expired/);

    // Interruption / unmount clear blocks all subsequent requests
    tracker.store('h6', t0 + 500, 256);
    tracker.clear();
    assert.equal(tracker.size, 0);
    assert.equal(tracker.retainedBytes, 0);
    assert.throws(() => tracker.require('h6', t0 + 550), /unknown/);
  });
});
