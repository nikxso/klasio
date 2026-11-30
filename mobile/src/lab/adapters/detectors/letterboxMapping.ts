import type { FaceBoundingBox, FacialLandmarks } from '../../../perception/contracts';

export interface LetterboxGeometry { sourceWidth: number; sourceHeight: number; targetSize: number }

export function mapLetterboxedBoxToSource(box: FaceBoundingBox, g: LetterboxGeometry): FaceBoundingBox {
  const scale = Math.min(g.targetSize / g.sourceWidth, g.targetSize / g.sourceHeight);
  const width = g.sourceWidth * scale;
  const height = g.sourceHeight * scale;
  const padX = (g.targetSize - width) / 2;
  const padY = (g.targetSize - height) / 2;
  return {
    x: (box.x * g.targetSize - padX) / width,
    y: (box.y * g.targetSize - padY) / height,
    width: (box.width * g.targetSize) / width,
    height: (box.height * g.targetSize) / height,
  };
}

export function mapLetterboxedLandmarksToSource<T extends FacialLandmarks>(landmarks: T, g: LetterboxGeometry): T {
  const scale = Math.min(g.targetSize / g.sourceWidth, g.targetSize / g.sourceHeight);
  const width = g.sourceWidth * scale;
  const height = g.sourceHeight * scale;
  const padX = (g.targetSize - width) / 2;
  const padY = (g.targetSize - height) / 2;
  return Object.fromEntries(Object.entries(landmarks).map(([key, point]) => [key, {
    x: (point.x * g.targetSize - padX) / width,
    y: (point.y * g.targetSize - padY) / height,
  }])) as unknown as T;
}

export function mapMirroredBoxToPreview(box: FaceBoundingBox): FaceBoundingBox {
  return { ...box, x: 1 - box.x - box.width };
}

export function mapMirroredLandmarksToPreview<T extends FacialLandmarks>(landmarks: T): T {
  return Object.fromEntries(Object.entries(landmarks).map(([key, point]) => [key, {
    x: 1 - point.x,
    y: point.y,
  }])) as unknown as T;
}
