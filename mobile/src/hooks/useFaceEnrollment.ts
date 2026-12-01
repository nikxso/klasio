import { useState, useRef, useCallback, useEffect, useMemo } from 'react';
import { Alert, Platform, findNodeHandle } from 'react-native';
import { Camera } from 'react-native-vision-camera';

import { API_BASE_URL } from '@/config/api';
import { SessionStore } from '@/storage/sessionStore';
import { RosterRepository } from '@/storage/rosterRepository';
import {
  GuidedFaceEnrollmentController,
  EdgeFaceEmbedder,
  DirectOnDeviceDetector,
  EDGEFACE_XS_MANIFEST,
  FaceQualityGate,
} from '@/lab';
import type {
  RawFrame,
  FaceDetectionResult,
  StudentEnrollmentContext,
  EnrollmentGuidanceState,
  TrueDepthQualitySignals,
} from '@/perception/contracts';
import { float32ArrayToBase64, GallerySyncService } from '@/perception/gallerySync';
import {
  capturePhotoFromCamera,
  uploadProfilePhoto,
  uploadProfilePhotoFile,
} from '@/services/nativePerception';
import {
  useIosPerceptionFrameProcessor,
  type IosNativeFramePayload,
} from '@/hooks/useIosPerceptionFrameProcessor';
import {
  DEFAULT_TRUEDEPTH_MAX_SYNC_DELTA_MS,
  evaluateTrueDepthEnrollmentGate,
  normalizeTrueDepthSignals,
  probeTrueDepthCapabilitiesSync,
  shouldUseTrueDepthCameraSession,
} from '@/services/trueDepthService';
import type {
  TrueDepthFrameEventPayload,
  TrueDepthSessionErrorEvent,
} from '@/components/TrueDepthEnrollmentView';

export type EnrollmentStatus = 'READY' | 'GUIDING' | 'UPLOADING' | 'SUCCESS' | 'FAILURE';

export interface UseFaceEnrollmentOptions {
  studentUserId: string;
  studentName: string;
  institutionalId: string;
  academicTermId?: string;
  teachingAssignmentId?: string;
  isFacultyAssisted?: boolean;
  cameraFacing?: 'front' | 'back';
  enableTrueDepthIfSupported?: boolean;
  onCompleted?: () => void;
}

