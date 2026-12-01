import type {
  TrueDepthCapabilities,
  TrueDepthQualitySignals,
} from '../perception/contracts';
import { getKlasioPerceptionModule, getRuntimePlatform } from './nativePerceptionBridge.ts';

export type EnrollmentCameraOwner = 'truedepth_native_view' | 'vision_camera' | 'none';

export interface TrueDepthPolicyInput {
  platform?: string;
  cameraFacing: 'front' | 'back';
  isEnrollmentOrVerify: boolean;
  trueDepthCaps: TrueDepthCapabilities;
  userOptIn?: boolean;
  runtimeFallbackTriggered?: boolean;
}

export function createUnavailableTrueDepthCapabilities(reason: string): TrueDepthCapabilities {
  return {
    supported: false,
    availableForFrontCamera: false,
    active: false,
    arKitFaceTrackingSupported: false,
    depthDataOutputSupported: false,
    depthDataFormatsCount: 0,
    rgbFallbackReason: reason,
  };
}

export function probeTrueDepthCapabilitiesSync(deps?: {
  platform?: string;
  klasioModule?: any;
}): TrueDepthCapabilities {
  const platform = deps?.platform ?? getRuntimePlatform();
  if (platform !== 'ios') {
    return createUnavailableTrueDepthCapabilities('TrueDepth camera is only available on compatible Apple iOS devices');
  }

  const klasio = deps?.klasioModule !== undefined ? deps.klasioModule : getKlasioPerceptionModule();
  if (!klasio || typeof klasio.getTrueDepthCapabilitiesSync !== 'function') {
    return createUnavailableTrueDepthCapabilities('KlasioPerception native module is unavailable');
  }

  try {
    const raw = klasio.getTrueDepthCapabilitiesSync();
    return {
      supported: Boolean(raw?.supported),
      availableForFrontCamera: Boolean(raw?.availableForFrontCamera),
      active: Boolean(raw?.active),
      arKitFaceTrackingSupported: Boolean(raw?.arKitFaceTrackingSupported),
      depthDataOutputSupported: Boolean(raw?.depthDataOutputSupported),
      depthDataFormatsCount: Number(raw?.depthDataFormatsCount ?? 0),
      rgbFallbackReason: typeof raw?.rgbFallbackReason === 'string' ? raw.rgbFallbackReason : undefined,
    };
  } catch (err: any) {
    return createUnavailableTrueDepthCapabilities(err?.message || 'Failed probing TrueDepth capabilities');
  }
}

/**
 * Policy rule: TrueDepth may ONLY own the camera during single-person front-camera
 * enrollment or verification on iOS hardware that explicitly reports TrueDepth support.
 * Classroom multi-face rear scanning MUST always use standard VisionCamera RGB perception.
 */
export function shouldUseTrueDepthCameraSession(input: TrueDepthPolicyInput): boolean {
  const platform = input.platform ?? getRuntimePlatform();
  if (platform !== 'ios') return false;
  if (!input.isEnrollmentOrVerify) return false;
  if (input.cameraFacing !== 'front') return false;
  if (input.userOptIn === false) return false;
  if (input.runtimeFallbackTriggered) return false;
  return Boolean(input.trueDepthCaps.supported && input.trueDepthCaps.availableForFrontCamera);
}

/**
 * Guarantees mutually exclusive physical camera ownership so AVFoundation never runs
 * simultaneous VisionCamera + KlasioTrueDepthCameraView AVCaptureSessions.
 */
export function resolveSingleCameraOwner(params: {
  sessionActive: boolean;
  hasPermission: boolean;
  useTrueDepth: boolean;
}): EnrollmentCameraOwner {
  if (!params.sessionActive || !params.hasPermission) {
    return 'none';
  }
  return params.useTrueDepth ? 'truedepth_native_view' : 'vision_camera';
}

