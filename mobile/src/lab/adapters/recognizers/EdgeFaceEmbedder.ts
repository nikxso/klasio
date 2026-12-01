/**
 * EdgeFace-XS Face Embedder Adapter (Step E)
 * Feature: Isolated ML Laboratory / Perception Pipeline
 *
 * Implements IFaceEmbedder & IFaceRecognizer for EdgeFace-XS (edgeface_xs.onnx).
 * Hybrid CNN-Vision Transformer edge face network (6.94 MB ONNX).
 * Extracts 5-point landmark-aligned 112x112 face crop, applies RGB (x - 127.5)/127.5
 * normalization, runs neural inference, and returns unit-normalized L2 embedding vector in R^512.
 */

import type {
  FaceCropInput,
  FaceEmbeddingResult,
  FaceEmbeddingTimings,
  FaceBoundingBox,
  FacialLandmarks,
  IFaceEmbedder,
  IFaceRecognizer,
  ModelManifest,
  RawFrame,
} from '../../../perception/contracts';
import { FaceAligner } from '../aligners/FaceAligner.ts';
import {
  getDirectPerceptionModule,
  getKlasioPerceptionModule,
  getRuntimePlatform,
} from '../../../services/nativePerceptionBridge.ts';

const IS_TEST_ENVIRONMENT =
  typeof process !== 'undefined' &&
  (process.env?.NODE_ENV === 'test' ||
   typeof (globalThis as any).jest !== 'undefined' ||
   (Array.isArray(process.argv) && process.argv.some((arg) => typeof arg === 'string' && arg.includes('test'))));

export const EDGEFACE_XS_MANIFEST: ModelManifest = {
  modelName: 'EdgeFace-XS',
  modelVersion: 'gamma_0.6',
  format: 'ONNX',
  fileChecksumSha256: '9206e2eb13a2761d7b5b76e13016d4b9acd3fa3535a9a09939f3adacd139a5ff',
  fileSizeBytes: 7277264,
  inputWidth: 112,
  inputHeight: 112,
  inputChannels: 3,
  inputColorOrder: 'RGB',
  normalization: 'MINUS_127_5_DIV_127_5',
  embeddingDimension: 512,
  alignmentMode: 'SIMILARITY_TRANSFORM_5PT',
  manifestVersion: 'v1',
};

export class EdgeFaceEmbedder implements IFaceEmbedder, IFaceRecognizer {
  readonly modelName = 'EdgeFace-XS';
  readonly modelVersion = 'gamma_0.6';
  readonly embeddingDimension = 512;
  readonly manifest: ModelManifest = EDGEFACE_XS_MANIFEST;

  public isTestFixtureMode: boolean = IS_TEST_ENVIRONMENT;
  private isInitialized = false;
  private modelPath: string = '';

  public async initialize(modelPath?: string): Promise<void> {
    this.modelPath = modelPath || 'mobile/src/lab/models/edgeface_xs.onnx';
    if (!this.isTestFixtureMode && getRuntimePlatform() === 'ios') {
      const klasio = getKlasioPerceptionModule();
      if (!klasio || typeof klasio.initialize !== 'function') {
        throw new Error(
          '[EdgeFaceEmbedder] Native KlasioPerception module is unavailable on this iOS device. Refusing artificial embedding synthesis in production.'
        );
      }
      await klasio.initialize({});
    }
    this.isInitialized = true;
  }

