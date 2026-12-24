import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ConversionSettings, DustMark, PathDustMark } from '../types';
import { acceptMark } from '../utils/dustReview';
import { getDustGeometry, projectDustMarkFromTransformedSpace, projectDustMarksToTransformedSpace } from '../utils/dustGeometry';

interface DustOverlayProps {
  settings: ConversionSettings;
  sourceWidth: number;
  sourceHeight: number;
  brushActive: boolean;
  marks: DustMark[];
  manualBrushRadiusPx: number;
  selectedMarkId: string | null;
  /** Scale the preview is drawn at. Lines are counter-scaled so they keep their on-screen width. */
  displayScale?: number;
  onSelectedMarkIdChange: (markId: string | null) => void;
  onChange: (marks: DustMark[]) => void;
  onInteractionStart?: () => void;
  onInteractionEnd?: () => void;
}

// Shares of the picture's diagonal, so that small marks can be seen and clicked.
const MIN_REVIEW_RADIUS = 0.006;
const MIN_REPAIRED_RADIUS = 0.004;
const LOCATOR_SIZE_PX = 14;

type DragState =
  | { mode: 'paint' }
  | { mode: 'move'; markId: string };

function distancePointToSegment(
  pointX: number,
  pointY: number,
  startX: number,
  startY: number,
  endX: number,
  endY: number,
) {
  const dx = endX - startX;
  const dy = endY - startY;
  if (dx === 0 && dy === 0) {
    return Math.hypot(pointX - startX, pointY - startY);
  }

  const t = Math.max(0, Math.min(1, ((pointX - startX) * dx + (pointY - startY) * dy) / (dx * dx + dy * dy)));
  const projX = startX + dx * t;
  const projY = startY + dy * t;
  return Math.hypot(pointX - projX, pointY - projY);
}

type Point = { x: number; y: number };

function distancePointToPath(point: Point, points: Point[]) {
  let bestDistance = Number.POSITIVE_INFINITY;
  for (let index = 1; index < points.length; index += 1) {
    bestDistance = Math.min(
      bestDistance,
      distancePointToSegment(
        point.x,
        point.y,
        points[index - 1].x,
        points[index - 1].y,
        points[index].x,
        points[index].y,
      ),
    );
  }
  return bestDistance;
}

function buildPath(mark: PathDustMark, width: number, height: number) {
  return mark.points.map((point) => `${point.x * width},${point.y * height}`).join(' ');
}

