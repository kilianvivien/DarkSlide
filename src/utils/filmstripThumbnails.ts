import type { WorkspaceDocument } from '../types';

export interface FilmstripThumbnail {
  url: string;
  /** Identifies the edit state the thumbnail was captured from. */
  key: string;
}

export const FILMSTRIP_THUMBNAIL_SIZE = 192;
/** Shown at once when a frame has to load its file again. */
export const FRAME_PICTURE_SIZE = 1280;

/** Everything that changes how a frame renders. */
export function getThumbnailKey(document: Pick<WorkspaceDocument, 'settings' | 'profileId' | 'labStyleId' | 'lightSourceId' | 'colorManagement' | 'estimatedFilmBaseSample' | 'estimatedDensityBalance'>) {
  return JSON.stringify([
    document.settings,
    document.profileId,
    document.labStyleId ?? null,
    document.lightSourceId ?? null,
    document.colorManagement?.outputProfileId ?? null,
    document.estimatedFilmBaseSample ?? null,
    document.estimatedDensityBalance ?? null,
  ]);
}

function downscale(source: CanvasImageSource & { width: number; height: number }, maxSize: number) {
  if (!source.width || !source.height || typeof document === 'undefined') return null;
  const scale = Math.min(1, maxSize / Math.max(source.width, source.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(source.width * scale));
  canvas.height = Math.max(1, Math.round(source.height * scale));
  const context = canvas.getContext('2d');
  if (!context) return null;
  context.imageSmoothingQuality = 'high';
  context.drawImage(source, 0, 0, canvas.width, canvas.height);
  return canvas;
}

/** Downscales a rendered preview into a small JPEG data URL. */
export function captureThumbnail(
  source: CanvasImageSource & { width: number; height: number },
  maxSize = FILMSTRIP_THUMBNAIL_SIZE,
): string | null {
  try {
    return downscale(source, maxSize)?.toDataURL('image/jpeg', 0.82) ?? null;
  } catch {
    return null;
  }
}

/** A compressed picture of the frame, about 200 KB, compressed off the main thread. */
export function captureFramePicture(source: CanvasImageSource & { width: number; height: number }): Promise<Blob | null> {
  const canvas = downscale(source, FRAME_PICTURE_SIZE);
  return new Promise((resolve) => {
    if (canvas) canvas.toBlob(resolve, 'image/jpeg', 0.85);
    else resolve(null);
  });
}

export async function readFramePicture(picture: Blob): Promise<ImageData | null> {
  const bitmap = await createImageBitmap(picture);
  const canvas = downscale(bitmap, FRAME_PICTURE_SIZE);
  bitmap.close();
  return canvas?.getContext('2d')?.getImageData(0, 0, canvas.width, canvas.height) ?? null;
}