export function useFaceEnrollment(options: UseFaceEnrollmentOptions) {
  const {
    studentUserId,
    studentName,
    institutionalId,
    academicTermId = '2026-FALL-SEM5',
    teachingAssignmentId,
    isFacultyAssisted = false,
    cameraFacing = 'front',
    enableTrueDepthIfSupported = true,
    onCompleted,
  } = options;

  const [status, setStatus] = useState<EnrollmentStatus>('READY');
  const [sampleIndex, setSampleIndex] = useState<number>(0);
  const [guidanceState, setGuidanceState] = useState<EnrollmentGuidanceState>('NO_FACE');
  const [guidanceMessage, setGuidanceMessage] = useState<string>('Center face inside the oval');
  const [qualityScore, setQualityScore] = useState<number>(0);
  const [isSubmitting, setIsSubmitting] = useState<boolean>(false);
  const [enrollmentComplete, setEnrollmentComplete] = useState<boolean>(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [trueDepthSignals, setTrueDepthSignals] = useState<TrueDepthQualitySignals | null>(null);
  const [trueDepthFallbackReason, setTrueDepthFallbackReason] = useState<string | null>(null);

  const trueDepthCaps = useMemo(() => probeTrueDepthCapabilitiesSync(), []);
  const useTrueDepth = shouldUseTrueDepthCameraSession({
    cameraFacing,
    isEnrollmentOrVerify: true,
    trueDepthCaps,
    userOptIn: enableTrueDepthIfSupported,
    runtimeFallbackTriggered: Boolean(trueDepthFallbackReason),
  });

  const cameraRef = useRef<Camera>(null);
  const cameraFacingRef = useRef<'front' | 'back'>(cameraFacing);
  const useTrueDepthRef = useRef<boolean>(useTrueDepth);
  useTrueDepthRef.current = useTrueDepth;
  const latestTrueDepthSignalsRef = useRef<TrueDepthQualitySignals | null>(null);
  const latestTrueDepthReceivedAtMsRef = useRef<number | null>(null);
  const embedderRef = useRef<EdgeFaceEmbedder>(new EdgeFaceEmbedder());
  const detectorRef = useRef<DirectOnDeviceDetector>(new DirectOnDeviceDetector(null, 0.40));
  const controllerRef = useRef<GuidedFaceEnrollmentController | null>(null);
  const qualityGateRef = useRef<FaceQualityGate>(new FaceQualityGate());
  const frontalPhotoRef = useRef<string | null>(null);
  const frontalPhotoBase64Ref = useRef<string | null>(null);

  const handleIosFrameDetected = useCallback((payload: IosNativeFramePayload) => {
    detectorRef.current.ingestIosFramePayload(payload);
  }, []);

  const { frameProcessor: iosFrameProcessor } = useIosPerceptionFrameProcessor({
    enabled: Platform.OS === 'ios' && status === 'GUIDING' && !useTrueDepth,
    minIntervalMs: 120,
    minConfidence: 0.40,
    inputSize: 640,
    onFrameDetected: handleIosFrameDetected,
  });

  const onTrueDepthFrame = useCallback((event: TrueDepthFrameEventPayload) => {
    const native = event?.nativeEvent;
    if (!native) return;
    detectorRef.current.ingestIosFramePayload(native);
    const normalized = normalizeTrueDepthSignals(native.trueDepthSignals);
    latestTrueDepthSignalsRef.current = normalized;
    latestTrueDepthReceivedAtMsRef.current = Date.now();
    setTrueDepthSignals(normalized);
  }, []);

  const onTrueDepthSessionError = useCallback((event: TrueDepthSessionErrorEvent) => {
    const msg = event?.nativeEvent?.message || 'TrueDepth camera unavailable; using RGB fallback.';
    console.warn('[FaceEnrollment] TrueDepth fallback to RGB:', msg);
    useTrueDepthRef.current = false;
    detectorRef.current.clearIosFrameBuffer();
    latestTrueDepthSignalsRef.current = null;
    latestTrueDepthReceivedAtMsRef.current = null;
    latestTrueDepthReceivedAtMsRef.current = null;
    setTrueDepthSignals(null);
    setTrueDepthFallbackReason(msg);
  }, []);

  useEffect(() => {
    cameraFacingRef.current = cameraFacing;
  }, [cameraFacing]);

  // Dedicated directed photo alignment & capture phase refs
  const photoPhaseRef = useRef<'EMBEDDINGS' | 'PHOTO_ALIGNMENT' | 'PHOTO_DONE'>('EMBEDDINGS');
  const photoStableStartMsRef = useRef<number | null>(null);

  // Self-rescheduling loop & in-flight guard refs
  const inFlightRef = useRef<boolean>(false);
  const loopActiveRef = useRef<boolean>(false);
  const loopTimerRef = useRef<any>(null);

  const cancelLoop = useCallback(() => {
    loopActiveRef.current = false;
    inFlightRef.current = false;
    photoStableStartMsRef.current = null;
    latestTrueDepthSignalsRef.current = null;
    latestTrueDepthReceivedAtMsRef.current = null;
    detectorRef.current.clearIosFrameBuffer();
    if (loopTimerRef.current) {
      clearTimeout(loopTimerRef.current);
      loopTimerRef.current = null;
    }
  }, []);

  const submitBiometricProfile = useCallback(async () => {
    if (!controllerRef.current) return;
    const profile = controllerRef.current.getCompletedProfile();
    if (!profile || profile.embeddings.length === 0) {
      setErrorMessage('No valid facial embeddings generated');
      setStatus('FAILURE');
      return;
    }

    setIsSubmitting(true);
    setStatus('UPLOADING');
    setErrorMessage(null);
    const token = SessionStore.getToken();

    try {
      let photoUploadWarning: string | null = null;

      // Profile-photo storage is best-effort and must not block biometric
      // enrollment. Try the regular file upload first, then the native base64
      // capture path for React Native runtimes without file FormData support.
      if (frontalPhotoRef.current) {
        try {
          await uploadProfilePhotoFile(profile.studentUserId, frontalPhotoRef.current, token);
          frontalPhotoRef.current = null;
        } catch (photoErr) {
          console.warn('[FaceEnrollment] Profile photo file upload failed; trying base64 fallback:', photoErr);
          if (frontalPhotoBase64Ref.current) {
            try {
              await uploadProfilePhoto(profile.studentUserId, frontalPhotoBase64Ref.current, token);
              frontalPhotoBase64Ref.current = null;
              frontalPhotoRef.current = null;
            } catch (fallbackErr) {
              console.warn('[FaceEnrollment] Base64 profile photo upload failed:', fallbackErr);
              photoUploadWarning = fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr);
            }
          } else {
            photoUploadWarning = photoErr instanceof Error ? photoErr.message : String(photoErr);
          }
        }
      } else if (frontalPhotoBase64Ref.current) {
        try {
          await uploadProfilePhoto(profile.studentUserId, frontalPhotoBase64Ref.current, token);
          frontalPhotoBase64Ref.current = null;
        } catch (photoErr) {
          console.warn('[FaceEnrollment] Base64 profile photo upload failed:', photoErr);
          photoUploadWarning = photoErr instanceof Error ? photoErr.message : String(photoErr);
        }
      } else {
        photoUploadWarning = 'A profile photo was not captured.';
      }

      // Calculate real measured quality score from captured samples (not hardcoded 0.88 or 0.91)
      const samples = controllerRef.current.state?.samplesCaptured || [];
      const measuredQuality = samples.length > 0
        ? Number(
            (
              samples.reduce((sum, s) => sum + (s.quality?.score ?? 0.85), 0) /
              samples.length
            ).toFixed(3)
          )
        : 0.85;

      setQualityScore(measuredQuality);

      // Encode all captured multi-sample pose embeddings
      const b64Primary = float32ArrayToBase64(profile.embeddings[0]);
      const multiB64 = profile.embeddings.map((emb) => float32ArrayToBase64(emb));

      const payload = {
        student_user_id: profile.studentUserId,
        active_model_version: 'EdgeFace-XS-v1',
        embedding_dimension: profile.embeddingDimension,
        sample_count: profile.embeddings.length,
        embedding_base64: b64Primary,
        embeddings_base64: multiB64,
        quality_score: measuredQuality,
      };

      const res = await fetch(`${API_BASE_URL}/api/v1/biometrics/enrollment`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify(payload),
      });

      if (!res.ok) {
        const errorBody = await res.text();
        throw new Error(`Enrollment rejected by server (${res.status}): ${errorBody}`);
      }

      const resData = await res.json();
      console.log('[FaceEnrollment] Server confirmed enrollment:', resData);

      // Update local student session if student self-registered
      const curSession = SessionStore.getSession();
      if (!isFacultyAssisted && curSession?.user && curSession.user.id === profile.studentUserId) {
        await SessionStore.setSession({
          ...curSession,
          user: {
            ...curSession.user,
            faceRegistrationState: 'REGISTERED',
          },
        });
      }

      // If faculty assisted, purge cached embeddings and refresh assignment gallery
      if (isFacultyAssisted) {
        try {
          await RosterRepository.clearCachedEmbeddingsForStudents([profile.studentUserId]);
          if (teachingAssignmentId && token) {
            await Promise.all([
              GallerySyncService.syncAssignmentGallery(teachingAssignmentId, token),
              RosterRepository.syncAssignmentRoster(teachingAssignmentId, token),
            ]);
          }
        } catch (cacheErr) {
          console.warn('[FaceEnrollment] Local gallery refresh warning:', cacheErr);
        }
      }

      setEnrollmentComplete(true);
      setStatus('SUCCESS');
      if (photoUploadWarning) {
        Alert.alert(
          'Face registered; profile photo not updated',
          'Face registration succeeded, but the profile photo could not be saved. You can update the photo later from your profile.'
        );
      }
      if (onCompleted) {
        onCompleted();
      }
    } catch (err: any) {
      console.error('[FaceEnrollment] Submission failed:', err);
      // Strictly do NOT set enrollmentComplete on non-2xx response; show server error and allow retry
      setEnrollmentComplete(false);
      setStatus('FAILURE');
      setErrorMessage(err.message || 'Face registration failed. Please try again.');
    } finally {
      setIsSubmitting(false);
    }
  }, [studentUserId, isFacultyAssisted, teachingAssignmentId, onCompleted]);

  // Self-rescheduling frame processing loop with in-flight guard
  const runLoopTick = useCallback(async () => {
    if (!loopActiveRef.current || inFlightRef.current || !controllerRef.current) {
      return;
    }

    inFlightRef.current = true;
    try {
      const now = Date.now();
      const isIos = Platform.OS === 'ios';
      const nodeHandle = !isIos && cameraRef.current ? findNodeHandle(cameraRef.current) : null;
      if (!isIos) {
        if (nodeHandle) {
          detectorRef.current.setCameraTag(nodeHandle);
        }
        // VisionCamera mirrors the front preview by default. Undo that for pose
        // estimation and canonical face alignment; leave rear camera frames alone.
        detectorRef.current.setMirrorInputHorizontally(cameraFacingRef.current === 'front');
      }

      const rawFrame: RawFrame = {
        width: 640,
        height: 640,
        format: 'rgba',
        timestampMs: now,
        captureTimestampMs: now,
        data: isIos ? 'ios_frame_handle' : '',
        rotationDegrees: 0,
        cameraTag: nodeHandle,
      };

      let liveDetections: FaceDetectionResult[] = [];
      try {
        const detResult = await detectorRef.current.detectFacesDetailed(rawFrame);
        if (isIos && detResult.skippedDuplicateFrame) {
          return;
        }
        if (detResult.sourceFrameWidth && detResult.sourceFrameHeight) {
          rawFrame.width = detResult.sourceFrameWidth;
          rawFrame.height = detResult.sourceFrameHeight;
        }
        if (detResult.frameHandleId) {
          rawFrame.frameId = detResult.frameHandleId;
        }
        liveDetections = detResult.results || [];
      } catch {
        // Camera preview not bound or frame dropped
      }

      if (photoPhaseRef.current === 'EMBEDDINGS') {
        if (isIos && useTrueDepthRef.current && liveDetections.length === 1) {
          const signalAgeMs =
            latestTrueDepthReceivedAtMsRef.current != null
              ? now - latestTrueDepthReceivedAtMsRef.current
              : undefined;
          const tdGate = evaluateTrueDepthEnrollmentGate(
            latestTrueDepthSignalsRef.current,
            DEFAULT_TRUEDEPTH_MAX_SYNC_DELTA_MS,
            signalAgeMs
          );
          if (!tdGate.allowCapture && tdGate.guidanceState && tdGate.message) {
            setGuidanceState(tdGate.guidanceState);
            setGuidanceMessage(tdGate.message);
            return;
          }
        }
        const nextState = await controllerRef.current.processFrame(rawFrame, liveDetections, now);
        setGuidanceState(nextState);
        setGuidanceMessage(controllerRef.current.state?.guidanceMessage || '');

        const captured = controllerRef.current.state?.samplesCaptured.length || 0;
        setSampleIndex(captured);

        // After all four samples are captured, guide the user into a separate profile-photo capture.
        if (nextState === 'COMPLETED' || captured >= 4) {
          photoPhaseRef.current = 'PHOTO_ALIGNMENT';
          photoStableStartMsRef.current = null;
          setSampleIndex(4); // Advance to the profile photo step
          setGuidanceState('LOOK_AT_CAMERA');
          setGuidanceMessage('Face forward · Center your head for the profile photo');
        }
      } else if (photoPhaseRef.current === 'PHOTO_ALIGNMENT') {
        // Step 4: Directed frontal profile photo capture with eye-on-camera & centered face angle
        if (liveDetections.length === 0) {
          photoStableStartMsRef.current = null;
          setGuidanceState('NO_FACE');
          setGuidanceMessage('Position your face inside the oval frame');
        } else if (liveDetections.length > 1) {
          photoStableStartMsRef.current = null;
          setGuidanceState('MULTIPLE_FACES');
          setGuidanceMessage('Multiple faces detected — ensure only one person is in frame');
        } else {
          const det = liveDetections[0];
          const b = det.boundingBox;
          const cx = b.x + b.width / 2.0;
          const cy = b.y + b.height / 2.0;

          const q = qualityGateRef.current.evaluate(
            b,
            det.landmarks,
            det.confidence,
            undefined,
            undefined,
            rawFrame.width,
            rawFrame.height
          );
          const yaw = q.metrics.yawDegrees;
          const pitch = q.metrics.pitchDegrees;
          const roll = q.metrics.rollDegrees;

          if (cx < 0.38) {
            photoStableStartMsRef.current = null;
            setGuidanceState('CENTER_FACE');
            setGuidanceMessage('Move slightly right');
          } else if (cx > 0.62) {
            photoStableStartMsRef.current = null;
            setGuidanceState('CENTER_FACE');
            setGuidanceMessage('Move slightly left');
          } else if (cy < 0.28) {
            photoStableStartMsRef.current = null;
            setGuidanceState('CENTER_FACE');
            setGuidanceMessage('Move slightly down');
          } else if (cy > 0.72) {
            photoStableStartMsRef.current = null;
            setGuidanceState('CENTER_FACE');
            setGuidanceMessage('Move slightly up');
          } else if (b.width < 0.18 || b.width * b.height < 0.08) {
            photoStableStartMsRef.current = null;
            setGuidanceState('MOVE_CLOSER');
            setGuidanceMessage('Move closer to the camera');
          } else if (b.width > 0.85 || b.width * b.height > 0.70) {
            photoStableStartMsRef.current = null;
            setGuidanceState('MOVE_AWAY');
            setGuidanceMessage('Move back slightly');
          } else if (yaw > 8) {
            photoStableStartMsRef.current = null;
            setGuidanceState('LOOK_AT_CAMERA');
            setGuidanceMessage('Turn head slightly left towards center');
          } else if (yaw < -8) {
            photoStableStartMsRef.current = null;
            setGuidanceState('LOOK_AT_CAMERA');
            setGuidanceMessage('Turn head slightly right towards center');
          } else if (pitch > 10) {
            photoStableStartMsRef.current = null;
            setGuidanceState('LOOK_AT_CAMERA');
            setGuidanceMessage('Lower your chin slightly');
          } else if (pitch < -10) {
            photoStableStartMsRef.current = null;
            setGuidanceState('LOOK_AT_CAMERA');
            setGuidanceMessage('Raise your chin slightly');
          } else if (Math.abs(roll) > 10) {
            photoStableStartMsRef.current = null;
            setGuidanceState('LOOK_AT_CAMERA');
            setGuidanceMessage('Keep your head level');
          } else {
            if (q.state === 'POOR') {
              photoStableStartMsRef.current = null;
              setGuidanceState('IMPROVE_LIGHTING');
              setGuidanceMessage('Keep your full face visible and improve the lighting');
              return;
            }

            // Capture only a clear, centered face after it stays steady.
            if (photoStableStartMsRef.current === null) {
              photoStableStartMsRef.current = now;
            }
            const stableMs = now - photoStableStartMsRef.current;
            if (stableMs < 700) {
              setGuidanceState('HOLD_STILL');
              setGuidanceMessage('Hold still · face is centered, capturing shortly');
            } else {
              photoPhaseRef.current = 'PHOTO_DONE';
              setGuidanceState('CAPTURING');
              setGuidanceMessage('Capturing profile photo...');
              cancelLoop();

              if (Platform.OS === 'ios') {
                if (!useTrueDepthRef.current) {
                  try {
                    const photo = await cameraRef.current?.takePhoto({ flash: 'off' });
                    if (photo?.path) {
                      frontalPhotoRef.current = photo.path;
                    }
                  } catch (snapErr) {
                    console.warn('[FaceEnrollment] Profile snap capture warning:', snapErr);
                  }
                }
                try {
                  const fallbackPhoto = await capturePhotoFromCamera(0);
                  if (fallbackPhoto.success && fallbackPhoto.base64) {
                    frontalPhotoBase64Ref.current = fallbackPhoto.base64;
                  }
                } catch (fallbackErr) {
                  console.warn('[FaceEnrollment] Native iOS frame photo capture failed:', fallbackErr);
                }
              } else if (nodeHandle) {
                try {
                  const photo = await cameraRef.current?.takePhoto({ flash: 'off' });
                  if (photo?.path) {
                    frontalPhotoRef.current = photo.path;
                  }
                } catch (snapErr) {
                  console.warn('[FaceEnrollment] Profile snap capture warning:', snapErr);
                }
                try {
                  const fallbackPhoto = await capturePhotoFromCamera(nodeHandle);
                  if (fallbackPhoto.success && fallbackPhoto.base64) {
                    frontalPhotoBase64Ref.current = fallbackPhoto.base64;
                  }
                } catch (fallbackErr) {
                  console.warn('[FaceEnrollment] Native preview photo fallback failed:', fallbackErr);
                }
              }

              await submitBiometricProfile();
              return;
            }
          }
        }
      }
    } catch (err: any) {
      console.warn('[FaceEnrollment] Loop tick error:', err);
    } finally {
      inFlightRef.current = false;
      if (loopActiveRef.current) {
        loopTimerRef.current = setTimeout(runLoopTick, 200);
      }
    }
  }, [cancelLoop, submitBiometricProfile]);

  const startEnrollment = useCallback(async () => {
    if (!studentUserId) {
      setErrorMessage('Missing required student identity context.');
      setStatus('FAILURE');
      return;
    }

    cancelLoop();
    frontalPhotoRef.current = null;
    frontalPhotoBase64Ref.current = null;
    photoPhaseRef.current = 'EMBEDDINGS';
    photoStableStartMsRef.current = null;

    try {
      await embedderRef.current.initialize();
      const controller = new GuidedFaceEnrollmentController(embedderRef.current, {
        targetSamples: 4,
        stabilizationRequiredMs: 400,
        minPairwiseConsistency: 0.60,
        expectedManifest: EDGEFACE_XS_MANIFEST,
        steps: ['FRONTAL', 'SLIGHT_LEFT', 'SLIGHT_RIGHT', 'SMILE_OR_EXPRESSION'],
        enforcePoseAngles: true,
      });

      const studentContext: StudentEnrollmentContext = {
        studentUserId,
        institutionalId,
        studentName,
        academicTermId,
      };

      controller.startSession(studentContext);
      controllerRef.current = controller;

      setSampleIndex(0);
      setQualityScore(0);
      setTrueDepthSignals(null);
      setGuidanceState('NO_FACE');
      setGuidanceMessage('Look directly at the camera (Frontal pose)');
      setErrorMessage(null);
      setEnrollmentComplete(false);
      setStatus('GUIDING');

      loopActiveRef.current = true;
      inFlightRef.current = false;
      loopTimerRef.current = setTimeout(runLoopTick, 100);
    } catch (err: any) {
      setErrorMessage(err.message || 'Failed to start enrollment session');
      setStatus('FAILURE');
    }
  }, [studentUserId, institutionalId, studentName, academicTermId, cancelLoop, runLoopTick]);

  useEffect(() => {
    return () => {
      cancelLoop();
    frontalPhotoRef.current = null;
      frontalPhotoBase64Ref.current = null;
    };
  }, [cancelLoop]);

  return {
    cameraRef,
    status,
    sampleIndex,
    guidanceState,
    guidanceMessage,
    qualityScore,
    isSubmitting,
    enrollmentComplete,
    errorMessage,
    startEnrollment,
    cancelLoop,
    iosFrameProcessor,
    useTrueDepth,
    trueDepthCaps,
    trueDepthSignals,
    trueDepthFallbackReason,
    onTrueDepthFrame,
    onTrueDepthSessionError,
  };
}
