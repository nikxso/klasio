import { useCallback, useMemo, useRef } from 'react';
import { Platform } from 'react-native';
import type { ReadonlyFrameProcessor } from 'react-native-vision-camera';
import {
  mapIosNativeFrameToDetectionResult,
  type IosNativeFramePayload,
  type MappedIosFrameDetection,
} from '../services/nativePerceptionBridge.ts';

export {
  mapIosNativeFrameToDetectionResult,
  type IosNativeFramePayload,
  type MappedIosFrameDetection,
};

export interface UseIosPerceptionFrameProcessorOptions {
  enabled: boolean;
  minIntervalMs?: number;
  minConfidence?: number;
  inputSize?: 320 | 640;
  onFrameDetected?: (payload: IosNativeFramePayload) => void;
}

/**
 * Provides a VisionCamera v4 FrameProcessor on iOS backed by the native Swift
 * `klasioPerceptionFrame` plugin, while returning `undefined` cleanly on Android
 * so Android preserves its existing `DirectPerceptionModule` path untouched.
 */
export function useIosPerceptionFrameProcessor(
  options: UseIosPerceptionFrameProcessorOptions
): {
  frameProcessor: ReadonlyFrameProcessor | undefined;
  ingestExternalFrame: (payload: IosNativeFramePayload) => void;
  getLatestMappedDetection: () => MappedIosFrameDetection | null;
} {
  const {
    enabled,
    minIntervalMs = 120,
    minConfidence = 0.45,
    inputSize = 640,
    onFrameDetected,
  } = options;

  const latestPayloadRef = useRef<IosNativeFramePayload | null>(null);
  const onFrameDetectedRef = useRef(onFrameDetected);
  onFrameDetectedRef.current = onFrameDetected;

  const ingestExternalFrame = useCallback((payload: IosNativeFramePayload) => {
    if (!payload || payload.dropped || payload.error || !payload.frameId) return;
    latestPayloadRef.current = payload;
    onFrameDetectedRef.current?.(payload);
  }, []);

  const getLatestMappedDetection = useCallback((): MappedIosFrameDetection | null => {
    const payload = latestPayloadRef.current;
    if (!payload) return null;
    return mapIosNativeFrameToDetectionResult(payload);
  }, []);

  const frameProcessor = useMemo((): ReadonlyFrameProcessor | undefined => {
    if (Platform.OS !== 'ios' || !enabled) {
      return undefined;
    }

    try {
      const vc = require('react-native-vision-camera');
      const { Worklets } = require('react-native-worklets-core');
      const plugin = vc.VisionCameraProxy?.initFrameProcessorPlugin('klasioPerceptionFrame', {});
      if (!plugin) {
        console.warn('[useIosPerceptionFrameProcessor] Native plugin "klasioPerceptionFrame" not registered.');
        return undefined;
      }

      const handleFrameOnJS = Worklets.createRunOnJS((payload: IosNativeFramePayload) => {
        ingestExternalFrame(payload);
      });

      const interval = minIntervalMs;
      const confidence = minConfidence;
      // yunet_2023mar.onnx statically expects [1, 3, 640, 640]; disable non-equivalent 320 scaling
      const size = 640;

      return vc.createFrameProcessor((frame: any) => {
        'worklet';
        const result = plugin.call(frame, {
          minIntervalMs: interval,
          minConfidence: confidence,
          inputSize: size,
          includeEmbeddings: false,
        }) as IosNativeFramePayload | undefined;
        if (result != null && result.dropped !== true && !result.error) {
          handleFrameOnJS(result);
        }
      });
    } catch (err) {
      console.warn('[useIosPerceptionFrameProcessor] Failed initializing iOS frame processor:', err);
      return undefined;
    }
  }, [enabled, minIntervalMs, minConfidence, inputSize, ingestExternalFrame]);

  return {
    frameProcessor,
    ingestExternalFrame,
    getLatestMappedDetection,
  };
}
