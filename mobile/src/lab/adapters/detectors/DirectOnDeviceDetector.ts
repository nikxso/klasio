/**
/**
 * Direct On-Device In-Memory Face Detector Adapter
 * Feature: 001-academic-roles-enrollment / Core Face Perception (Step C0.2)
 *
 * Implements IFaceDetector using the native DirectPerceptionModule on Android.
 * Eliminates takeSnapshot, JPEG disk encoding, and HTTP bridge transit.
 * Grabs frames directly from camera PreviewView memory and executes local ONNX Runtime inference.
 */

import type { FaceDetectionResult, IFaceDetector, RawFrame } from '../../../perception/contracts';
import type { DetailedPerceptionTimings } from '../../../perception/perceptionClient';
import {
  BoundedFrameHandleTracker,
  getDirectPerceptionModule,
  getKlasioPerceptionModule,
  getRuntimePlatform,
  mapNativeLandmarksToContract,
} from '../../../services/nativePerceptionBridge.ts';
import type { IosNativeFramePayload } from '../../../hooks/useIosPerceptionFrameProcessor';

export class DirectOnDeviceDetector implements IFaceDetector {
  readonly modelName = 'YuNet (In-Memory On-Device)';
  readonly modelVersion = '2023mar-ort-inmem';

  private isInitialized = false;
  private cameraTag: number | null = null;
  private mirrorInputHorizontally = false;
  private confidenceThreshold: number = 0.35;
  private inferenceSize: 320 | 640 = 640;
  private lastTimings: DetailedPerceptionTimings | null = null;
  private latestIosPayload: IosNativeFramePayload | null = null;
  private lastConsumedIosFrameId: string | null = null;
  private readonly iosHandleTracker = new BoundedFrameHandleTracker({
    maxHandles: 3,
    defaultMaxAgeMs: 2500,
  });

  constructor(cameraTag?: number | null, confidenceThreshold: number = 0.35) {
    this.cameraTag = cameraTag ?? null;
    this.confidenceThreshold = confidenceThreshold;
  }

  public setCameraTag(tag: number | null) {
    this.cameraTag = tag;
  }

  public setMirrorInputHorizontally(mirror: boolean) {
    this.mirrorInputHorizontally = mirror;
  }

  public setInferenceSize(size: 320 | 640) {
    this.inferenceSize = size;
  }

  public ingestIosFramePayload(payload: IosNativeFramePayload): void {
    if (!payload || payload.dropped || payload.error || !payload.frameId) return;
    const handleId = payload.frameHandleId || payload.frameId;
    this.iosHandleTracker.store(handleId, payload.timestampMs || Date.now(), 1024);
    this.latestIosPayload = payload;
  }

  public clearIosFrameBuffer(): void {
    this.iosHandleTracker.clear();
    this.latestIosPayload = null;
    this.lastConsumedIosFrameId = null;
  }

  public getLatestIosFrameHandleId(): string | null {
    return this.latestIosPayload?.frameHandleId || this.latestIosPayload?.frameId || null;
  }

  public async initialize(_modelPath?: string): Promise<void> {
    const platform = getRuntimePlatform();
    if (platform === 'ios') {
      const klasio = getKlasioPerceptionModule();
      if (!klasio) {
        console.warn('[DirectOnDeviceDetector] KlasioPerception native module is not registered on iOS.');
        return;
      }
      if (typeof klasio.initialize === 'function') {
        await klasio.initialize({
          confidenceThreshold: this.confidenceThreshold,
          inputSize: this.inferenceSize,
        });
      }
      this.isInitialized = true;
      return;
    }

    const directPerception = getDirectPerceptionModule();
    if (!directPerception) {
      console.warn('[DirectOnDeviceDetector] DirectPerception native module is not registered.');
      return;
    }
    await directPerception.initDetector('YuNet');
    // Load the recognizer once, then invoke it only for confirmed tracks that
    // are due for a fresh identity observation.
    await directPerception.initRecognizer('EdgeFace-XS');
    this.isInitialized = true;
  }


  public getLastTimings(): DetailedPerceptionTimings | null {
    return this.lastTimings;
  }

