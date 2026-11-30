import type { TrackedFace } from '../../../perception/contracts';
import type { IdentityMatch } from '../../../perception/contracts';

export function selectDueEmbeddingTracks(
  tracks: TrackedFace[],
  lastAttemptByTrack: Map<number, number>,
  nowMs: number,
  retryMs = 350,
  limit = 4,
): TrackedFace[] {
  return tracks
    .filter((track) => track.isConfirmed && track.quality?.state !== 'POOR')
    .filter((track) => nowMs - (lastAttemptByTrack.get(track.trackId) ?? 0) >= retryMs)
    .slice(0, limit);
}

export function needsMirroredRetry(match: IdentityMatch, threshold: number): boolean {
  return match.matchState === 'UNMATCHED' && match.similarityScore < threshold;
}

export function chooseHigherOrientationScore<T extends IdentityMatch>(normal: T, mirrored: T): T {
  return mirrored.similarityScore > normal.similarityScore ? mirrored : normal;
}

export interface TrackEmbeddingRetryState {
  lastAttemptMs: number;
  unmatchedAttempts: number;
  resetBoxArea: number;
  resetQualityScore: number;
}

export interface OrientationWinCount {
  normalWins: number;
  mirroredWins: number;
}

export interface CameraOrientationPreference {
  cameraPosition: 'front' | 'back';
  mirrorSourceHorizontally: boolean;
}

export function resolvePreferredOrientation(
  cameraPosition: 'front' | 'back',
  trackPreference: CameraOrientationPreference | undefined,
  studentPreference: boolean | undefined,
  mostRecentSessionPreference: boolean | undefined,
  defaultPreference: boolean,
): boolean {
  if (trackPreference?.cameraPosition === cameraPosition) {
    return trackPreference.mirrorSourceHorizontally;
  }
  return studentPreference ?? mostRecentSessionPreference ?? defaultPreference;
}

export function recordOrientationWin(
  counters: Map<string, OrientationWinCount>,
  studentId: string,
  mirrored: boolean,
): OrientationWinCount {
  const count = counters.get(studentId) ?? { normalWins: 0, mirroredWins: 0 };
  if (mirrored) count.mirroredWins += 1;
  else count.normalWins += 1;
  counters.set(studentId, count);
  return count;
}

export function isEmbeddingRetryDue(
  track: TrackedFace,
  states: Map<number, TrackEmbeddingRetryState>,
  nowMs: number,
): boolean {
  if (!track.isConfirmed || track.quality?.state === 'POOR') return false;
  const area = Math.max(0, track.boundingBox.width * track.boundingBox.height);
  const qualityScore = track.quality?.score ?? 0;
  let state = states.get(track.trackId);
  if (!state) {
    state = {
      lastAttemptMs: 0,
      unmatchedAttempts: 0,
      resetBoxArea: area,
      resetQualityScore: qualityScore,
    };
    states.set(track.trackId, state);
  } else {
    const faceGrew = state.resetBoxArea > 0 && area + 1e-9 >= state.resetBoxArea * 1.25;
    const qualityImproved = qualityScore + 1e-9 >= state.resetQualityScore + 0.1;
    if (faceGrew || qualityImproved) {
      state.unmatchedAttempts = 0;
      state.resetBoxArea = area;
      state.resetQualityScore = qualityScore;
    }
  }

  const retryMs = state.unmatchedAttempts < 3 ? 350 : 1500;
  if (state.lastAttemptMs > 0 && nowMs - state.lastAttemptMs < retryMs) return false;
  state.lastAttemptMs = nowMs;
  return true;
}

export function recordMostRecentOrientation(
  preferences: Map<'front' | 'back', boolean>,
  cameraPosition: 'front' | 'back',
  mirrored: boolean,
): void {
  preferences.set(cameraPosition, mirrored);
}

export function resolveOrientationForMode(
  mode: 'normal' | 'auto',
  cameraPosition: 'front' | 'back',
  trackPreference: CameraOrientationPreference | undefined,
  studentPreference: boolean | undefined,
  mostRecentSessionPreference: boolean | undefined,
  defaultPreference: boolean,
): boolean {
  if (mode !== 'auto') return defaultPreference;
  return resolvePreferredOrientation(
    cameraPosition,
    trackPreference,
    studentPreference,
    mostRecentSessionPreference,
    defaultPreference,
  );
}

export function recordEmbeddingRetryResult(
  states: Map<number, TrackEmbeddingRetryState>,
  trackId: number,
  unmatched: boolean,
): void {
  const state = states.get(trackId);
  if (!state) return;
  state.unmatchedAttempts = unmatched ? state.unmatchedAttempts + 1 : 0;
}