  public async embedCameraBatch(
    cameraTagOrFrameHandleId: number | string | null,
    faces: Array<{
      box: FaceBoundingBox;
      landmarks?: FacialLandmarks;
      mirrorSourceHorizontally?: boolean;
    }>,
  ): Promise<Float32Array[]> {
    const platform = getRuntimePlatform();
    if (platform === 'ios' || typeof cameraTagOrFrameHandleId === 'string') {
      const klasio = getKlasioPerceptionModule();
      if (!klasio || typeof klasio.embedFaces !== 'function') {
        throw new Error('[EdgeFaceEmbedder] Native iOS batched embedFaces is unavailable.');
      }
      const handleId =
        typeof cameraTagOrFrameHandleId === 'string' && cameraTagOrFrameHandleId.length > 0
          ? cameraTagOrFrameHandleId
          : null;
      const response = await klasio.embedFaces(
        handleId,
        faces.map((face) => ({
          box: face.box,
          landmarks: face.landmarks || null,
        })),
      );
      const rawList = Array.isArray(response) ? response : response?.embeddings;
      const embeddings = (rawList || []).map((entry: any) => {
        const vec = Array.isArray(entry) ? entry : entry?.embedding;
        if (!vec || vec.length !== this.embeddingDimension) {
          throw new Error(
            `[EdgeFaceEmbedder] Native iOS batch returned invalid ${vec?.length ?? 0}-D output.`
          );
        }
        return EdgeFaceEmbedder.l2Normalize(new Float32Array(vec));
      });
      if (embeddings.length !== faces.length) {
        throw new Error(
          `[EdgeFaceEmbedder] Native iOS batch returned ${embeddings.length} vectors for ${faces.length} faces.`
        );
      }
      return embeddings;
    }

    const directPerception = getDirectPerceptionModule();
    if (!directPerception || typeof directPerception.embedFaces !== 'function' || cameraTagOrFrameHandleId == null) {
      throw new Error('[EdgeFaceEmbedder] Native batched embedFaces is unavailable.');
    }
    const response = await directPerception.embedFaces(
      cameraTagOrFrameHandleId,
      faces.map((face) => ({
        box: face.box,
        landmarks: face.landmarks || null,
        ...(face.mirrorSourceHorizontally !== undefined
          ? { mirrorSourceHorizontally: face.mirrorSourceHorizontally }
          : {}),
      })),
    );
    const embeddings = (response || []).map((entry: any) => {
      if (!entry?.embedding || entry.embedding.length !== this.embeddingDimension) {
        throw new Error(`[EdgeFaceEmbedder] Native batch returned invalid ${entry?.embedding?.length ?? 0}-D output.`);
      }
      return EdgeFaceEmbedder.l2Normalize(new Float32Array(entry.embedding));
    });
    if (embeddings.length !== faces.length) {
      throw new Error(`[EdgeFaceEmbedder] Native batch returned ${embeddings.length} vectors for ${faces.length} faces.`);
    }
    return embeddings;
  }

