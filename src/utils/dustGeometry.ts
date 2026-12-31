import { ConversionSettings, DustMark } from '../types';
import { getCropPixelBounds, getTransformedDimensions, normalizeCrop } from './cropGeometry';
import type { DustView } from './dustSearch';
import { clamp } from './math';

function rotatePoint(x: number, y: number, radians: number) {
  const cosine = Math.cos(radians);
  const sine = Math.sin(radians);
  return {
    x: x * cosine - y * sine,
    y: x * sine + y * cosine,
  };
}

export function getDustGeometry(settings: ConversionSettings, imageWidth: number, imageHeight: number) {
  const rotation = settings.rotation + settings.levelAngle;
  const radians = (rotation * Math.PI) / 180;
  const rotated = getTransformedDimensions(imageWidth, imageHeight, rotation);
  const cropBounds = getCropPixelBounds(normalizeCrop(settings), rotated.width, rotated.height);
  return {
    radians,
    rotatedWidth: rotated.width,
    rotatedHeight: rotated.height,
    cropBounds,
    sourceDiagonal: Math.hypot(imageWidth, imageHeight),
    transformedDiagonal: Math.hypot(cropBounds.width, cropBounds.height),
  };
}

function sourcePointToRotatedPoint(
  nx: number,
  ny: number,
  imageWidth: number,
  imageHeight: number,
  rotatedWidth: number,
  rotatedHeight: number,
  radians: number,
) {
  const sourceX = nx * imageWidth - imageWidth / 2;
  const sourceY = ny * imageHeight - imageHeight / 2;
  const rotated = rotatePoint(sourceX, sourceY, radians);
  return {
    x: rotated.x + rotatedWidth / 2,
    y: rotated.y + rotatedHeight / 2,
  };
}

function rotatedPointToSourcePoint(
  x: number,
  y: number,
  imageWidth: number,
  imageHeight: number,
  rotatedWidth: number,
  rotatedHeight: number,
  radians: number,
) {
  const centeredX = x - rotatedWidth / 2;
  const centeredY = y - rotatedHeight / 2;
  const source = rotatePoint(centeredX, centeredY, -radians);
  return {
    x: (source.x + imageWidth / 2) / imageWidth,
    y: (source.y + imageHeight / 2) / imageHeight,
  };
}

// The same mark on a square cut out of the image, in pixels at (x, y).
export function moveMarkToSquare(mark: DustMark, square: { x: number; y: number; size: number }, imageWidth: number, imageHeight: number): DustMark {
  const point = (from: { x: number; y: number }) => ({
    x: (from.x * imageWidth - square.x) / square.size,
    y: (from.y * imageHeight - square.y) / square.size,
  });
  const scale = Math.hypot(imageWidth, imageHeight) / Math.hypot(square.size, square.size);
  if (mark.kind === 'path') {
    return {
      ...mark,
      points: mark.points.map(point),
      radius: mark.radius * scale,
      ...(mark.widthAlongPath ? { widthAlongPath: mark.widthAlongPath.map((width) => width * scale) } : {}),
    };
  }
  const centre = point({ x: mark.cx, y: mark.cy });
  return { ...mark, cx: centre.x, cy: centre.y, radius: mark.radius * scale };
}

// A square around a mark, kept inside the image.
export function squareAround(mark: DustMark, context: number, minimum: number, imageWidth: number, imageHeight: number) {
  const points = mark.kind === 'path' ? mark.points : [{ x: mark.cx, y: mark.cy }];
  const xs = points.map((point) => point.x * imageWidth);
  const ys = points.map((point) => point.y * imageHeight);
  const [left, right, top, bottom] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
  const span = Math.max(right - left, bottom - top) + 2 * mark.radius * Math.hypot(imageWidth, imageHeight);
  const size = Math.round(Math.min(Math.max(minimum, span * context), imageWidth, imageHeight));
  return {
    x: Math.round(clamp((left + right) / 2 - size / 2, 0, imageWidth - size)),
    y: Math.round(clamp((top + bottom) / 2 - size / 2, 0, imageHeight - size)),
    size,
  };
}

