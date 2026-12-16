import { useState, useEffect, useMemo, useRef, useCallback } from 'react';
import {
  AppState,
  AppStateStatus,
  Dimensions,
  Animated,
  findNodeHandle,
  Alert,
  Platform,
} from 'react-native';
import {
  useIosPerceptionFrameProcessor,
  type IosNativeFramePayload,
} from './useIosPerceptionFrameProcessor';
import {
  Camera,
  useCameraDevice,
  useCameraPermission,
  CameraDevice,
} from 'react-native-vision-camera';
import {
  selectBestPreviewFormat,
  ANALYSIS_RESOLUTIONS,
  FormattedCapability,
} from '../perception/cameraFormatPolicy';
import type {
  FaceDetectionResult,
  RawFrame,
  QualityAssessment,
  AccumulatedRecognitionCandidate,
  ScannerStabilityState,
  AttendanceSessionScope,
  RecognitionCandidate,
  TrackedFace,
} from '../perception/contracts';
import { DetailedPerceptionTimings } from '../perception/perceptionClient';
import {
  YuNetDetector,
  DirectOnDeviceDetector,
  TemporalCentroidTracker,
  FaceQualityGate,
  ProgressiveRecognitionAccumulator,
  SessionScopedFaceGallery,
  CosineGalleryMatcher,
  EdgeFaceEmbedder,
  EDGEFACE_XS_MANIFEST,
} from '../lab';
import { BIOMETRIC_CONFIG } from '../config/biometrics';
import { GallerySyncService } from '../perception/gallerySync';
import { RosterRepository } from '../storage/rosterRepository';
import { SessionStore } from '../storage/sessionStore';
import { saveReportFile } from '../services/nativePerception';
import {
  chooseHigherOrientationScore,
  isEmbeddingRetryDue,
  needsMirroredRetry,
  recordOrientationWin,
  recordMostRecentOrientation,
  recordEmbeddingRetryResult,
  resolveOrientationForMode,
  type CameraOrientationPreference,
  type TrackEmbeddingRetryState,
  type OrientationWinCount,
} from '../lab/adapters/recognizers/embeddingSchedule';

export interface DetectedFaceBox {
  id: string;
  trackId?: number;
  trackingState?: 'tentative' | 'confirmed' | 'coasting';
  isConfirmed?: boolean;
  quality?: QualityAssessment;
  displayBox?: { x: number; y: number; width: number; height: number };
  rawBox?: { x: number; y: number; width: number; height: number };
  frameId?: string;
  captureTimestampMs?: number;
  resultAgeMs?: number;
  isStale?: boolean;
  x: number; // percentage [0, 100]
  y: number;
  width: number;
  height: number;
  confidence: number;
  landmarks?: {
    leftEye: { x: number; y: number };
    rightEye: { x: number; y: number };
    noseTip: { x: number; y: number };
    mouthLeft: { x: number; y: number };
    mouthRight: { x: number; y: number };
  };
}

export interface CalibrationLogEntry {
  timestampIso: string;
  timestampMs: number;
  trackId: number;
  cameraPosition: 'front' | 'back';
  activeDetector: 'YuNet' | 'YuNet-InMemory';
  embeddingOrientationMode: 'normal' | 'auto';
  embeddingMirrored: boolean | null;
  detectorConfidence: number;
  faceWidth: number;
  faceHeight: number;
  qualityReason: string | null;
  qualityState: string;
  qualityScore: number;
  top1Score: number | null;
  top1StudentId: string | null;
  top1StudentName: string | null;
  top2Score: number | null;
  top2StudentId: string | null;
  margin: number | null;
  matchState: string;
  orientationNormalWins: number;
  orientationMirroredWins: number;
}

export interface UseCameraDetectionOptions {
  sectionId?: string;
  subject?: string;
  section?: string;
  room?: string;
  slot?: string;
  applicability?: string;
}