  public async detectFaces(frame: RawFrame): Promise<FaceDetectionResult[]> {
    const { results } = await this.detectFacesDetailed(frame);
    return results;
  }

  public async detectFacesDetailed(frame: RawFrame): Promise<{
    results: FaceDetectionResult[];
    timings?: DetailedPerceptionTimings;
    sourceFrameWidth?: number;
    sourceFrameHeight?: number;
    frameHandleId?: string;
    skippedDuplicateFrame?: boolean;
  }> {
    if (!this.isInitialized) {
      await this.initialize();
    }

    const platform = getRuntimePlatform();
    if (platform === 'ios') {
      const klasio = getKlasioPerceptionModule();
      if (!klasio) {
        return { results: [] };
      }

      if (frame.uri && typeof klasio.processImageUri === 'function') {
        const uriRes = await klasio.processImageUri(
          frame.uri,
          this.confidenceThreshold,
          this.inferenceSize
        );
        return this.mapIosPayloadToResult(uriRes, frame);
      }

      const payload = this.latestIosPayload;
      if (!payload) {
        return { results: [], skippedDuplicateFrame: true };
      }

      const handleId = payload.frameHandleId || payload.frameId;
      try {
        this.iosHandleTracker.require(handleId, Date.now());
      } catch {
        this.latestIosPayload = null;
        this.lastConsumedIosFrameId = null;
        return { results: [], skippedDuplicateFrame: true };
      }
      const isDuplicate = handleId === this.lastConsumedIosFrameId;
      this.lastConsumedIosFrameId = handleId;
      const mapped = this.mapIosPayloadToResult(payload, frame);
      return {
        ...mapped,
        skippedDuplicateFrame: isDuplicate,
      };
    }

    const directPerception = getDirectPerceptionModule();
    if (!directPerception || this.cameraTag == null) {
      return { results: [] };
    }

    const clientStart = performance.now();
    const captureTimestamp = frame.captureTimestampMs || Date.now();

    const nativeRes = await directPerception.detectFacesInMemory(this.cameraTag, {
      confidenceThreshold: this.confidenceThreshold,
      computeEmbeddings: false,
      mirrorInputHorizontally: this.mirrorInputHorizontally,
      targetSize: this.inferenceSize,
    });

    const clientEnd = performance.now();
    const clientTotalMs = Math.round(clientEnd - clientStart);

    const faces: FaceDetectionResult[] = (nativeRes.faces || []).map((f: any) => {
      let mappedLandmarks = undefined;
      if (f.landmarks) {
        mappedLandmarks = {
          leftEye: f.landmarks.leftEye,
          rightEye: f.landmarks.rightEye,
          noseTip: f.landmarks.noseTip,
          mouthLeft: f.landmarks.mouthLeft || f.landmarks.leftMouth,
          mouthRight: f.landmarks.mouthRight || f.landmarks.rightMouth,
        };
      }

      return {
        boundingBox: {
          x: f.box.x,
          y: f.box.y,
          width: f.box.width,
          height: f.box.height,
        },
        confidence: f.confidence,
        landmarks: mappedLandmarks,
        latencyMs: Math.round(nativeRes.inferenceLatencyMs || 0),
        frameId: frame.frameId,
        captureTimestampMs: captureTimestamp,
        resultTimestampMs: Date.now(),
        embedding: f.embedding ? new Float32Array(f.embedding) : undefined,
        embeddingBase64: f.embeddingBase64 || undefined,
      };
    });

    const nativeTimings = nativeRes.timings || {};
    const totalE2EMs = Math.round(nativeRes.totalLatencyMs || clientTotalMs);
    const inferMs = Math.round(nativeTimings.onnxInferenceMs || nativeRes.inferenceLatencyMs || 0);

    const timings: DetailedPerceptionTimings = {
      frameId: frame.frameId,
      captureTimestampMs: captureTimestamp,
      captureToResultLatencyMs: totalE2EMs,
      resultAgeWhenRenderedMs: Math.round(Date.now() - captureTimestamp),
      queueDepth: 0,
      isStale: false,
      frameAcquisitionMs: Math.round(nativeTimings.frameAcquisitionMs || 0),
      preprocessMs: Math.round(nativeTimings.preprocessMs || 0),
      yunetInferenceMs: inferMs,
      postprocessMs: Math.round(nativeTimings.postprocessMs || 0),
      embeddingMs: Math.round(nativeTimings.embeddingMs || 0),
      frameConversionMs: 0,       // ZERO: No file-to-Blob conversion
      networkRoundtripMs: 0,      // ZERO: No HTTP network transit
      networkTransportMs: 0,      // ZERO: In-process direct memory
      serverPayloadReadMs: 0,     // ZERO: No server multipart read
      serverDecodeImageMs: 0,     // ZERO: No JPEG decompression
      serverPreprocessMs: Math.round(nativeTimings.preprocessMs || 0),
      serverInferenceMs: inferMs,
      serverPostprocessMs: Math.round(nativeTimings.postprocessMs || 0),
      serverTotalMs: totalE2EMs,
      clientTotalMs: clientTotalMs,
      clientResultHandlingMs: 0,
      totalEndToEndMs: totalE2EMs,
      overheadOutsideInferenceMs: Math.max(0, totalE2EMs - inferMs),
    };

    this.lastTimings = timings;
    return {
      results: faces,
      timings,
      sourceFrameWidth: nativeRes.sourceFrameWidth,
      sourceFrameHeight: nativeRes.sourceFrameHeight,
    };
  }