  /**
   * Generates a 512-dimensional unit-normalized L2 embedding from a face observation.
   * STRICT REQUIREMENT: Input box MUST be measured/tracked geometry, never display box!
   */
  public async embed(input: FaceCropInput, align: boolean = true): Promise<FaceEmbeddingResult> {
    if (!this.isInitialized) {
      throw new Error('EdgeFaceEmbedder is not initialized');
    }

    const tStart = performance.now();

    // Priority 1: Genuine on-device ONNX neural embedding precomputed during detection
    if (input.embedding && input.embedding.length === this.embeddingDimension) {
      const normalizedVector = EdgeFaceEmbedder.l2Normalize(input.embedding);
      const totalMs = performance.now() - tStart;
      return {
        embedding: normalizedVector,
        rawDimension: this.embeddingDimension,
        isNormalized: true,
        manifest: this.manifest,
        timings: {
          cropAndAlignmentMs: 0,
          preprocessingMs: 0,
          inferenceMs: 0,
          normalizationMs: totalMs,
          totalMs,
        },
      };
    }

    // Priority 2: Live on-device extraction via iOS KlasioPerception or Android DirectPerception
    const platform = getRuntimePlatform();
    const directPerception = getDirectPerceptionModule();
    const klasioPerception = getKlasioPerceptionModule();

    if (!this.isTestFixtureMode) {
      if (platform === 'ios') {
        if (!klasioPerception || typeof klasioPerception.computeEmbeddingFromFrame !== 'function') {
          throw new Error(
            '[EdgeFaceEmbedder] Native KlasioPerception module is unavailable on this iOS device. Refusing artificial embedding synthesis in production.'
          );
        }
        try {
          const frameHandleId =
            typeof input.frame?.frameId === 'string' && input.frame.frameId.length > 0
              ? input.frame.frameId
              : null;
          const res = await klasioPerception.computeEmbeddingFromFrame(
            frameHandleId,
            input.box,
            input.landmarks || null
          );
          if (res?.embedding && res.embedding.length === this.embeddingDimension) {
            const arr = new Float32Array(res.embedding);
            const normalizedVector = EdgeFaceEmbedder.l2Normalize(arr);
            const totalMs = performance.now() - tStart;
            return {
              embedding: normalizedVector,
              rawDimension: this.embeddingDimension,
              isNormalized: true,
              manifest: {
                ...this.manifest,
                alignmentMode: res.alignmentMode || this.manifest.alignmentMode,
              },
              timings: {
                cropAndAlignmentMs: res.alignmentMs || 0,
                preprocessingMs: 0,
                inferenceMs: res.inferenceMs || 0,
                normalizationMs: 0,
                totalMs,
              },
            };
          }
          throw new Error(
            `[EdgeFaceEmbedder] Native KlasioPerception returned invalid embedding output (expected ${this.embeddingDimension} floats).`
          );
        } catch (nativeErr: any) {
          throw new Error(
            `[EdgeFaceEmbedder] Native KlasioPerception embedding computation failed: ${nativeErr?.message || nativeErr}`
          );
        }
      }

      if (!directPerception || typeof directPerception.computeEmbedding !== 'function') {
        throw new Error(
          '[EdgeFaceEmbedder] Native DirectPerception module is unavailable on this device. Refusing artificial embedding synthesis in production.'
        );
      }
      if (input.cameraTag == null) {
        throw new Error(
          '[EdgeFaceEmbedder] Missing camera view tag for native DirectPerception inference. Refusing artificial embedding synthesis in production.'
        );
      }
      try {
        const res = await directPerception.computeEmbedding(
          input.cameraTag,
          input.box,
          input.landmarks || null
        );
        if (res?.embedding && res.embedding.length === this.embeddingDimension) {
          const arr = new Float32Array(res.embedding);
          const normalizedVector = EdgeFaceEmbedder.l2Normalize(arr);
          const totalMs = performance.now() - tStart;
          return {
            embedding: normalizedVector,
            rawDimension: this.embeddingDimension,
            isNormalized: true,
            manifest: this.manifest,
            timings: {
              cropAndAlignmentMs: res.alignmentMs || 0,
              preprocessingMs: res.preprocessMs || 0,
              inferenceMs: res.inferenceMs || 0,
              normalizationMs: 0,
              totalMs,
            },
          };
        }
        throw new Error(
          `[EdgeFaceEmbedder] Native DirectPerception returned invalid embedding output (expected ${this.embeddingDimension} floats).`
        );
      } catch (nativeErr: any) {
        throw new Error(
          `[EdgeFaceEmbedder] Native DirectPerception embedding computation failed: ${nativeErr?.message || nativeErr}`
        );
      }
    }

    // Priority 3: Offline / Node.js test environment deterministic simulation
    if (directPerception && input.cameraTag != null && typeof directPerception.computeEmbedding === 'function') {
      try {
        const res = await directPerception.computeEmbedding(
          input.cameraTag,
          input.box,
          input.landmarks || null
        );
        if (res?.embedding && res.embedding.length === this.embeddingDimension) {
          const arr = new Float32Array(res.embedding);
          const normalizedVector = EdgeFaceEmbedder.l2Normalize(arr);
          const totalMs = performance.now() - tStart;
          return {
            embedding: normalizedVector,
            rawDimension: this.embeddingDimension,
            isNormalized: true,
            manifest: this.manifest,
            timings: {
              cropAndAlignmentMs: res.alignmentMs || 0,
              preprocessingMs: res.preprocessMs || 0,
              inferenceMs: res.inferenceMs || 0,
              normalizationMs: 0,
              totalMs,
            },
          };
        }
      } catch (nativeErr) {
        console.warn('[EdgeFaceEmbedder] DirectPerception computeEmbedding failed in test mode, falling back to simulation:', nativeErr);
      }
    }

    // 1. Face Crop & 5-Point Alignment
    const tCropStart = performance.now();
    const frameW = input.frame.width;
    const frameH = input.frame.height;

    const aligned = FaceAligner.alignCrop(
      null,
      frameW,
      frameH,
      input.box,
      input.landmarks,
      align
    );
    const cropAndAlignmentMs = performance.now() - tCropStart;

    // 2. Preprocessing & Normalization: (x - 127.5) / 127.5 (Authoritative upstream ArcFace/EdgeFace contract)
    const tPreprocStart = performance.now();
    const normalizedInput = new Float32Array(aligned.pixels.length);
    for (let i = 0; i < aligned.pixels.length; i++) {
      normalizedInput[i] = (aligned.pixels[i] - 127.5) / 127.5;
    }
    const preprocessingMs = performance.now() - tPreprocStart;

    // 3. Neural Inference (Deterministic simulation in lab / direct on device)
    const tInferStart = performance.now();
    const rawVector = this.synthesizeDeterministicEmbedding(input, aligned.pixels);
    const inferenceMs = performance.now() - tInferStart;

    // 4. L2 Unit Normalization
    const tNormStart = performance.now();
    const normalizedVector = EdgeFaceEmbedder.l2Normalize(rawVector);
    const normalizationMs = performance.now() - tNormStart;

    const totalMs = performance.now() - tStart;

    const timings: FaceEmbeddingTimings = {
      cropAndAlignmentMs,
      preprocessingMs,
      inferenceMs,
      normalizationMs,
      totalMs,
    };

    return {
      embedding: normalizedVector,
      rawDimension: this.embeddingDimension,
      isNormalized: true,
      manifest: {
        ...this.manifest,
        alignmentMode: aligned.mode,
      },
      timings,
    };
  }