export const DustOverlay = memo(function DustOverlay({
  settings,
  sourceWidth,
  sourceHeight,
  brushActive,
  marks,
  manualBrushRadiusPx,
  selectedMarkId,
  displayScale = 1,
  onSelectedMarkIdChange,
  onChange,
  onInteractionStart,
  onInteractionEnd,
}: DustOverlayProps) {
  const frameRef = useRef<HTMLDivElement | null>(null);
  const pendingMarksRef = useRef<DustMark[] | null>(null);
  const frameRequestRef = useRef<number | null>(null);
  const dragStateRef = useRef<DragState | null>(null);
  const lastPaintPointRef = useRef<{ x: number; y: number } | null>(null);
  const [hoverPoint, setHoverPoint] = useState<{ x: number; y: number; frameWidth: number } | null>(null);
  const [hoveredMarkId, setHoveredMarkId] = useState<string | null>(null);
  const transformedMarks = useMemo(
    () => projectDustMarksToTransformedSpace(marks, settings, sourceWidth, sourceHeight),
    [marks, settings, sourceHeight, sourceWidth],
  );
  const geometry = useMemo(
    () => getDustGeometry(settings, sourceWidth, sourceHeight),
    [settings, sourceHeight, sourceWidth],
  );
  const { cropBounds, transformedDiagonal } = geometry;
  const currentBrushRadius = manualBrushRadiusPx / transformedDiagonal;
  const uiScale = 1 / Math.max(displayScale, 0.01);
  // Radii are shares of the diagonal, so distances have to be measured the same way.
  const toDiagonal = useCallback((point: Point) => ({
    x: (point.x * cropBounds.width) / transformedDiagonal,
    y: (point.y * cropBounds.height) / transformedDiagonal,
  }), [cropBounds.height, cropBounds.width, transformedDiagonal]);

  const flushPending = useCallback(() => {
    if (frameRequestRef.current !== null) {
      window.cancelAnimationFrame(frameRequestRef.current);
      frameRequestRef.current = null;
    }
    if (pendingMarksRef.current) {
      onChange(pendingMarksRef.current);
      pendingMarksRef.current = null;
    }
  }, [onChange]);

  const getLatestMarks = useCallback(() => pendingMarksRef.current ?? marks, [marks]);

  const scheduleMarksChange = useCallback((nextMarks: DustMark[]) => {
    pendingMarksRef.current = nextMarks;
    if (frameRequestRef.current !== null) {
      return;
    }

    frameRequestRef.current = window.requestAnimationFrame(() => {
      frameRequestRef.current = null;
      if (pendingMarksRef.current) {
        onChange(pendingMarksRef.current);
        pendingMarksRef.current = null;
      }
    });
  }, [onChange]);

  const mutateMarks = useCallback((updater: (current: DustMark[]) => DustMark[]) => {
    scheduleMarksChange(updater(getLatestMarks()));
  }, [getLatestMarks, scheduleMarksChange]);

  const getNormalizedPoint = useCallback((clientX: number, clientY: number) => {
    const frame = frameRef.current;
    if (!frame) {
      return null;
    }

    const rect = frame.getBoundingClientRect();
    if (!rect.width || !rect.height) {
      return null;
    }

    return {
      x: Math.min(1, Math.max(0, (clientX - rect.left) / rect.width)),
      y: Math.min(1, Math.max(0, (clientY - rect.top) / rect.height)),
      frameWidth: rect.width,
    };
  }, []);

  const getLatestTransformedMarks = useCallback(() => (
    projectDustMarksToTransformedSpace(getLatestMarks(), settings, sourceWidth, sourceHeight)
  ), [getLatestMarks, settings, sourceHeight, sourceWidth]);

  const findMarkAtPoint = useCallback((point: { x: number; y: number }) => {
    let bestMatch: { mark: DustMark; score: number } | null = null;

    const target = toDiagonal(point);
    for (const mark of getLatestTransformedMarks()) {
      const centre = mark.kind === 'path' ? null : toDiagonal({ x: mark.cx, y: mark.cy });
      const distance = mark.kind === 'path'
        ? distancePointToPath(target, mark.points.map(toDiagonal))
        : Math.hypot(target.x - centre!.x, target.y - centre!.y);
      // Automatic marks are small and meant to be clicked.
      const smallest = mark.review ? MIN_REVIEW_RADIUS : mark.source === 'auto' ? MIN_REPAIRED_RADIUS : 0;
      const effectiveRadius = Math.max(mark.radius * (mark.kind === 'path' ? 1.2 : 1), smallest);
      const score = distance / Math.max(effectiveRadius, 0.001);
      if (score > 1) {
        continue;
      }
      if (!bestMatch || score < bestMatch.score) {
        bestMatch = { mark, score };
      }
    }

    return bestMatch?.mark ?? null;
  }, [getLatestTransformedMarks, toDiagonal]);

  const upsertManualMarkAtPoint = useCallback((point: { x: number; y: number }) => {
    const lastPaintPoint = lastPaintPointRef.current;
    const minSpacing = Math.max(currentBrushRadius * 0.28, 0.0015);
    if (lastPaintPoint) {
      const [from, to] = [toDiagonal(lastPaintPoint), toDiagonal(point)];
      if (Math.hypot(to.x - from.x, to.y - from.y) < minSpacing) return;
    }

    const nextMark = projectDustMarkFromTransformedSpace({
      id: `dust-manual-${crypto.randomUUID()}`,
      kind: 'spot',
      cx: point.x,
      cy: point.y,
      radius: currentBrushRadius * 1.18,
      source: 'manual',
    }, settings, sourceWidth, sourceHeight);
    lastPaintPointRef.current = point;
    onSelectedMarkIdChange(nextMark.id);
    mutateMarks((current) => [...current, nextMark]);
  }, [currentBrushRadius, mutateMarks, onSelectedMarkIdChange, settings, sourceHeight, sourceWidth, toDiagonal]);

  useEffect(() => {
    // Only while dragging, which may leave the picture. The overlay follows the
    // pointer itself otherwise.
    const handleMove = (event: MouseEvent) => {
      if (!dragStateRef.current) return;
      const point = getNormalizedPoint(event.clientX, event.clientY);
      if (!point) {
        return;
      }

      setHoverPoint(point);
      setHoveredMarkId(findMarkAtPoint(point)?.id ?? null);
      const dragState = dragStateRef.current;
      if (!dragState) {
        return;
      }

      if (dragState.mode === 'paint') {
        upsertManualMarkAtPoint(point);
        return;
      }

      const targetMark = getLatestTransformedMarks().find((mark) => mark.id === dragState.markId);
      if (!targetMark || targetMark.kind !== 'spot') {
        return;
      }

      const nextMark = projectDustMarkFromTransformedSpace({
        ...targetMark,
        cx: point.x,
        cy: point.y,
      }, settings, sourceWidth, sourceHeight);

      mutateMarks((current) => current.map((mark) => (mark.id === dragState.markId ? nextMark : mark)));
    };

    const handleUp = () => {
      if (!dragStateRef.current) {
        return;
      }
      flushPending();
      dragStateRef.current = null;
      lastPaintPointRef.current = null;
      onInteractionEnd?.();
    };

    window.addEventListener('mousemove', handleMove);
    window.addEventListener('mouseup', handleUp);
    return () => {
      window.removeEventListener('mousemove', handleMove);
      window.removeEventListener('mouseup', handleUp);
    };
  }, [
    findMarkAtPoint,
    flushPending,
    getLatestTransformedMarks,
    getNormalizedPoint,
    mutateMarks,
    onInteractionEnd,
    settings,
    sourceHeight,
    sourceWidth,
    upsertManualMarkAtPoint,
  ]);

  useEffect(() => () => {
    flushPending();
  }, [flushPending]);

  const handleOverlayMouseDown = useCallback((event: React.MouseEvent<HTMLDivElement>) => {
    const point = getNormalizedPoint(event.clientX, event.clientY);
    if (!point) {
      return;
    }

    const hitMark = findMarkAtPoint(point);
    // The brush paints over a finished automatic repair as over anything else.
    const paintsOver = brushActive && !event.altKey && hitMark?.source === 'auto' && !hitMark.review;
    if (hitMark && !paintsOver) {
      onSelectedMarkIdChange(hitMark.source === 'manual' ? hitMark.id : null);

      if (event.altKey) {
        event.preventDefault();
        event.stopPropagation();
        onInteractionStart?.();
        onChange(getLatestMarks().filter((mark) => mark.id !== hitMark.id));
        onInteractionEnd?.();
        return;
      }

      if (hitMark.review && event.button === 0) {
        event.preventDefault();
        event.stopPropagation();
        onInteractionStart?.();
        onChange(getLatestMarks().map((mark) => (mark.id === hitMark.id ? acceptMark(mark) : mark)));
        onInteractionEnd?.();
        return;
      }

      if (brushActive && event.button === 0 && hitMark.source === 'manual' && hitMark.kind === 'spot') {
        event.preventDefault();
        event.stopPropagation();
        onInteractionStart?.();
        dragStateRef.current = { mode: 'move', markId: hitMark.id };
      }
      return;
    }

    onSelectedMarkIdChange(null);

    if (!brushActive || event.button !== 0) {
      return;
    }

    event.preventDefault();
    event.stopPropagation();
    onInteractionStart?.();
    dragStateRef.current = { mode: 'paint' };
    lastPaintPointRef.current = null;
    upsertManualMarkAtPoint(point);
  }, [
    brushActive,
    findMarkAtPoint,
    getLatestMarks,
    getNormalizedPoint,
    onChange,
    onInteractionEnd,
    onInteractionStart,
    onSelectedMarkIdChange,
    upsertManualMarkAtPoint,
  ]);

  const handleOverlayContextMenu = useCallback((event: React.MouseEvent<HTMLDivElement>) => {
    if (!brushActive) {
      return;
    }

    event.preventDefault();
    const point = getNormalizedPoint(event.clientX, event.clientY);
    const hitMark = point ? findMarkAtPoint(point) : null;
    if (!hitMark || hitMark.source !== 'manual') {
      return;
    }

    onInteractionStart?.();
    onChange(getLatestMarks().filter((mark) => mark.id !== hitMark.id));
    if (selectedMarkId === hitMark.id) {
      onSelectedMarkIdChange(null);
    }
    onInteractionEnd?.();
  }, [brushActive, findMarkAtPoint, getLatestMarks, getNormalizedPoint, onChange, onInteractionEnd, onInteractionStart, onSelectedMarkIdChange, selectedMarkId]);

  return (
    <div
      ref={frameRef}
      data-testid="dust-overlay"
      className={`absolute inset-0 ${brushActive ? 'cursor-none' : 'pointer-events-auto'}`}
      onMouseDown={handleOverlayMouseDown}
      onMouseMove={(event) => {
        const point = getNormalizedPoint(event.clientX, event.clientY);
        setHoverPoint(point);
        setHoveredMarkId(point ? findMarkAtPoint(point)?.id ?? null : null);
      }}
      onMouseLeave={() => {
        setHoverPoint(null);
        setHoveredMarkId(null);
      }}
      onContextMenu={handleOverlayContextMenu}
    >
      <svg
        className="pointer-events-none absolute inset-0 h-full w-full overflow-visible"
        viewBox={`0 0 ${cropBounds.width} ${cropBounds.height}`}
        preserveAspectRatio="none"
      >
        {transformedMarks.map((mark) => {
          const isAuto = mark.source === 'auto';
          const isHovered = mark.id === hoveredMarkId;
          const color = mark.review
            ? '251,191,36'
            : mark.id === selectedMarkId ? '250,204,21' : (isAuto ? '125,211,252' : '252,165,165');
          const shared = {
            fill: 'none',
            stroke: `rgba(${color},${isHovered ? 1 : 0.8})`,
            vectorEffect: 'non-scaling-stroke' as const,
            'data-testid': mark.review ? 'dust-review-mark' : 'dust-mark',
          };
          if (mark.kind === 'path') {
            // A wide, faint halo leaves the hair and its repair visible.
            return (
              <polyline
                key={mark.id}
                {...shared}
                points={buildPath(mark, cropBounds.width, cropBounds.height)}
                strokeWidth={10 * uiScale}
                strokeOpacity={mark.review ? 0.45 : 0.3}
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            );
          }
          // Painted marks show the exact area they repair. Automatic ones are
          // ringed at a distance, so that the place itself can be judged.
          const radius = mark.review
            ? Math.max(mark.radius * 1.6, MIN_REVIEW_RADIUS)
            : isAuto ? Math.max(mark.radius * 1.4, MIN_REPAIRED_RADIUS) : mark.radius;
          return (
            <circle
              key={mark.id}
              {...shared}
              cx={mark.cx * cropBounds.width}
              cy={mark.cy * cropBounds.height}
              r={radius * transformedDiagonal}
              strokeWidth={(mark.review ? 1.5 : 1) * uiScale}
            />
          );
        })}
      </svg>

      {brushActive && hoverPoint && (
        <div
          data-testid="dust-brush-cursor"
          className="pointer-events-none absolute -translate-x-1/2 -translate-y-1/2 rounded-full"
          style={{
            left: `${hoverPoint.x * 100}%`,
            top: `${hoverPoint.y * 100}%`,
            width: `${(manualBrushRadiusPx * 200) / cropBounds.width}%`,
            height: `${(manualBrushRadiusPx * 200) / cropBounds.height}%`,
            border: `${uiScale}px solid rgba(255,255,255,0.8)`,
            boxShadow: `0 0 0 ${uiScale / 2}px rgba(0,0,0,0.5)`,
          }}
        >
          {/* A small brush on a zoomed-out picture would be lost without this. */}
          {(manualBrushRadiusPx * 2 * hoverPoint.frameWidth) / cropBounds.width < LOCATOR_SIZE_PX && (
            <div
              className="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 rounded-full"
              style={{
                width: LOCATOR_SIZE_PX * uiScale,
                height: LOCATOR_SIZE_PX * uiScale,
                border: `${uiScale}px solid rgba(255,255,255,0.45)`,
                boxShadow: `0 0 0 ${uiScale / 2}px rgba(0,0,0,0.4)`,
              }}
            />
          )}
        </div>
      )}
    </div>
  );
});