  private mapIosPayloadToResult(
    payload: IosNativeFramePayload,
    fallbackFrame: RawFrame
  ): {
    results: FaceDetectionResult[];
    timings: DetailedPerceptionTimings;
    sourceFrameWidth?: number;
    sourceFrameHeight?: number;
    frameHandleId?: string;
  } {
    const captureTimestamp = payload.timestampMs || fallbackFrame.captureTimestampMs || Date.now();
    const handleId = payload.frameHandleId || payload.frameId || fallbackFrame.frameId || '';
    const inferMs = Math.round(payload.inferenceMs || 0);
    const resultAge = Math.max(0, Math.round(Date.now() - captureTimestamp));

    const faces: FaceDetectionResult[] = (payload.faces || []).map((f) => ({
      boundingBox: {
        x: f.box.x,
        y: f.box.y,
        width: f.box.width,
        height: f.box.height,
      },
      confidence: f.confidence,
      landmarks: f.landmarks
        ? mapNativeLandmarksToContract(f.landmarks, 'anatomical_klasio_kotlin')
        : undefined,
      latencyMs: inferMs,
      frameId: handleId,
      captureTimestampMs: captureTimestamp,
      resultTimestampMs: Date.now(),
      embedding: Array.isArray(f.embedding) ? new Float32Array(f.embedding) : undefined,
    }));

    const timings: DetailedPerceptionTimings = {
      frameId: handleId,
      captureTimestampMs: captureTimestamp,
      captureToResultLatencyMs: inferMs + resultAge,
      resultAgeWhenRenderedMs: resultAge,
      queueDepth: 0,
      isStale: false,
      frameAcquisitionMs: 0,
      preprocessMs: 0,
      yunetInferenceMs: inferMs,
      postprocessMs: 0,
      embeddingMs: 0,
      frameConversionMs: 0,
      networkRoundtripMs: 0,
      networkTransportMs: 0,
      serverPayloadReadMs: 0,
      serverDecodeImageMs: 0,
      serverPreprocessMs: 0,
      serverInferenceMs: inferMs,
      serverPostprocessMs: 0,
      serverTotalMs: inferMs,
      clientTotalMs: inferMs,
      clientResultHandlingMs: 0,
      totalEndToEndMs: inferMs,
      overheadOutsideInferenceMs: 0,
    };

    this.lastTimings = timings;
    return {
      results: faces,
      timings,
      sourceFrameWidth: payload.width,
      sourceFrameHeight: payload.height,
      frameHandleId: handleId,
    };
  }

  public async dispose(): Promise<void> {
    this.clearIosFrameBuffer();
    if (getRuntimePlatform() === 'ios') {
      const klasio = getKlasioPerceptionModule();
      if (klasio && typeof klasio.dispose === 'function') {
        await klasio.dispose();
      }
    }
    this.isInitialized = false;
  }
}
