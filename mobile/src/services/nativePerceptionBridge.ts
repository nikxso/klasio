import type {
  CapturePhotoResult,
  FaceBoundingBox,
  FaceDetectionResult,
  FacialLandmarks,
  LandmarkNamingConvention,
  NativePerceptionErrorCode,
  PerceptionCapabilities,
  PerceptionPlatform,
  PerceptionReadinessStatus,
  Point2D,
  RawFrame,
} from '../perception/contracts';
import type { DetailedPerceptionTimings } from '../perception/perceptionClient';

export interface IosNativeFramePayload {
  dropped?: boolean;
  error?: string;
  frameId: string;
  frameHandleId?: string;
  timestampMs: number;
  width: number;
  height: number;
  logicalInputSize?: number;
  tensorInputSize?: number;
  inferenceMs?: number;
  orientationDegrees?: number;
  isMirrored?: boolean;
  faces?: Array<{
    faceId?: string;
    box: { x: number; y: number; width: number; height: number };
    confidence: number;
    landmarks?: any;
    embedding?: number[];
  }>;
}

export interface MappedIosFrameDetection {
  rawFrame: RawFrame;
  results: FaceDetectionResult[];
  timings: DetailedPerceptionTimings;
  sourceFrameWidth: number;
  sourceFrameHeight: number;
}