export function projectDustMarksToTransformedSpace(
  marks: DustMark[],
  settings: ConversionSettings,
  imageWidth: number,
  imageHeight: number,
): DustMark[] {
  if (marks.length === 0) {
    return [];
  }

  const geometry = getDustGeometry(settings, imageWidth, imageHeight);
  return marks.reduce<DustMark[]>((result, mark) => {
    const pixelRadius = mark.radius * geometry.sourceDiagonal;
    const transformedPoints = mark.kind === 'path'
      ? mark.points.map((point) => sourcePointToRotatedPoint(
        point.x,
        point.y,
        imageWidth,
        imageHeight,
        geometry.rotatedWidth,
        geometry.rotatedHeight,
        geometry.radians,
      ))
      : [sourcePointToRotatedPoint(
        mark.cx,
        mark.cy,
        imageWidth,
        imageHeight,
        geometry.rotatedWidth,
        geometry.rotatedHeight,
        geometry.radians,
      )];

    const xs = transformedPoints.map((point) => point.x - geometry.cropBounds.x);
    const ys = transformedPoints.map((point) => point.y - geometry.cropBounds.y);
    const minX = Math.min(...xs);
    const maxX = Math.max(...xs);
    const minY = Math.min(...ys);
    const maxY = Math.max(...ys);
    const withinHorizontal = maxX + pixelRadius >= 0 && minX - pixelRadius <= geometry.cropBounds.width;
    const withinVertical = maxY + pixelRadius >= 0 && minY - pixelRadius <= geometry.cropBounds.height;
    if (!withinHorizontal || !withinVertical) {
      return result;
    }

    if (mark.kind === 'path') {
      result.push({
        ...mark,
        points: transformedPoints.map((point) => ({
          x: (point.x - geometry.cropBounds.x) / geometry.cropBounds.width,
          y: (point.y - geometry.cropBounds.y) / geometry.cropBounds.height,
        })),
        radius: pixelRadius / geometry.transformedDiagonal,
      });
      return result;
    }

    result.push({
      ...mark,
      cx: xs[0] / geometry.cropBounds.width,
      cy: ys[0] / geometry.cropBounds.height,
      radius: pixelRadius / geometry.transformedDiagonal,
    });
    return result;
  }, []);
}

export function projectDustMarkFromTransformedSpace(
  mark: DustMark,
  settings: ConversionSettings,
  imageWidth: number,
  imageHeight: number,
): DustMark {
  const geometry = getDustGeometry(settings, imageWidth, imageHeight);
  const sourceRadius = clamp((mark.radius * geometry.transformedDiagonal) / geometry.sourceDiagonal, 0, 1);

  if (mark.kind === 'path') {
    return {
      ...mark,
      points: mark.points.map((point) => {
        const rotatedX = geometry.cropBounds.x + point.x * geometry.cropBounds.width;
        const rotatedY = geometry.cropBounds.y + point.y * geometry.cropBounds.height;
        return rotatedPointToSourcePoint(
          rotatedX,
          rotatedY,
          imageWidth,
          imageHeight,
          geometry.rotatedWidth,
          geometry.rotatedHeight,
          geometry.radians,
        );
      }).map((point) => ({
        x: clamp(point.x, 0, 1),
        y: clamp(point.y, 0, 1),
      })),
      radius: sourceRadius,
    };
  }

  const rotatedX = geometry.cropBounds.x + mark.cx * geometry.cropBounds.width;
  const rotatedY = geometry.cropBounds.y + mark.cy * geometry.cropBounds.height;
  const sourcePoint = rotatedPointToSourcePoint(
    rotatedX,
    rotatedY,
    imageWidth,
    imageHeight,
    geometry.rotatedWidth,
    geometry.rotatedHeight,
    geometry.radians,
  );

  return {
    ...mark,
    cx: clamp(sourcePoint.x, 0, 1),
    cy: clamp(sourcePoint.y, 0, 1),
    radius: sourceRadius,
  };
}

// The smallest upright box of source pixels that holds the whole crop.
export function getSourceBounds(settings: ConversionSettings, imageWidth: number, imageHeight: number) {
  const { cropBounds, rotatedWidth, rotatedHeight, radians } = getDustGeometry(settings, imageWidth, imageHeight);
  const corners = [0, 1].flatMap((right) => [0, 1].map((bottom) => rotatedPointToSourcePoint(
    cropBounds.x + right * cropBounds.width,
    cropBounds.y + bottom * cropBounds.height,
    imageWidth,
    imageHeight,
    rotatedWidth,
    rotatedHeight,
    radians,
  )));
  const xs = corners.map((corner) => clamp(corner.x * imageWidth, 0, imageWidth));
  const ys = corners.map((corner) => clamp(corner.y * imageHeight, 0, imageHeight));
  const x = Math.min(imageWidth - 1, Math.floor(Math.min(...xs) + 1e-6));
  const y = Math.min(imageHeight - 1, Math.floor(Math.min(...ys) + 1e-6));
  return {
    x,
    y,
    width: Math.max(1, Math.ceil(Math.max(...xs) - 1e-6) - x),
    height: Math.max(1, Math.ceil(Math.max(...ys) - 1e-6) - y),
  };
}

/** The crop, for leaving out marks outside it. The bounds of a rotated one reach past its corners. */
export function getDustView(settings: ConversionSettings, imageWidth: number, imageHeight: number): DustView {
  const { cropBounds, rotatedWidth, rotatedHeight, radians } = getDustGeometry(settings, imageWidth, imageHeight);
  const { x, y, width, height } = cropBounds;
  return { cosine: Math.cos(radians), sine: Math.sin(radians), rotatedWidth, rotatedHeight, x, y, width, height };
}