export function useCameraDetection(options: UseCameraDetectionOptions) {
  const { sectionId, subject, section } = options;

  // Camera permissions
  const { hasPermission, requestPermission } = useCameraPermission();
  const [permissionDeniedCount, setPermissionDeniedCount] = useState<number>(0);
  const [isRequestingPermission, setIsRequestingPermission] = useState<boolean>(false);

  // App lifecycle
  const [appState, setAppState] = useState<AppStateStatus>(AppState.currentState);
  const [isPaused, setIsPaused] = useState<boolean>(false);
  const [cameraError, setCameraError] = useState<string | null>(null);

  const cameraRef = useRef<Camera>(null);
  const [cameraPosition, setCameraPosition] = useState<'back' | 'front'>('back');
  // Faculty-assisted enrollment can use either lens, so the gallery may contain
  // both orientations. Keep this experiment OFF until device A/B evidence exists.
  const [mirrorRearInputDebug, setMirrorRearInputDebug] = useState(false);
  const [embeddingOrientationMode, setEmbeddingOrientationMode] = useState<'normal' | 'auto'>('auto');
  const backDevice = useCameraDevice('back');
  const frontDevice = useCameraDevice('front');
  const device = cameraPosition === 'back' ? backDevice : frontDevice;

  const isForeground = appState === 'active' || appState === 'unknown';
  const isCameraActive = isForeground && hasPermission && !isPaused && cameraError === null;

  // Viewfinder layout metrics for coordinate mapping
  const [viewfinderLayout, setViewfinderLayout] = useState<{ width: number; height: number }>({
    width: Dimensions.get('window').width,
    height: Math.round(Dimensions.get('window').height * 0.65),
  });

  // Zoom controls
  const [zoom, setZoom] = useState<number>(1.0);
  const minZoom = device?.minZoom ?? 1.0;
  const maxZoom = device?.maxZoom ?? 8.0;
  const neutralZoom = device?.neutralZoom ?? 1.0;

  useEffect(() => {
    if (device) {
      setZoom(device.neutralZoom ?? 1.0);
    }
  }, [device?.id]);

  const zoomPresets = useMemo(() => {
    const presets = [1.0];
    if (maxZoom >= 2.0) presets.push(2.0);
    if (maxZoom >= 3.0) presets.push(3.0);
    if (maxZoom >= 5.0) presets.push(5.0);
    return presets;
  }, [maxZoom]);

  const handleSetZoom = useCallback(
    (targetZoom: number) => {
      const clamped = Math.max(minZoom, Math.min(maxZoom, targetZoom));
      setZoom(clamped);
    },
    [minZoom, maxZoom]
  );

  const handleResetZoom = useCallback(() => {
    setZoom(neutralZoom);
  }, [neutralZoom]);

  // Tap-to-focus
  const [focusPoint, setFocusPoint] = useState<{ x: number; y: number; id: number } | null>(null);
  const [isManualFocus, setIsManualFocus] = useState<boolean>(false);
  const focusReticleAnim = useRef(new Animated.Value(0)).current;
  const autoFocusTimerRef = useRef<any>(null);

  const handleTapToFocus = useCallback(
    async (event: any) => {
      if (!cameraRef.current || !isCameraActive) return;
      const { locationX, locationY } = event.nativeEvent;
      if (typeof locationX !== 'number' || typeof locationY !== 'number') return;

      const pointId = Date.now();
      setFocusPoint({ x: Math.round(locationX), y: Math.round(locationY), id: pointId });
      setIsManualFocus(true);

      focusReticleAnim.setValue(0);
      Animated.sequence([
        Animated.spring(focusReticleAnim, {
          toValue: 1,
          friction: 6,
          tension: 90,
          useNativeDriver: true,
        }),
        Animated.delay(1800),
        Animated.timing(focusReticleAnim, {
          toValue: 0,
          duration: 350,
          useNativeDriver: true,
        }),
      ]).start(() => {
        setFocusPoint((curr) => (curr?.id === pointId ? null : curr));
      });

      if (autoFocusTimerRef.current) clearTimeout(autoFocusTimerRef.current);
      autoFocusTimerRef.current = setTimeout(() => {
        setIsManualFocus(false);
      }, 3500);

      try {
        await cameraRef.current.focus({ x: locationX, y: locationY });
      } catch (err: any) {
        console.warn('[VisionCamera Focus Error]:', err?.message);
      }
    },
    [isCameraActive, focusReticleAnim]
  );

  const handleResetAutoFocus = useCallback(() => {
    setIsManualFocus(false);
    setFocusPoint(null);
    if (autoFocusTimerRef.current) clearTimeout(autoFocusTimerRef.current);
    if (cameraRef.current && viewfinderLayout) {
      cameraRef.current
        .focus({
          x: viewfinderLayout.width / 2,
          y: viewfinderLayout.height / 2,
        })
        .catch(() => {});
    }
  }, [viewfinderLayout]);

  // Perception modules & state
  const [activeDetector, setActiveDetector] = useState<'YuNet' | 'YuNet-InMemory'>('YuNet-InMemory');
  const [analysisPreference, setAnalysisPreference] = useState<'STANDARD_640' | 'LIGHTWEIGHT_320'>('STANDARD_640');
  const [detectedFaces, setDetectedFaces] = useState<DetectedFaceBox[]>([]);
  const [detectionLatencyMs, setDetectionLatencyMs] = useState<number>(0);
  const [detectionCadenceFps, setDetectionCadenceFps] = useState<number>(0);
  const [totalFramesAnalyzed, setTotalFramesAnalyzed] = useState<number>(0);
  const [detailedTimings, setDetailedTimings] = useState<DetailedPerceptionTimings | null>(null);

  // Progressive recognition accumulator
  const accumulatorRef = useRef<ProgressiveRecognitionAccumulator>(
    new ProgressiveRecognitionAccumulator({
      scannerMotionConfig: {
        displacementPanningThreshold: 0.08,
        churnPanningThreshold: 0.40,
        stabilizationRequiredMs: 300,
      },
    })
  );
  const [accumulatedCandidates, setAccumulatedCandidates] = useState<AccumulatedRecognitionCandidate[]>([]);
  const [scannerMotionState, setScannerMotionState] = useState<ScannerStabilityState>('STABLE');

  // Scoped gallery, matcher & embedder
  const sessionGalleryRef = useRef<SessionScopedFaceGallery>(new SessionScopedFaceGallery());
  const matcherRef = useRef<CosineGalleryMatcher>(new CosineGalleryMatcher());
  const embedderRef = useRef<EdgeFaceEmbedder>(new EdgeFaceEmbedder());
  const [isGalleryLoaded, setIsGalleryLoaded] = useState<boolean>(false);
  const [totalRosterCount, setTotalRosterCount] = useState<number>(0);
  const embeddingRetryStateRef = useRef<Map<number, TrackEmbeddingRetryState>>(new Map());
  const winningOrientationByTrackRef = useRef<Map<number, CameraOrientationPreference>>(new Map());
  const matchedStudentByTrackRef = useRef<Map<number, string>>(new Map());
  const winningOrientationByStudentRef = useRef<Map<string, boolean>>(new Map());
  const mostRecentWinningOrientationByCameraRef = useRef<Map<'front' | 'back', boolean>>(new Map());
  const orientationWinsByStudentRef = useRef<Map<string, OrientationWinCount>>(new Map());

  // Calibration logging mode
  const [isCalibrationMode, setIsCalibrationMode] = useState<boolean>(false);
  const calibrationLogsRef = useRef<CalibrationLogEntry[]>([]);
  const [calibrationLogsCount, setCalibrationLogsCount] = useState<number>(0);

  // Tracking state
  const [isTrackingEnabled, setIsTrackingEnabled] = useState<boolean>(true);
  const [trackingCadenceFps, setTrackingCadenceFps] = useState<number>(0);
  const [trackerStats, setTrackerStats] = useState<{
    activeTracks: number;
    confirmedTracks: number;
    coastingTracks: number;
    tentativeTracks: number;
    qualityCounts?: {
      good: number;
      fair: number;
      poor: number;
      unknown: number;
    };
    primaryTrackGeometry?: {
      trackId: number;
      raw?: { x: number; y: number; width: number; height: number };
      tracked: { x: number; y: number; width: number; height: number };
      display: { x: number; y: number; width: number; height: number };
      qualityState?: string;
      primaryReason?: string;
    };
    totalCreated: number;
    totalRetired: number;
    lastStepDurationMs: number;
  }>({
    activeTracks: 0,
    confirmedTracks: 0,
    coastingTracks: 0,
    tentativeTracks: 0,
    totalCreated: 0,
    totalRetired: 0,
    lastStepDurationMs: 0,
  });

  // Telemetry queue refs
  const frameSeqRef = useRef<number>(0);
  const lastRenderedFrameSeqRef = useRef<number>(0);
  const inFlightCountRef = useRef<number>(0);
  const droppedFramesCountRef = useRef<number>(0);
  const staleFramesCountRef = useRef<number>(0);
  const staleClearTimerRef = useRef<any>(null);
  const activeTimerRef = useRef<any>(null);

  const [displayedFrameId, setDisplayedFrameId] = useState<string>('N/A');
  const [resultAgeMs, setResultAgeMs] = useState<number>(0);
  const [captureToResultMs, setCaptureToResultMs] = useState<number>(0);
  const [queueDepth, setQueueDepth] = useState<number>(0);
  const [droppedFramesCount, setDroppedFramesCount] = useState<number>(0);
  const [staleFramesCount, setStaleFramesCount] = useState<number>(0);

  const isDetectingRef = useRef(false);
  const lastFrameTimeRef = useRef(Date.now());
  const lastDiagnosticUpdateMsRef = useRef(0);
  const lastTimingUpdateMsRef = useRef(0);

  // Quality gate & tracker instances
  const qualityGate = useMemo(() => new FaceQualityGate(), []);
  const tracker = useMemo(
    () =>
      new TemporalCentroidTracker(
        {
          iouThreshold: 0.30,
          centroidDistanceThreshold: 0.18,
          sizeRatioThreshold: 0.40,
          minHitsToConfirm: 2,
          maxCoastDurationMs: 850,
          smoothingAlpha: 0.40,
          smoothingAlphaDimension: 0.18,
          velocityDamping: 0.92,
          targetDisplayAspectRatio: 0.75,
        },
        qualityGate
      ),
    [qualityGate]
  );

  // Dynamic preview format policy
  const policyDecision = useMemo(() => {
    if (!device) return null;
    return selectBestPreviewFormat(
      device,
      'auto',
      ANALYSIS_RESOLUTIONS[analysisPreference]
    );
  }, [device, analysisPreference]);

  const format = policyDecision?.selectedFormat;

  const yunetDetector = useMemo(
    () =>
      new YuNetDetector(
        0.35,
        0.3,
        policyDecision?.analysisConfig.targetWidth || 640,
        policyDecision?.analysisConfig.targetHeight || 640
      ),
    [policyDecision]
  );

  const directDetector = useMemo(
    () => new DirectOnDeviceDetector(null, 0.35),
    []
  );
  const latestIosFrameHandleIdRef = useRef<string | null>(null);

  const handleIosFrameDetected = useCallback(
    (payload: IosNativeFramePayload) => {
      latestIosFrameHandleIdRef.current = payload.frameHandleId || payload.frameId;
      directDetector.ingestIosFramePayload(payload);
    },
    [directDetector]
  );

  const { frameProcessor: iosFrameProcessor } = useIosPerceptionFrameProcessor({
    enabled: Platform.OS === 'ios' && isCameraActive && activeDetector === 'YuNet-InMemory',
    minIntervalMs: 120,
    minConfidence: 0.35,
    inputSize: 640,
    onFrameDetected: handleIosFrameDetected,
  });

  // Gallery initialization
  useEffect(() => {
    let isCancelled = false;

    async function initClassGallery() {
      try {
        // Load native models and local gallery before doing network refreshes.
        // Otherwise the first recognition waits for model initialization and
        // a slow roster/gallery request even when usable cached data exists.
        await Promise.all([
          embedderRef.current.initialize(),
          directDetector.initialize(),
        ]);
        const assignmentId = sectionId || '';
        const token = SessionStore.getToken();

        const sessionScope: AttendanceSessionScope = {
          attendanceSessionId: `sess_${assignmentId}_${Date.now()}`,
          academicTermId: '2026-FALL-SEM5',
          courseOfferingId: assignmentId,
          subject: subject || 'Data Structures',
          classId: section || 'CSE 3A',
          section: section || '3A',
          sessionDate: new Date().toISOString().split('T')[0],
        };

        const cachedRoster = await RosterRepository.getCachedRoster(assignmentId);
        const studentIds = cachedRoster.map((s) => s.studentUserId);
        if (!isCancelled) {
          setTotalRosterCount(studentIds.length);
        }

        const gallery = await GallerySyncService.loadSessionScopedGallery(
          sessionScope,
          studentIds,
          'EdgeFace-XS-v1'
        );

        if (!isCancelled) {
          sessionGalleryRef.current = gallery;
          setIsGalleryLoaded(true);
          if (gallery.size > 0 && gallery.size > studentIds.length) {
            setTotalRosterCount(gallery.size);
          }
        }

        // Refresh in the background after recognition can use the local cache.
        if (token && assignmentId) {
          void (async () => {
            try {
              await Promise.all([
                RosterRepository.syncAssignmentRoster(assignmentId, token),
                GallerySyncService.syncAssignmentGallery(assignmentId, token),
              ]);
              const [freshRoster] = await Promise.all([
                RosterRepository.getCachedRoster(assignmentId),
              ]);
              const freshGallery = await GallerySyncService.loadSessionScopedGallery(
                sessionScope,
                freshRoster.map((student) => student.studentUserId),
                'EdgeFace-XS-v1'
              );
              if (!isCancelled) {
                sessionGalleryRef.current = freshGallery;
                setTotalRosterCount(freshRoster.length);
              }
            } catch (syncErr) {
              console.warn('[GALLERY_SYNC] Background refresh warning:', syncErr);
            }
          })();
        }
      } catch (err) {
        console.warn('[GALLERY_INIT] Error initializing class gallery:', err);
      }
    }

    initClassGallery();
    return () => {
      isCancelled = true;
    };
  }, [sectionId, subject, section]);

  // AppState listener
  useEffect(() => {
    const subscription = AppState.addEventListener('change', (next) => {
      setAppState(next);
    });
    return () => subscription.remove();
  }, []);

  // Camera permissions
  useEffect(() => {
    if (!hasPermission && permissionDeniedCount === 0) {
      handleRequestPermission();
    }
  }, [hasPermission]);

  const handleRequestPermission = async () => {
    setIsRequestingPermission(true);
    try {
      const granted = await requestPermission();
      if (!granted) {
        setPermissionDeniedCount((prev) => prev + 1);
      } else {
        setCameraError(null);
      }
    } catch (err: any) {
      setCameraError(err?.message || 'Permission request failed');
    } finally {
      setIsRequestingPermission(false);
    }
  };

  const handleTogglePause = () => {
    setIsPaused((prev) => !prev);
  };

  const handleSwitchCamera = () => {
    setCameraPosition((prev) => (prev === 'back' ? 'front' : 'back'));
  };

  const handleCameraError = useCallback((error: any) => {
    console.error('[VisionCamera Error]:', error);
    setCameraError(error?.message || 'Camera capture failed');
  }, []);

  // 30 FPS Presentation Ticker for tracking
  useEffect(() => {
    if (!isCameraActive || !isTrackingEnabled) return;

    let isMounted = true;
    let lastTickTime = Date.now();

    const tickTracking = () => {
      if (!isMounted) return;
      const now = Date.now();
      const deltaMs = now - lastTickTime;
      lastTickTime = now;
      if (deltaMs > 0) {
        const fps = Math.min(60, Math.round(1000 / deltaMs));
        setTrackingCadenceFps((prev) => (prev === 0 ? fps : Math.round(prev * 0.8 + fps * 0.2)));
      }

      const activeTracks = tracker.step(now);
      const stats = tracker.getDiagnostics();
      if (now - lastDiagnosticUpdateMsRef.current >= 250) {
        setTrackerStats(stats);
        lastDiagnosticUpdateMsRef.current = now;
      }

      const mapped: DetectedFaceBox[] = activeTracks.map((t) => {
        const b = t.boundingBox;
        const db = t.displayBox || t.boundingBox;
        const isCoasting = t.timeSinceLastSeenMs > 250;
        const lm = t.landmarks;
        return {
          id: `track_${t.trackId}`,
          trackId: t.trackId,
          trackingState: isCoasting ? 'coasting' : t.isConfirmed ? 'confirmed' : 'tentative',
          isConfirmed: t.isConfirmed,
          quality: t.quality,
          displayBox: {
            x: Math.max(0, Math.min(100, db.x * 100)),
            y: Math.max(0, Math.min(100, db.y * 100)),
            width: Math.max(0, Math.min(100, db.width * 100)),
            height: Math.max(0, Math.min(100, db.height * 100)),
          },
          rawBox: {
            x: Math.max(0, Math.min(100, b.x * 100)),
            y: Math.max(0, Math.min(100, b.y * 100)),
            width: Math.max(0, Math.min(100, b.width * 100)),
            height: Math.max(0, Math.min(100, b.height * 100)),
          },
          frameId: `track_${t.trackId}_${now}`,
          captureTimestampMs: now - t.timeSinceLastSeenMs,
          resultAgeMs: t.timeSinceLastSeenMs,
          isStale: isCoasting,
          x: Math.max(0, Math.min(100, db.x * 100)),
          y: Math.max(0, Math.min(100, db.y * 100)),
          width: Math.max(0, Math.min(100, db.width * 100)),
          height: Math.max(0, Math.min(100, db.height * 100)),
          confidence: t.confidence,
          landmarks: lm
            ? {
                leftEye: { x: (lm.leftEye?.x || 0) * 100, y: (lm.leftEye?.y || 0) * 100 },
                rightEye: { x: (lm.rightEye?.x || 0) * 100, y: (lm.rightEye?.y || 0) * 100 },
                noseTip: { x: (lm.noseTip?.x || 0) * 100, y: (lm.noseTip?.y || 0) * 100 },
                mouthLeft: { x: (lm.mouthLeft?.x || 0) * 100, y: (lm.mouthLeft?.y || 0) * 100 },
                mouthRight: { x: (lm.mouthRight?.x || 0) * 100, y: (lm.mouthRight?.y || 0) * 100 },
              }
            : undefined,
        };
      });

      setDetectedFaces(mapped);
    };

    const intervalId = setInterval(tickTracking, 33);
    return () => {
      isMounted = false;
      clearInterval(intervalId);
    };
  }, [isCameraActive, isTrackingEnabled, tracker, viewfinderLayout]);

  // Continuous non-blocking face detection cycle
  useEffect(() => {
    if (!isCameraActive) {
      setDetectedFaces([]);
      latestIosFrameHandleIdRef.current = null;
      directDetector.clearIosFrameBuffer();
      return;
    }

    let isMounted = true;

    const runDetection = async () => {
      if (!isMounted || !isCameraActive) return;

      if (isDetectingRef.current || inFlightCountRef.current > 0) {
        droppedFramesCountRef.current += 1;
        setDroppedFramesCount(droppedFramesCountRef.current);
        const delayMs = activeDetector === 'YuNet-InMemory' ? 20 : 50;
        activeTimerRef.current = setTimeout(runDetection, delayMs);
        return;
      }

      isDetectingRef.current = true;
      inFlightCountRef.current = 1;
      setQueueDepth(1);

      frameSeqRef.current += 1;
      const thisFrameSeq = frameSeqRef.current;
      const frameId = `f_${thisFrameSeq}_${Date.now()}`;
      const captureStart = performance.now();
      const captureStartWall = Date.now();

      try {
        if (cameraRef.current) {
          let detections: FaceDetectionResult[] = [];
          let timings: DetailedPerceptionTimings | undefined;
          let acquisitionMs = 0;

          if (activeDetector === 'YuNet-InMemory') {
            if (Platform.OS !== 'ios') {
              const nodeHandle = findNodeHandle(cameraRef.current);
              if (nodeHandle) {
                directDetector.setCameraTag(nodeHandle);
              }
              // VisionCamera mirrors the front preview, which is also the orientation
              // used during existing front-camera enrollment. Mirror rear frames to match it.
              directDetector.setMirrorInputHorizontally(cameraPosition === 'back' && mirrorRearInputDebug);
            }
            // yunet_2023mar.onnx declares static [1, 3, 640, 640] tensor dimensions on Android and iOS
            directDetector.setInferenceSize(640);

            const rawFrame: RawFrame = {
              width: viewfinderLayout.width,
              height: viewfinderLayout.height,
              format: 'rgba',
              timestampMs: captureStartWall,
              captureTimestampMs: captureStartWall,
              data: Platform.OS === 'ios' ? 'ios_frame_handle' : '',
              rotationDegrees: 0,
              frameId,
            };

            const directResult = await directDetector.detectFacesDetailed(rawFrame);
            if (Platform.OS === 'ios' && directResult.skippedDuplicateFrame) {
              return;
            }
            if (directResult.frameHandleId) {
              latestIosFrameHandleIdRef.current = directResult.frameHandleId;
            }
            detections = directResult.results;
            timings = directResult.timings;
            acquisitionMs = timings?.frameAcquisitionMs ?? 0;
          } else {
            const snap = await cameraRef.current.takeSnapshot({ quality: 80 });
            const captureEnd = performance.now();
            acquisitionMs = Math.round(captureEnd - captureStart);

            if (snap?.path && isMounted && isCameraActive) {
              const rawFrame: RawFrame = {
                width: snap.width,
                height: snap.height,
                format: 'jpeg',
                timestampMs: captureStartWall,
                captureTimestampMs: captureStartWall,
                data: snap.path,
                uri: 'file://' + snap.path,
                rotationDegrees: 0,
                frameId,
              };

              const res = await yunetDetector.detectFacesDetailed(rawFrame);
              detections = res.results;
              timings = res.timings;
            } else {
              return;
            }
          }

          if (thisFrameSeq <= lastRenderedFrameSeqRef.current) {
            staleFramesCountRef.current += 1;
            setStaleFramesCount(staleFramesCountRef.current);
            return;
          }
          lastRenderedFrameSeqRef.current = thisFrameSeq;

          if (isMounted) {
            const renderWallTime = Date.now();
            const totalE2EMs = Math.round(performance.now() - captureStart);
            if (timings) timings.jsRenderMs = totalE2EMs;
            const ageMs = Math.round(renderWallTime - captureStartWall);
            const capToResult = timings?.captureToResultLatencyMs ?? totalE2EMs;

            setDisplayedFrameId(frameId);
            setResultAgeMs(ageMs);
            setCaptureToResultMs(capToResult);
            setTotalFramesAnalyzed((prev) => prev + 1);

            const inferMs = timings?.serverInferenceMs || (detections[0]?.latencyMs ?? 0);
            setDetectionLatencyMs(inferMs || totalE2EMs);


            const now = Date.now();
            const deltaMs = now - lastFrameTimeRef.current;
            lastFrameTimeRef.current = now;
            if (deltaMs > 0) {
              const instantaneousFps = Math.min(30, Math.round(1000 / deltaMs));
              setDetectionCadenceFps((prev) =>
                prev === 0 ? instantaneousFps : Math.round(prev * 0.7 + instantaneousFps * 0.3)
              );
            }

            // Temporal tracker update
            if (isTrackingEnabled) {
              // Detection boxes are normalized to the actual preview after native
              // aspect-ratio letterboxing. Scale width quality thresholds for wide
              // previews so a face with the same pixel width is not judged smaller.
              tracker.update(detections, captureStartWall);
              const currentStats = tracker.getDiagnostics();
              if (captureStartWall - lastDiagnosticUpdateMsRef.current >= 250) {
                setTrackerStats(currentStats);
                lastDiagnosticUpdateMsRef.current = captureStartWall;
              }

              const confirmedTracks = tracker.getConfirmedTracks();
              const frameCandidates: RecognitionCandidate[] = [];
              const pendingOrientationUpdates: Array<{ studentId: string; mirrored: boolean }> = [];

            if (sessionGalleryRef.current.size > 0) {
              const targetRes = ANALYSIS_RESOLUTIONS[analysisPreference];
              const analysisW = targetRes.targetWidth;
              const analysisH = targetRes.targetHeight;

              const dueTracks = confirmedTracks
                .filter((track) => isEmbeddingRetryDue(track, embeddingRetryStateRef.current, captureStartWall))
                .slice(0, 4);
              const tracksForEmbedding: typeof dueTracks = [];
              const qualityByTrack = new Map<number, QualityAssessment>();
              for (const track of dueTracks) {
                const quality = qualityGate.evaluate(
                  track.boundingBox,
                  track.landmarks,
                  track.confidence,
                  undefined,
                  undefined,
                  Math.max(1, viewfinderLayout.width),
                  Math.max(1, viewfinderLayout.height)
                );

                if (quality.state === 'POOR') {
                  if (isCalibrationMode) {
                    const entry: CalibrationLogEntry = {
                      timestampIso: new Date(captureStartWall).toISOString(),
                      timestampMs: captureStartWall,
                      trackId: track.trackId,
                      cameraPosition,
                      activeDetector,
                      embeddingOrientationMode,
                      embeddingMirrored: null,
                      detectorConfidence: track.confidence,
                      faceWidth: track.boundingBox.width,
                      faceHeight: track.boundingBox.height,
                      qualityReason: quality.primaryReason ?? null,
                      qualityState: quality.state,
                      qualityScore: quality.score,
                      top1Score: null,
                      top1StudentId: null,
                      top1StudentName: null,
                      top2Score: null,
                      top2StudentId: null,
                      margin: null,
                      matchState: 'POOR_QUALITY',
                      orientationNormalWins: 0,
                      orientationMirroredWins: 0,
                    };
                    calibrationLogsRef.current.push(entry);
                    setCalibrationLogsCount(calibrationLogsRef.current.length);
                  }
                  continue;
                }
                tracksForEmbedding.push(track);
                qualityByTrack.set(track.trackId, quality);
              }

              let batchEmbeddings: Float32Array[] | null = null;
              const batchCameraTag = findNodeHandle(cameraRef.current);
              const batchHandle: number | string | null =
                Platform.OS === 'ios'
                  ? (latestIosFrameHandleIdRef.current || directDetector.getLatestIosFrameHandleId())
                  : batchCameraTag;
              const baseMirrorCrop = cameraPosition === 'back' && mirrorRearInputDebug;
              const mirrorCropByTrack = new Map<number, boolean>();
              for (const track of tracksForEmbedding) {
                const trackPreference = winningOrientationByTrackRef.current.get(track.trackId);
                const priorStudentId = matchedStudentByTrackRef.current.get(track.trackId);
                const studentPreference = priorStudentId
                  ? winningOrientationByStudentRef.current.get(`${cameraPosition}:${priorStudentId}`)
                  : undefined;
                const preferredMirror = resolveOrientationForMode(
                  embeddingOrientationMode,
                  cameraPosition,
                  trackPreference,
                  studentPreference,
                  mostRecentWinningOrientationByCameraRef.current.get(cameraPosition),
                  baseMirrorCrop,
                );
                mirrorCropByTrack.set(track.trackId, preferredMirror);
              }
              if (tracksForEmbedding.length > 0 && batchHandle != null) {
                const embeddingStart = performance.now();
                try {
                  batchEmbeddings = await embedderRef.current.embedCameraBatch(
                    batchHandle,
                    tracksForEmbedding.map((track) => ({
                      box: track.boundingBox,
                      landmarks: track.landmarks,
                      mirrorSourceHorizontally:
                        Platform.OS === 'ios'
                          ? false
                          : (mirrorCropByTrack.get(track.trackId) ?? baseMirrorCrop),
                    })),
                  );
                } catch (batchError) {
                  console.warn('[MATCHER] Batched embedding unavailable; using single-face fallback:', batchError);
                }
                if (timings) {
                  timings.embeddingMs = (timings.embeddingMs || 0) + (performance.now() - embeddingStart);
                }
              }

              // If the native batch endpoint is absent, retain the previous single-face path.
              if (!batchEmbeddings) {
                batchEmbeddings = [];
                for (const track of tracksForEmbedding) {
                  const fallback = await embedderRef.current.embed({
                    frame: {
                      width: analysisW,
                      height: analysisH,
                      format: 'rgba',
                      timestampMs: captureStartWall,
                      data: Platform.OS === 'ios' ? 'ios_frame_handle' : new Uint8Array(64),
                      frameId: typeof batchHandle === 'string' ? batchHandle : undefined,
                      rotationDegrees: 0,
                    },
                    box: track.boundingBox,
                    landmarks: track.landmarks,
                    cameraTag: typeof batchHandle === 'number' ? batchHandle : batchCameraTag,
                  }, true);
                  batchEmbeddings.push(fallback.embedding);
                }
              }

              const normalMatches = batchEmbeddings.map((embedding) => {
                const matchingStart = performance.now();
                const match = matcherRef.current.findMatch(
                  embedding,
                  sessionGalleryRef.current,
                  BIOMETRIC_CONFIG.COSINE_SIMILARITY_THRESHOLD,
                  BIOMETRIC_CONFIG.TOP2_MARGIN_THRESHOLD,
                  EDGEFACE_XS_MANIFEST
                );
                if (timings) timings.matchingMs = (timings.matchingMs || 0) + performance.now() - matchingStart;
                return match;
              });

              const mirroredRetryIndices =
                Platform.OS === 'ios' || embeddingOrientationMode !== 'auto'
                  ? []
                  : normalMatches.flatMap((match, index) =>
                      needsMirroredRetry(match, BIOMETRIC_CONFIG.COSINE_SIMILARITY_THRESHOLD) ? [index] : []);
              const mirroredMatches = new Map<number, ReturnType<typeof matcherRef.current.findMatch>>();
              if (mirroredRetryIndices.length > 0 && batchCameraTag != null) {
                const alternateStart = performance.now();
                try {
                  const alternateEmbeddings = await embedderRef.current.embedCameraBatch(
                    batchCameraTag,
                    mirroredRetryIndices.map((index) => {
                      const track = tracksForEmbedding[index];
                      return {
                        box: track.boundingBox,
                        landmarks: track.landmarks,
                        mirrorSourceHorizontally: !(mirrorCropByTrack.get(track.trackId) ?? baseMirrorCrop),
                      };
                    }),
                  );
                  alternateEmbeddings.forEach((embedding, alternateIndex) => {
                    const matchingStart = performance.now();
                    const match = matcherRef.current.findMatch(
                      embedding,
                      sessionGalleryRef.current,
                      BIOMETRIC_CONFIG.COSINE_SIMILARITY_THRESHOLD,
                      BIOMETRIC_CONFIG.TOP2_MARGIN_THRESHOLD,
                      EDGEFACE_XS_MANIFEST
                    );
                    if (timings) timings.matchingMs = (timings.matchingMs || 0) + performance.now() - matchingStart;
                    mirroredMatches.set(mirroredRetryIndices[alternateIndex], match);
                  });
                } catch (alternateError) {
                  console.warn('[MATCHER] Mirrored-orientation retry failed:', alternateError);
                } finally {
                  if (timings) timings.embeddingMs = (timings.embeddingMs || 0) + performance.now() - alternateStart;
                }
              }

              for (const [trackIndex, track] of tracksForEmbedding.entries()) {
                const quality = qualityByTrack.get(track.trackId)!;
                try {
                  const normalMatch = normalMatches[trackIndex];
                  const alternateMatch = mirroredMatches.get(trackIndex);
                  const match = alternateMatch
                    ? chooseHigherOrientationScore(normalMatch, alternateMatch)
                    : normalMatch;
                  const primaryMirror = mirrorCropByTrack.get(track.trackId) ?? baseMirrorCrop;
                  const alternateWon = Boolean(alternateMatch && match === alternateMatch);
                  const winningMirror = alternateWon ? !primaryMirror : primaryMirror;
                  const winningOrientation = winningMirror ? 'mirrored' : 'normal';

                  winningOrientationByTrackRef.current.set(track.trackId, {
                    cameraPosition,
                    mirrorSourceHorizontally: winningMirror,
                  });
                  recordEmbeddingRetryResult(
                    embeddingRetryStateRef.current,
                    track.trackId,
                    match.matchState === 'UNMATCHED',
                  );
                  if (match.matchState === 'MATCHED' && match.studentUserId) {
                    matchedStudentByTrackRef.current.set(track.trackId, match.studentUserId);
                    recordOrientationWin(
                      orientationWinsByStudentRef.current,
                      match.studentUserId,
                      winningMirror,
                    );
                  }

                  // Calibration mode logging
                  if (isCalibrationMode) {
                    const entry: CalibrationLogEntry = {
                      timestampIso: new Date(captureStartWall).toISOString(),
                      timestampMs: captureStartWall,
                      trackId: track.trackId,
                      cameraPosition,
                      activeDetector,
                      embeddingOrientationMode,
                      embeddingMirrored: winningMirror,
                      detectorConfidence: track.confidence,
                      faceWidth: track.boundingBox.width,
                      faceHeight: track.boundingBox.height,
                      qualityReason: quality.primaryReason ?? null,
                      qualityState: quality.state,
                      qualityScore: quality.score,
                      top1Score: match.similarityScore ?? null,
                      top1StudentId: match.studentUserId ?? null,
                      top1StudentName: match.studentName ?? null,
                      top2Score: match.top2SimilarityScore ?? null,
                      top2StudentId: match.top2StudentUserId ?? null,
                      margin: match.top2Margin ?? null,
                      matchState: match.matchState ?? 'UNKNOWN',
                      orientationNormalWins: match.studentUserId
                        ? orientationWinsByStudentRef.current.get(match.studentUserId)?.normalWins ?? 0
                        : 0,
                      orientationMirroredWins: match.studentUserId
                        ? orientationWinsByStudentRef.current.get(match.studentUserId)?.mirroredWins ?? 0
                        : 0,
                    };
                    calibrationLogsRef.current.push(entry);
                    setCalibrationLogsCount(calibrationLogsRef.current.length);
                  }

                  console.log(
                    `[MATCHER] camera=${cameraPosition} track=${track.trackId} orientation=${winningOrientation} top1Cosine=${match.similarityScore?.toFixed(4) ?? 'n/a'} state=${match.matchState ?? 'UNKNOWN'}`
                  );
                  if (match && match.isConfident && match.matchState === 'MATCHED' && match.studentUserId) {
                    console.log(`[MATCHER] MATCHED student ${match.studentUserId} (${match.studentName}) score=${match.similarityScore}`);
                    frameCandidates.push({
                      trackId: track.trackId,
                      match,
                      qualityScore: quality.score,
                      detectedAtMs: captureStartWall,
                      consecutiveConfirmations: track.ageInFrames || 1,
                      isConfirmed: true,
                    });
                    pendingOrientationUpdates.push({ studentId: match.studentUserId, mirrored: winningMirror });
                  } else if (match) {
                    console.log(`[MATCHER] Track ${track.trackId}: state=${match.matchState} score=${match.similarityScore?.toFixed(3)} reason=${match.diagnosticReason || 'none'}`);
                  }
                } catch (embErr) {
                  console.warn(`[MATCHER] Error processing track ${track.trackId}:`, embErr);
                }
              }
            }

            accumulatorRef.current.processFrameCandidates(frameCandidates, confirmedTracks, captureStartWall);
            const metrics = accumulatorRef.current.getScannerMetrics();
            setScannerMotionState(metrics.state);
            const accumulatedCandidates = accumulatorRef.current.getAccumulatedCandidates();
            const admittedStudents = new Set(accumulatedCandidates.map((candidate) => candidate.studentUserId));
            for (const update of pendingOrientationUpdates) {
              if (!admittedStudents.has(update.studentId)) continue;
              recordMostRecentOrientation(mostRecentWinningOrientationByCameraRef.current, cameraPosition, update.mirrored);
              winningOrientationByStudentRef.current.set(`${cameraPosition}:${update.studentId}`, update.mirrored);
            }
            setAccumulatedCandidates(accumulatedCandidates);
          } else {
            const mappedBoxes: DetectedFaceBox[] = detections.map((d, index) => {
              const b = d.boundingBox;
              const xPct = b.x * 100;
              const yPct = b.y * 100;
              const wPct = b.width * 100;
              const hPct = b.height * 100;

              let mappedLandmarks: DetectedFaceBox['landmarks'] = undefined;
              if (d.landmarks) {
                const lm = d.landmarks as any;
                const leftEye = lm.leftEye || {};
                const rightEye = lm.rightEye || {};
                const noseTip = lm.noseTip || {};
                const mouthLeft = lm.mouthLeft || lm.leftMouth || {};
                const mouthRight = lm.mouthRight || lm.rightMouth || {};

                mappedLandmarks = {
                  leftEye: { x: (leftEye.x ?? 0) * 100, y: (leftEye.y ?? 0) * 100 },
                  rightEye: { x: (rightEye.x ?? 0) * 100, y: (rightEye.y ?? 0) * 100 },
                  noseTip: { x: (noseTip.x ?? 0) * 100, y: (noseTip.y ?? 0) * 100 },
                  mouthLeft: { x: (mouthLeft.x ?? 0) * 100, y: (mouthLeft.y ?? 0) * 100 },
                  mouthRight: { x: (mouthRight.x ?? 0) * 100, y: (mouthRight.y ?? 0) * 100 },
                };
              }

              return {
                id: `face_${index}_${Math.round(b.x * 1000)}`,
                displayBox: { x: b.x, y: b.y, width: b.width, height: b.height },
                rawBox: { x: b.x, y: b.y, width: b.width, height: b.height },
                frameId,
                captureTimestampMs: captureStartWall,
                resultAgeMs: ageMs,
                isStale: false,
                x: Math.max(0, Math.min(100, xPct)),
                y: Math.max(0, Math.min(100, yPct)),
                width: Math.max(0, Math.min(100, wPct)),
                height: Math.max(0, Math.min(100, hPct)),
                confidence: d.confidence,
                landmarks: mappedLandmarks,
              };
            });

            setDetectedFaces(mappedBoxes);
            if (staleClearTimerRef.current) clearTimeout(staleClearTimerRef.current);
            staleClearTimerRef.current = setTimeout(() => {
              if (isMounted) {
                setDetectedFaces([]);
              }
            }, 900);
          }

          if (timings && captureStartWall - lastTimingUpdateMsRef.current >= 250) {
            timings.jsRenderMs = performance.now() - captureStart;
            setDetailedTimings({ ...timings });
            lastTimingUpdateMsRef.current = captureStartWall;
          }
        }
      }
    } catch (err: any) {
        console.warn('[DETECTION_LOOP] Error during frame detection:', err?.message || err);
      } finally {
        isDetectingRef.current = false;
        inFlightCountRef.current = Math.max(0, inFlightCountRef.current - 1);
        setQueueDepth(inFlightCountRef.current);

        if (isMounted && isCameraActive) {
          const delayMs = activeDetector === 'YuNet-InMemory' ? 25 : 60;
          activeTimerRef.current = setTimeout(runDetection, delayMs);
        }
      }
    };

    activeTimerRef.current = setTimeout(runDetection, 300);

    return () => {
      isMounted = false;
      if (activeTimerRef.current) clearTimeout(activeTimerRef.current);
      if (staleClearTimerRef.current) clearTimeout(staleClearTimerRef.current);
    };
  }, [
    isCameraActive,
    activeDetector,
    cameraPosition,
    mirrorRearInputDebug,
    setMirrorRearInputDebug,
    embeddingOrientationMode,
    setEmbeddingOrientationMode,
    yunetDetector,
    directDetector,
    viewfinderLayout,
    isCalibrationMode,
    isTrackingEnabled,
  ]);

  // Export calibration log as CSV via saveReportFile
  const exportCalibrationCsv = useCallback(async (): Promise<string> => {
    const logs = calibrationLogsRef.current;
    if (logs.length === 0) {
      Alert.alert('Calibration Log Empty', 'No calibration samples have been recorded yet.');
      return '';
    }

    const headers = [
      'timestamp_iso',
      'timestamp_ms',
      'track_id',
      'camera_position',
      'active_detector',
      'embedding_orientation_mode',
      'embedding_mirrored',
      'detector_confidence',
      'face_width_normalized',
      'face_height_normalized',
      'quality_reason',
      'quality_state',
      'quality_score',
      'top1_score',
      'top1_student_id',
      'top1_student_name',
      'top2_score',
      'top2_student_id',
      'margin',
      'match_state',
      'orientation_normal_wins',
      'orientation_mirrored_wins',
    ].join(',');

    const rows = logs.map((e) =>
      [
        e.timestampIso,
        e.timestampMs,
        e.trackId,
        e.cameraPosition,
        e.activeDetector,
        e.embeddingOrientationMode,
        e.embeddingMirrored === null ? '' : e.embeddingMirrored,
        e.detectorConfidence.toFixed(4),
        e.faceWidth.toFixed(4),
        e.faceHeight.toFixed(4),
        e.qualityReason || '',
        e.qualityState,
        e.qualityScore.toFixed(4),
        e.top1Score !== null ? e.top1Score.toFixed(4) : '',
        e.top1StudentId || '',
        `"${(e.top1StudentName || '').replace(/"/g, '""')}"`,
        e.top2Score !== null ? e.top2Score.toFixed(4) : '',
        e.top2StudentId || '',
        e.margin !== null ? e.margin.toFixed(4) : '',
        e.matchState,
        e.orientationNormalWins,
        e.orientationMirroredWins,
      ].join(',')
    );

    const csvContent = [headers, ...rows].join('\n');
    const fileName = `klasio_calibration_${Date.now()}.csv`;
    try {
      const savedPath = await saveReportFile(fileName, csvContent, 'text/csv');
      Alert.alert(
        'Calibration Exported',
        `Exported ${logs.length} calibration samples successfully.\nFile: ${fileName}`
      );
      return savedPath;
    } catch (err: any) {
      Alert.alert('Export Failed', err?.message || 'Could not save CSV report file.');
      return '';
    }
  }, []);

  const clearCalibrationLogs = useCallback(() => {
    calibrationLogsRef.current = [];
    setCalibrationLogsCount(0);
  }, []);

  // Compute on-screen hints:
  // Hints: too dark, too far, face too small, hold steady, and "N of M roster students seen so far"
  const { activeHints, primaryHint } = useMemo(() => {
    const hints: string[] = [];

    // 1. Hold steady check
    if (scannerMotionState === 'PANNING') {
      hints.push('hold steady');
    }

    // Check detected face metrics
    if (detectedFaces.length > 0) {
      const smallFaces = detectedFaces.filter(
        (f) =>
          (f.rawBox && (f.rawBox.width < 0.08 || f.rawBox.height < 0.09)) ||
          f.width < 8 ||
          f.quality?.primaryReason === 'TOO_SMALL'
      );
      if (smallFaces.length > 0) {
        hints.push('face too small');
        hints.push('too far');
      }

      const darkFaces = detectedFaces.filter(
        (f) =>
          f.quality?.primaryReason === 'LOW_VISIBILITY' ||
          (f.quality?.score !== undefined && f.quality.score < 0.40 && f.quality.state === 'POOR')
      );
      if (darkFaces.length > 0) {
        hints.push('too dark');
      }
    }

    let primary: string | null = null;
    if (hints.includes('hold steady')) {
      primary = '⚠️ Camera moving too fast — hold steady';
    } else if (hints.includes('too dark')) {
      primary = '🌙 Lighting too dark — point towards light';
    } else if (hints.includes('too far') || hints.includes('face too small')) {
      primary = '🔍 Face too small — move closer to students';
    }

    return { activeHints: hints, primaryHint: primary };
  }, [scannerMotionState, detectedFaces]);

  const rosterStats = useMemo(() => {
    const recognizedCount = accumulatedCandidates.length;
    const total = Math.max(recognizedCount, totalRosterCount);
    return {
      recognizedCount,
      totalRosterCount: total,
      message: `${recognizedCount} of ${total} roster students seen so far`,
    };
  }, [accumulatedCandidates.length, totalRosterCount]);

  const getAccumulatedCandidates = useCallback(() => {
    return accumulatorRef.current.getAccumulatedCandidates();
  }, []);

  return {
    cameraRef,
    device,
    format,
    cameraPosition,
    mirrorRearInputDebug,
    embeddingOrientationMode,
    setEmbeddingOrientationMode,
    setMirrorRearInputDebug,
    handleSwitchCamera,
    isCameraActive,
    isPaused,
    handleTogglePause,
    hasPermission,
    isRequestingPermission,
    handleRequestPermission,
    cameraError,
    handleCameraError,

    // Layout & Focus
    viewfinderLayout,
    setViewfinderLayout,
    focusPoint,
    focusReticleAnim,
    isManualFocus,
    handleTapToFocus,
    handleResetAutoFocus,

    // Zoom
    zoom,
    zoomPresets,
    handleSetZoom,
    handleResetZoom,

    // Perception & Detections
    detectedFaces,
    accumulatedCandidates,
    scannerMotionState,
    activeDetector,
    setActiveDetector,
    analysisPreference,
    setAnalysisPreference,
    isTrackingEnabled,
    setIsTrackingEnabled,

    // Telemetry
    detectionLatencyMs,
    detectionCadenceFps,
    trackingCadenceFps,
    totalFramesAnalyzed,
    detailedTimings,
    trackerStats,
    displayedFrameId,
    resultAgeMs,
    captureToResultMs,
    queueDepth,
    droppedFramesCount,
    staleFramesCount,

    // Calibration
    isCalibrationMode,
    setIsCalibrationMode,
    calibrationLogsCount,
    exportCalibrationCsv,
    clearCalibrationLogs,

    // Hints & Roster
    activeHints,
    primaryHint,
    rosterStats,
    getAccumulatedCandidates,
    isGalleryLoaded,
    iosFrameProcessor,
  };
}