export function normalizeTrueDepthSignals(raw: any): TrueDepthQualitySignals | null {
  if (!raw || typeof raw !== 'object') return null;
  const guidanceCode =
    raw.guidanceCode === 'READY' ||
    raw.guidanceCode === 'NO_DEPTH' ||
    raw.guidanceCode === 'TOO_CLOSE' ||
    raw.guidanceCode === 'TOO_FAR' ||
    raw.guidanceCode === 'TURN_CENTER' ||
    raw.guidanceCode === 'RGB_FALLBACK'
      ? raw.guidanceCode
      : 'RGB_FALLBACK';

  return {
    hasDepth: Boolean(raw.hasDepth),
    rgbDepthTimestampDeltaMs:
      typeof raw.rgbDepthTimestampDeltaMs === 'number' ? raw.rgbDepthTimestampDeltaMs : null,
    depthValidRatio: typeof raw.depthValidRatio === 'number' ? raw.depthValidRatio : 0,
    faceDistanceCm: typeof raw.faceDistanceCm === 'number' ? raw.faceDistanceCm : null,
    distanceInRange: Boolean(raw.distanceInRange),
    yawDegrees: typeof raw.yawDegrees === 'number' ? raw.yawDegrees : null,
    pitchDegrees: typeof raw.pitchDegrees === 'number' ? raw.pitchDegrees : null,
    rollDegrees: typeof raw.rollDegrees === 'number' ? raw.rollDegrees : null,
    frontalPoseOk: Boolean(raw.frontalPoseOk),
    depthConsistencyOk: Boolean(raw.depthConsistencyOk),
    guidanceCode,
    guidanceMessage:
      typeof raw.guidanceMessage === 'string' ? raw.guidanceMessage : 'Align your face in the frame',
  };
}

export interface TrueDepthGateDecision {
  allowCapture: boolean;
  usedDepth: boolean;
  guidanceState?: 'MOVE_CLOSER' | 'MOVE_AWAY' | 'CENTER_FACE' | 'LOOK_AT_CAMERA';
  message?: string;
}

export const DEFAULT_TRUEDEPTH_MAX_SYNC_DELTA_MS = 50.0;
export const DEFAULT_TRUEDEPTH_SIGNAL_MAX_AGE_MS = 1500.0;

/**
 * Applies optional TrueDepth capture-quality gating during single-person iOS front-camera enrollment.
 * Defers sample acceptance ONLY when a fresh, synchronized depth sample indicates out-of-range distance
 * or failed depth consistency; transparently allows RGB fallback whenever depth is missing, stale,
 * or lacks sufficient valid pixels.
 */
export function evaluateTrueDepthEnrollmentGate(
  signals: TrueDepthQualitySignals | null,
  maxSyncDeltaMs: number = DEFAULT_TRUEDEPTH_MAX_SYNC_DELTA_MS,
  signalAgeMs?: number,
  maxSignalAgeMs: number = DEFAULT_TRUEDEPTH_SIGNAL_MAX_AGE_MS
): TrueDepthGateDecision {
  if (!signals || !signals.hasDepth) {
    return { allowCapture: true, usedDepth: false };
  }

  if (
    signalAgeMs != null &&
    (!Number.isFinite(signalAgeMs) || signalAgeMs > maxSignalAgeMs)
  ) {
    return { allowCapture: true, usedDepth: false };
  }

  if (
    signals.rgbDepthTimestampDeltaMs != null &&
    (!Number.isFinite(signals.rgbDepthTimestampDeltaMs) ||
      signals.rgbDepthTimestampDeltaMs > maxSyncDeltaMs)
  ) {
    return { allowCapture: true, usedDepth: false };
  }

  if (signals.guidanceCode === 'NO_DEPTH' || signals.guidanceCode === 'RGB_FALLBACK') {
    return { allowCapture: true, usedDepth: false };
  }

  if (!Number.isFinite(signals.depthValidRatio) || signals.depthValidRatio < 0.45) {
    return { allowCapture: true, usedDepth: false };
  }

  if (signals.faceDistanceCm === null || !Number.isFinite(signals.faceDistanceCm)) {
    return { allowCapture: true, usedDepth: false };
  }

  if (signals.guidanceCode === 'TOO_CLOSE') {
    return {
      allowCapture: false,
      usedDepth: true,
      guidanceState: 'MOVE_AWAY',
      message: signals.guidanceMessage,
    };
  }

  if (signals.guidanceCode === 'TOO_FAR') {
    return {
      allowCapture: false,
      usedDepth: true,
      guidanceState: 'MOVE_CLOSER',
      message: signals.guidanceMessage,
    };
  }

  if (!signals.distanceInRange || !signals.depthConsistencyOk) {
    return {
      allowCapture: false,
      usedDepth: true,
      guidanceState: 'CENTER_FACE',
      message: signals.guidanceMessage,
    };
  }

  return { allowCapture: true, usedDepth: true };
}
