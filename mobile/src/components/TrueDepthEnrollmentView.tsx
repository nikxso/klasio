import React from 'react';
import { Platform, StyleSheet, Text, View, type ViewStyle } from 'react-native';

export interface TrueDepthFrameEventPayload {
  nativeEvent: {
    frameId: string;
    frameHandleId: string;
    timestampMs: number;
    width: number;
    height: number;
    inferenceMs?: number;
    faces?: any[];
    trueDepthSignals?: any;
  };
}

export interface TrueDepthSessionErrorEvent {
  nativeEvent: {
    code: string;
    message: string;
  };
}

export interface TrueDepthEnrollmentViewProps {
  active: boolean;
  enableTrueDepth?: boolean;
  frameThrottleMs?: number;
  depthSyncThresholdMs?: number;
  style?: ViewStyle;
  onTrueDepthFrame?: (event: TrueDepthFrameEventPayload) => void;
  onSessionError?: (event: TrueDepthSessionErrorEvent) => void;
}

let cachedNativeTrueDepthView: React.ComponentType<any> | null | undefined = undefined;

function getNativeTrueDepthView(): React.ComponentType<any> | null {
  if (Platform.OS !== 'ios') return null;
  if (cachedNativeTrueDepthView !== undefined) {
    return cachedNativeTrueDepthView;
  }
  try {
    const { requireNativeViewManager } = require('expo-modules-core');
    cachedNativeTrueDepthView = requireNativeViewManager(
      'KlasioPerception',
      'KlasioTrueDepthCameraView'
    );
  } catch {
    cachedNativeTrueDepthView = null;
  }
  return cachedNativeTrueDepthView ?? null;
}

export function TrueDepthEnrollmentView({
  active,
  enableTrueDepth = true,
  frameThrottleMs = 140,
  depthSyncThresholdMs = 50,
  style,
  onTrueDepthFrame,
  onSessionError,
}: TrueDepthEnrollmentViewProps) {
  const NativeView = getNativeTrueDepthView();

  if (!NativeView) {
    return (
      <View style={[styles.fallbackContainer, style]}>
        <Text style={styles.fallbackText}>
          Native TrueDepth view unavailable in this build. Switching to RGB perception.
        </Text>
      </View>
    );
  }

  return (
    <NativeView
      active={active}
      enableTrueDepth={enableTrueDepth}
      frameThrottleMs={frameThrottleMs}
      depthSyncThresholdMs={depthSyncThresholdMs}
      onTrueDepthFrame={onTrueDepthFrame}
      onSessionError={onSessionError}
      style={[StyleSheet.absoluteFill, style]}
    />
  );
}

const styles = StyleSheet.create({
  fallbackContainer: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    backgroundColor: '#000',
    justifyContent: 'center',
    alignItems: 'center',
    padding: 16,
  },
  fallbackText: {
    color: '#cbd5e1',
    fontSize: 12,
    textAlign: 'center',
  },
});