export function mapIosNativeFrameToDetectionResult(
  payload: IosNativeFramePayload
): MappedIosFrameDetection {
  const captureTs = payload.timestampMs || Date.now();
  const frameHandleId = payload.frameHandleId || payload.frameId;
  const width = payload.width || 640;
  const height = payload.height || 640;
  const inferMs = Math.round(payload.inferenceMs || 0);
  const ageMs = Math.max(0, Math.round(Date.now() - captureTs));

  const rawFrame: RawFrame = {
    width,
    height,
    format: 'rgba',
    timestampMs: captureTs,
    captureTimestampMs: captureTs,
    data: 'ios_frame_handle',
    rotationDegrees:
      payload.orientationDegrees === 90 ||
      payload.orientationDegrees === 180 ||
      payload.orientationDegrees === 270
        ? payload.orientationDegrees
        : 0,
    frameId: frameHandleId,
  };

  const results: FaceDetectionResult[] = (payload.faces || []).map((f) => ({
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
    frameId: frameHandleId,
    captureTimestampMs: captureTs,
    resultTimestampMs: Date.now(),
    embedding: Array.isArray(f.embedding) ? new Float32Array(f.embedding) : undefined,
  }));

  const timings: DetailedPerceptionTimings = {
    frameId: frameHandleId,
    captureTimestampMs: captureTs,
    captureToResultLatencyMs: inferMs + ageMs,
    resultAgeWhenRenderedMs: ageMs,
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

  return {
    rawFrame,
    results,
    timings,
    sourceFrameWidth: width,
    sourceFrameHeight: height,
  };
}

export interface PerceptionBridgeDeps {
  platform?: PerceptionPlatform;
  directPerceptionModule?: any;
  klasioPerceptionModule?: any;
}

function resolveReactNative(): any {
  try {
    return typeof require !== 'undefined' ? require('react-native') : null;
  } catch {
    return null;
  }
}

export function getRuntimePlatform(): PerceptionPlatform {
  const rn = resolveReactNative();
  if (rn?.Platform?.OS) {
    return rn.Platform.OS;
  }
  return 'unsupported';
}

export function getDirectPerceptionModule(): any {
  const globalNative = (globalThis as any).NativeModules?.DirectPerception;
  if (globalNative) return globalNative;
  const rn = resolveReactNative();
  return rn?.NativeModules?.DirectPerception ?? null;
}

export function getKlasioPerceptionModule(): any {
  const globalNative = (globalThis as any).NativeModules?.KlasioPerception;
  if (globalNative) return globalNative;
  try {
    if (typeof require !== 'undefined') {
      const expoModules = require('expo-modules-core');
      if (typeof expoModules?.requireOptionalNativeModule === 'function') {
        const mod = expoModules.requireOptionalNativeModule('KlasioPerception');
        if (mod) return mod;
      }
    }
  } catch {
    // Node.js test environment without Expo native runtime
  }
  const rn = resolveReactNative();
  return rn?.NativeModules?.KlasioPerception ?? null;
}

function inferErrorCodeFromReason(reason?: string): NativePerceptionErrorCode {
  if (!reason) return 'MODEL_INIT_FAILED';
  const upper = reason.toUpperCase();
  if (upper.includes('MODEL_CHECKSUM_MISMATCH')) return 'MODEL_CHECKSUM_MISMATCH';
  if (upper.includes('MODEL_MISSING')) return 'MODEL_MISSING';
  if (upper.includes('PERMISSION_DENIED')) return 'PERMISSION_DENIED';
  if (upper.includes('CAMERA_UNAVAILABLE')) return 'CAMERA_UNAVAILABLE';
  return 'MODEL_INIT_FAILED';
}

export function normalizePerceptionCapabilities(
  platform: PerceptionPlatform,
  rawCaps?: Partial<PerceptionCapabilities> | null
): PerceptionCapabilities {
  const emptyTrueDepth = {
    supported: false,
    availableForFrontCamera: false,
    active: false,
    arKitFaceTrackingSupported: false,
    depthDataOutputSupported: false,
    depthDataFormatsCount: 0,
    rgbFallbackReason:
      platform === 'ios'
        ? 'Native iOS perception module unavailable'
        : 'TrueDepth is only applicable on compatible iOS devices',
  };

  if (!rawCaps) {
    return {
      platform,
      backend: 'unavailable',
      moduleAvailable: false,
      ready: false,
      frameProcessorAvailable: false,
      executionProviders: [],
      supportsBatchEmbedding: false,
      supportsFrameHandleCache: false,
      supportsFileReportExport: false,
      trueDepth: emptyTrueDepth,
      models: {},
      reason: `NATIVE_MODULE_MISSING: No native perception module found for ${platform}`,
    };
  }

  return {
    platform: rawCaps.platform ?? platform,
    backend: rawCaps.backend ?? (platform === 'ios' ? 'klasio_perception_frame_processor' : 'direct_perception_view_tag'),
    moduleAvailable: Boolean(rawCaps.moduleAvailable ?? true),
    ready: Boolean(rawCaps.ready),
    frameProcessorAvailable: Boolean(rawCaps.frameProcessorAvailable),
    executionProviders: Array.isArray(rawCaps.executionProviders) ? rawCaps.executionProviders : [],
    supportsBatchEmbedding: Boolean(rawCaps.supportsBatchEmbedding),
    supportsFrameHandleCache: Boolean(rawCaps.supportsFrameHandleCache),
    supportsFileReportExport: Boolean(rawCaps.supportsFileReportExport),
    trueDepth: {
      ...emptyTrueDepth,
      ...(rawCaps.trueDepth ?? {}),
    },
    models: rawCaps.models ?? {},
    reason: rawCaps.reason,
  };
}

export function resolvePerceptionReadiness(deps: PerceptionBridgeDeps = {}): PerceptionReadinessStatus {
  const platform = deps.platform ?? getRuntimePlatform();
  const direct = deps.directPerceptionModule !== undefined
    ? deps.directPerceptionModule
    : getDirectPerceptionModule();
  const klasio = deps.klasioPerceptionModule !== undefined
    ? deps.klasioPerceptionModule
    : getKlasioPerceptionModule();

  if (platform === 'android') {
    if (direct) {
      return {
        ready: true,
        platform,
        backend: 'direct_perception_view_tag',
        title: 'Android Perception Ready',
        subtitle: 'DirectPerception native module active.',
        codeText: 'DirectPerception initialized.',
        detailText: '',
        remediationSteps: [],
      };
    }

    return {
      ready: false,
      platform,
      backend: 'unavailable',
      missingReason: 'NATIVE_MODULE_MISSING',
      title: 'Unsupported Device Architecture',
      subtitle: 'This device or environment does not contain the required native on-device face recognition libraries.',
      codeText: 'NativeModules.DirectPerception is missing.',
      detailText:
        'Please install the standalone release APK or run via a custom development build (npx expo run:android) rather than standard Expo Go.',
      remediationSteps: ['Install custom dev build or standalone Android APK with DirectPerception.'],
    };
  }

  if (platform === 'ios') {
    if (!klasio) {
      return {
        ready: false,
        platform,
        backend: 'unavailable',
        missingReason: 'NATIVE_MODULE_MISSING',
        title: 'Native iOS Perception Unavailable',
        subtitle: 'The KlasioPerception native Swift module and ONNX Runtime frameworks are not present in this build.',
        codeText: 'Expo module "KlasioPerception" is missing.',
        detailText:
          'Standard Expo Go does not include KlasioPerception or ONNX Runtime. Install a custom iOS development build or TestFlight/release build built with Xcode/EAS.',
        remediationSteps: [
          'Run `npx expo prebuild --platform ios` and `pod install` on macOS, or build with EAS.',
        ],
      };
    }

    if (typeof klasio.getCapabilitiesSync === 'function') {
      const caps = normalizePerceptionCapabilities('ios', klasio.getCapabilitiesSync());
      if (!caps.ready) {
        const reasonCode = inferErrorCodeFromReason(caps.reason);
        return {
          ready: false,
          platform,
          backend: caps.backend,
          missingReason: reasonCode,
          title: 'Biometric Model Verification Failed',
          subtitle: 'Native iOS ONNX models failed integrity verification or could not be loaded.',
          codeText: caps.reason ?? 'KlasioPerception capabilities reported ready=false.',
          detailText:
            'Verify that yunet_2023mar.onnx and edgeface_xs.onnx are bundled into Klasio.app and match their canonical SHA-256 checksums.',
          remediationSteps: [
            'Re-run `npx expo prebuild --platform ios` so withDirectPerception copies canonical .onnx assets.',
          ],
        };
      }
    }

    return {
      ready: true,
      platform,
      backend: 'klasio_perception_frame_processor',
      title: 'iOS Perception Ready',
      subtitle: 'KlasioPerception native Swift module active.',
      codeText: 'KlasioPerception initialized.',
      detailText: '',
      remediationSteps: [],
    };
  }

  return {
    ready: true,
    platform,
    backend: 'unavailable',
    title: 'Non-Mobile Environment',
    subtitle: 'Running outside Android/iOS native build.',
    codeText: `Platform=${platform}`,
    detailText: '',
    remediationSteps: [],
  };
}

export async function getPerceptionCapabilities(
  deps: PerceptionBridgeDeps = {}
): Promise<PerceptionCapabilities> {
  const platform = deps.platform ?? getRuntimePlatform();
  const direct = deps.directPerceptionModule !== undefined
    ? deps.directPerceptionModule
    : getDirectPerceptionModule();
  const klasio = deps.klasioPerceptionModule !== undefined
    ? deps.klasioPerceptionModule
    : getKlasioPerceptionModule();

  if (platform === 'android') {
    const available = Boolean(direct);
    return normalizePerceptionCapabilities('android', {
      platform: 'android',
      backend: available ? 'direct_perception_view_tag' : 'unavailable',
      moduleAvailable: available,
      ready: available,
      frameProcessorAvailable: false,
      executionProviders: available ? ['CPUExecutionProvider', 'NNAPI_OPTIONAL'] : [],
      supportsBatchEmbedding: Boolean(direct?.embedFaces),
      supportsFrameHandleCache: Boolean(direct?.embedFaces),
      supportsFileReportExport: Boolean(direct?.saveReportFile),
      trueDepth: {
        supported: false,
        availableForFrontCamera: false,
        active: false,
        arKitFaceTrackingSupported: false,
        depthDataOutputSupported: false,
        depthDataFormatsCount: 0,
        rgbFallbackReason: 'TrueDepth is Apple iOS-only hardware',
      },
      models: {},
    });
  }

  if (platform === 'ios') {
    if (!klasio) {
      return normalizePerceptionCapabilities('ios', null);
    }
    if (typeof klasio.getCapabilities === 'function') {
      const raw = await klasio.getCapabilities();
      return normalizePerceptionCapabilities('ios', raw);
    }
    if (typeof klasio.getCapabilitiesSync === 'function') {
      return normalizePerceptionCapabilities('ios', klasio.getCapabilitiesSync());
    }
    return normalizePerceptionCapabilities('ios', {
      platform: 'ios',
      backend: 'klasio_perception_frame_processor',
      moduleAvailable: true,
      ready: false,
      reason: 'KlasioPerception does not expose getCapabilities',
    });
  }

  return normalizePerceptionCapabilities(platform, null);
}

/**
 * Normalizes native landmark dictionaries to the shared TS `FacialLandmarks` contract.
 * Note: Android Kotlin (`DirectPerceptionModule.kt`) emits `rightEye` for image-left eye
 * and `leftEye` for image-right eye, and `rightMouth`/`leftMouth` (which DirectOnDeviceDetector
 * renames to `mouthRight`/`mouthLeft`). This helper preserves exact spatial mapping cleanly.
 */
export function mapNativeLandmarksToContract(
  raw: {
    rightEye: Point2D;
    leftEye: Point2D;
    noseTip: Point2D;
    mouthRight?: Point2D;
    mouthLeft?: Point2D;
    rightMouth?: Point2D;
    leftMouth?: Point2D;
  },
  sourceConvention: LandmarkNamingConvention = 'anatomical_klasio_kotlin'
): FacialLandmarks {
  if (sourceConvention === 'image_space') {
    return {
      leftEye: raw.leftEye,
      rightEye: raw.rightEye,
      noseTip: raw.noseTip,
      mouthLeft: raw.mouthLeft ?? raw.leftMouth ?? raw.noseTip,
      mouthRight: raw.mouthRight ?? raw.rightMouth ?? raw.noseTip,
    };
  }

  return {
    rightEye: raw.rightEye,
    leftEye: raw.leftEye,
    noseTip: raw.noseTip,
    mouthRight: raw.mouthRight ?? raw.rightMouth ?? raw.noseTip,
    mouthLeft: raw.mouthLeft ?? raw.leftMouth ?? raw.noseTip,
  };
}

export async function saveReportFileViaBridge(
  fileName: string,
  content: string,
  mimeType: string = 'text/csv',
  deps: PerceptionBridgeDeps = {}
): Promise<string> {
  const platform = deps.platform ?? getRuntimePlatform();
  const direct = deps.directPerceptionModule !== undefined
    ? deps.directPerceptionModule
    : getDirectPerceptionModule();
  const klasio = deps.klasioPerceptionModule !== undefined
    ? deps.klasioPerceptionModule
    : getKlasioPerceptionModule();

  if (platform === 'android' && direct?.saveReportFile) {
    return await direct.saveReportFile(fileName, content, mimeType);
  }

  if (platform === 'ios' && klasio?.saveReportFile) {
    return await klasio.saveReportFile(fileName, content, mimeType);
  }

  throw new Error(
    `Native report file export is unavailable on platform "${platform}". Rebuild with native perception modules.`
  );
}

export async function capturePhotoFromCameraViaBridge(
  viewTag: number,
  deps: PerceptionBridgeDeps = {}
): Promise<CapturePhotoResult> {
  const platform = deps.platform ?? getRuntimePlatform();
  const direct = deps.directPerceptionModule !== undefined
    ? deps.directPerceptionModule
    : getDirectPerceptionModule();
  const klasio = deps.klasioPerceptionModule !== undefined
    ? deps.klasioPerceptionModule
    : getKlasioPerceptionModule();

  if (platform === 'android' && direct?.capturePhotoFromCamera) {
    return await direct.capturePhotoFromCamera(viewTag);
  }

  if (platform === 'ios' && klasio?.captureLatestFramePhoto) {
    return await klasio.captureLatestFramePhoto();
  }

  throw new Error(
    `Camera photo capture native module is unavailable on platform "${platform}".`
  );
}

export async function computeEmbeddingFromNativeIOS(
  args: {
    frameId?: string;
    box: FaceBoundingBox;
    landmarks?: FacialLandmarks;
    fallbackCrop?: boolean;
  },
  deps: PerceptionBridgeDeps = {}
): Promise<{
  embedding: number[];
  inferenceMs?: number;
  alignmentMode?: string;
  usedFallback?: boolean;
}> {
  const klasio = deps.klasioPerceptionModule !== undefined
    ? deps.klasioPerceptionModule
    : getKlasioPerceptionModule();

  if (!klasio || typeof klasio.computeEmbeddingFromFrame !== 'function') {
    throw new Error('KlasioPerception native module is unavailable on iOS.');
  }

  return await klasio.computeEmbeddingFromFrame(
    args.frameId ?? null,
    args.box,
    args.landmarks ?? null
  );
}

/**
 * Bounded JS-side handle registry mirroring native KlasioFrameStore lifecycle invariants
 * (max handle count, memory budget, TTL expiry, strict non-fallback lookup, interruption clear).
 */
export class BoundedFrameHandleTracker {
  private readonly maxHandles: number;
  private readonly maxBytes: number;
  private readonly defaultMaxAgeMs: number;
  private readonly entries = new Map<string, { handleId: string; timestampMs: number; byteSize: number }>();
  private totalBytes = 0;

  constructor(options?: { maxHandles?: number; maxBytes?: number; defaultMaxAgeMs?: number }) {
    this.maxHandles = options?.maxHandles ?? 3;
    this.maxBytes = options?.maxBytes ?? 24 * 1024 * 1024;
    this.defaultMaxAgeMs = options?.defaultMaxAgeMs ?? 2500;
  }

  public get size(): number {
    return this.entries.size;
  }

  public get retainedBytes(): number {
    return this.totalBytes;
  }

  public store(handleId: string, timestampMs: number, byteSize: number): boolean {
    if (!handleId || byteSize <= 0 || byteSize > this.maxBytes) {
      return false;
    }
    const prev = this.entries.get(handleId);
    if (prev) {
      this.totalBytes -= prev.byteSize;
      this.entries.delete(handleId);
    }

    this.entries.set(handleId, { handleId, timestampMs, byteSize });
    this.totalBytes += byteSize;

    while (
      this.entries.size > this.maxHandles ||
      (this.totalBytes > this.maxBytes && this.entries.size > 1)
    ) {
      const oldestKey = this.entries.keys().next().value;
      if (!oldestKey) break;
      const removed = this.entries.get(oldestKey);
      this.entries.delete(oldestKey);
      if (removed) this.totalBytes -= removed.byteSize;
    }
    return true;
  }

  public require(
    handleId: string,
    nowMs: number = Date.now(),
    maxAgeMs: number = this.defaultMaxAgeMs
  ): { handleId: string; timestampMs: number; byteSize: number } {
    const entry = this.entries.get(handleId);
    if (!entry) {
      throw new Error(`INVALID_FRAME: Handle '${handleId}' is unknown, evicted, or cleared`);
    }
    const age = nowMs - entry.timestampMs;
    if (age > maxAgeMs) {
      this.entries.delete(handleId);
      this.totalBytes -= entry.byteSize;
      throw new Error(`INVALID_FRAME: Handle '${handleId}' expired (age ${Math.round(age)}ms)`);
    }
    return entry;
  }

  public clear(): void {
    this.entries.clear();
    this.totalBytes = 0;
  }
}
