import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  mapLetterboxedBoxToSource,
  mapMirroredBoxToPreview,
  mapMirroredLandmarksToPreview,
} from '../adapters/detectors/letterboxMapping.ts';
import {
  chooseHigherOrientationScore,
  isEmbeddingRetryDue,
  needsMirroredRetry,
  recordEmbeddingRetryResult,
  recordMostRecentOrientation,
  recordOrientationWin,
  resolvePreferredOrientation,
  resolveOrientationForMode,
  selectDueEmbeddingTracks,
} from '../adapters/recognizers/embeddingSchedule.ts';

describe('perception geometry and lazy embedding scheduling', () => {
  it('maps a box out of a portrait letterbox into original frame coordinates', () => {
    const box = mapLetterboxedBoxToSource(
      { x: 400 / 640, y: 160 / 640, width: 32 / 640, height: 128 / 640 },
      { sourceWidth: 480, sourceHeight: 960, targetSize: 640 },
    );
    assert.ok(Math.abs(box.x - 0.75) < 1e-6);
    assert.ok(Math.abs(box.y - 0.25) < 1e-6);
    assert.ok(Math.abs(box.width - 0.1) < 1e-6);
    assert.ok(Math.abs(box.height - 0.2) < 1e-6);
  });

  it('maps mirrored detection boxes and landmarks back to preview coordinates', () => {
    const box = mapMirroredBoxToPreview({ x: 0.1, y: 0.2, width: 0.3, height: 0.4 });
    assert.ok(Math.abs(box.x - 0.6) < 1e-9);
    assert.equal(box.y, 0.2);
    assert.equal(box.width, 0.3);
    assert.equal(box.height, 0.4);
    const landmarks = mapMirroredLandmarksToPreview({
      leftEye: { x: 0.2, y: 0.3 },
      rightEye: { x: 0.4, y: 0.3 },
      noseTip: { x: 0.3, y: 0.5 },
      mouthLeft: { x: 0.23, y: 0.65 },
      mouthRight: { x: 0.37, y: 0.65 },
    });
    assert.equal(landmarks.leftEye.x, 0.8);
    assert.equal(landmarks.rightEye.x, 0.6);
    assert.equal(landmarks.noseTip.x, 0.7);
    assert.equal(landmarks.mouthLeft.y, 0.65);
  });

  it('selects only confirmed non-poor tracks due for retry and caps the batch', () => {
    const tracks = [
      { trackId: 1, isConfirmed: false },
      { trackId: 2, isConfirmed: true, quality: { state: 'POOR' } },
      ...[3, 4, 5, 6, 7].map((trackId) => ({ trackId, isConfirmed: true, quality: { state: 'GOOD' } })),
    ];
    const selected = selectDueEmbeddingTracks(tracks, new Map([[3, 800]]), 1000, 350, 4);
    assert.deepEqual(selected.map((track) => track.trackId), [4, 5, 6, 7]);
  });

  it('retries only below-threshold normal matches and selects the higher top-1 result', () => {
    const matched = { similarityScore: 0.82, matchState: 'MATCHED' };
    const lowNormal = { similarityScore: 0.61, matchState: 'UNMATCHED' };
    const invalid = { similarityScore: -1, matchState: 'INVALID' };
    const betterMirrored = { similarityScore: 0.72, matchState: 'MATCHED', top2Margin: 0.12 };
    assert.equal(needsMirroredRetry(matched, 0.65), false);
    assert.equal(needsMirroredRetry(lowNormal, 0.65), true);
    assert.equal(needsMirroredRetry(invalid, 0.65), false);
    assert.equal(chooseHigherOrientationScore(lowNormal, betterMirrored), betterMirrored);
  });

  it('backs off persistent unmatched tracks and resets on box growth or quality improvement', () => {
    const track = {
      trackId: 9,
      isConfirmed: true,
      boundingBox: { x: 0.2, y: 0.2, width: 0.2, height: 0.2 },
      quality: { state: 'FAIR', score: 0.6 },
    };
    const states = new Map();
    assert.equal(isEmbeddingRetryDue(track, states, 1000), true);
    recordEmbeddingRetryResult(states, 9, true);
    assert.equal(isEmbeddingRetryDue(track, states, 1349), false);
    assert.equal(isEmbeddingRetryDue(track, states, 1350), true);
    recordEmbeddingRetryResult(states, 9, true);
    assert.equal(isEmbeddingRetryDue(track, states, 1700), true);
    recordEmbeddingRetryResult(states, 9, true);
    assert.equal(isEmbeddingRetryDue(track, states, 3199), false);
    assert.equal(isEmbeddingRetryDue(track, states, 3200), true);
    recordEmbeddingRetryResult(states, 9, true);

    track.boundingBox.width *= 1.25;
    assert.equal(isEmbeddingRetryDue(track, states, 3201), false, 'box growth resets backoff but respects the last-attempt timer');
    assert.equal(isEmbeddingRetryDue(track, states, 3550), true);
    recordEmbeddingRetryResult(states, 9, true);
    track.quality.score = 0.75;
    assert.equal(isEmbeddingRetryDue(track, states, 3551), false, 'quality improvement resets to the short retry interval');
    assert.equal(isEmbeddingRetryDue(track, states, 3900), true);
  });

  it('does not repeatedly reset backoff when quality wobbles around the improvement threshold', () => {
    const track = {
      trackId: 12,
      isConfirmed: true,
      boundingBox: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 },
      quality: { state: 'FAIR', score: 0.6 },
    };
    const states = new Map();
    assert.equal(isEmbeddingRetryDue(track, states, 1000), true);
    recordEmbeddingRetryResult(states, 12, true);
    assert.equal(isEmbeddingRetryDue(track, states, 1350), true);
    recordEmbeddingRetryResult(states, 12, true);
    assert.equal(isEmbeddingRetryDue(track, states, 1700), true);
    recordEmbeddingRetryResult(states, 12, true);
    assert.equal(isEmbeddingRetryDue(track, states, 3200), true);
    recordEmbeddingRetryResult(states, 12, true);

    track.quality.score = 0.69;
    assert.equal(isEmbeddingRetryDue(track, states, 3300), false);
    track.quality.score = 0.65;
    assert.equal(isEmbeddingRetryDue(track, states, 3400), false);
    assert.equal(states.get(12).unmatchedAttempts, 4, 'sub-threshold wobble keeps the long backoff');
    assert.equal(states.get(12).resetQualityScore, 0.6, 'quality baseline remains anchored at the last reset');

    track.quality.score = 0.7;
    assert.equal(isEmbeddingRetryDue(track, states, 3401), false, 'a real improvement resets the count, but not the timer');
    assert.equal(states.get(12).unmatchedAttempts, 0);
    assert.equal(states.get(12).resetQualityScore, 0.7);
    assert.equal(isEmbeddingRetryDue(track, states, 3550), true);
    recordEmbeddingRetryResult(states, 12, true);
    track.quality.score = 0.79;
    assert.equal(isEmbeddingRetryDue(track, states, 3560), false);
    assert.equal(states.get(12).unmatchedAttempts, 1, 'wobble below the new reset baseline threshold does not clear attempts');
  });

  it('counts normal and mirrored wins per student', () => {
    const counts = new Map();
    recordOrientationWin(counts, 'student-a', false);
    recordOrientationWin(counts, 'student-a', true);
    recordOrientationWin(counts, 'student-a', true);
    assert.deepEqual(counts.get('student-a'), { normalWins: 1, mirroredWins: 2 });
  });

  it('seeds new tracks from the most recent camera orientation after track/student preferences', () => {
    assert.equal(resolvePreferredOrientation('back', undefined, undefined, true, false), true);
    assert.equal(resolvePreferredOrientation(
      'back',
      { cameraPosition: 'back', mirrorSourceHorizontally: false },
      true,
      true,
      true,
    ), false);
    assert.equal(resolvePreferredOrientation('front', undefined, false, true, true), false);
  });

  it('uses seeded orientation only in auto mode and follows the latest winner when wins flip-flop', () => {
    const latest = new Map();
    recordMostRecentOrientation(latest, 'back', true);
    recordMostRecentOrientation(latest, 'back', false);
    assert.equal(
      resolveOrientationForMode('auto', 'back', undefined, undefined, latest.get('back'), true),
      false,
      'new track inherits the latest of alternating wins',
    );
    recordMostRecentOrientation(latest, 'back', true);
    assert.equal(
      resolveOrientationForMode('auto', 'back', undefined, undefined, latest.get('back'), false),
      true,
      'a later mirrored win becomes the seed',
    );
    assert.equal(
      resolveOrientationForMode('normal', 'back', undefined, undefined, true, false),
      false,
      'normal mode follows the rear-mirror debug default and ignores cached seeds',
    );
  });
});