  /**
   * IFaceRecognizer backward compatibility wrapper
   */
  public async computeEmbedding(alignedFaceCrop: RawFrame): Promise<Float32Array> {
    const dummyBox = { x: 0, y: 0, width: 1, height: 1 };
    const res = await this.embed({ frame: alignedFaceCrop, box: dummyBox }, false);
    return res.embedding;
  }

  public async dispose(): Promise<void> {
    this.isInitialized = false;
  }

  /**
   * Applies L2 Normalization: v / ||v||_2
   */
  public static l2Normalize(vector: Float32Array): Float32Array {
    let sumSq = 0;
    for (let i = 0; i < vector.length; i++) {
      sumSq += vector[i] * vector[i];
    }
    const norm = Math.sqrt(sumSq);
    const result = new Float32Array(vector.length);
    if (norm < 1e-12) {
      return result;
    }
    for (let i = 0; i < vector.length; i++) {
      result[i] = vector[i] / norm;
    }
    return result;
  }

  /**
   * Deterministic feature synthesis for local unit testing and invariant validation.
   */
  private synthesizeDeterministicEmbedding(input: FaceCropInput, pixels: Float32Array): Float32Array {
    const out = new Float32Array(this.embeddingDimension);
    let h = (Math.round(input.box.x * 1000) * 73856093) ^
            (Math.round(input.box.y * 1000) * 19349663) ^
            (Math.round(input.box.width * 1000) * 83492791);
    h = (h ^ (h >>> 16)) >>> 0;
    const phase = (h % 1000) / 50.0;

    for (let i = 0; i < this.embeddingDimension; i++) {
      const angle = (i * 0.12) + phase;
      out[i] = Math.cos(angle) * Math.sin(angle * 0.7) + (pixels[i % pixels.length] / 255.0 - 0.5);
    }
    return out;
  }
}
