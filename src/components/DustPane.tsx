import { memo, useCallback, useMemo } from 'react';
import { Eraser, Paintbrush, Sparkles } from 'lucide-react';
import { DustRemovalSettings } from '../types';
import { DUST_LEVEL_SENSITIVITY, getDustLevel } from '../utils/dustEvidence';
import { acceptMark, withMarks } from '../utils/dustReview';
import { Slider } from './Slider';
import { PANEL_BUTTON, PRIMARY_BUTTON, panelToggleButton, SECTION_TITLE, segmentTrack, segmentItem } from './ui';

const LEVELS = [
  ['low', 'Low', 'Repairs only the surest dust and hairs. Suggests nothing.'],
  ['normal', 'Normal', 'Repairs clear dust and hairs, and suggests a few to check.'],
  ['high', 'High', 'Repairs the same marks as Normal and suggests more to check.'],
] as const;

interface DustPaneProps {
  dustRemoval: DustRemovalSettings;
  onSettingsChange: (settings: DustRemovalSettings) => void;
  onDetectNow: () => void;
  onReview: (inspect?: boolean) => void;
  isDetecting: boolean;
  onInteractionStart?: () => void;
  onInteractionEnd?: () => void;
  brushActive: boolean;
  onBrushActiveChange: (active: boolean) => void;
}

export const DustPane = memo(function DustPane({
  dustRemoval,
  onSettingsChange,
  onDetectNow,
  onReview,
  isDetecting,
  onInteractionStart,
  onInteractionEnd,
  brushActive,
  onBrushActiveChange,
}: DustPaneProps) {
  const { autoCount, repairedCount, reviewCount } = useMemo(() => {
    const auto = dustRemoval.marks.filter((mark) => mark.source === 'auto');
    const review = auto.filter((mark) => mark.review).length;
    return { autoCount: auto.length, repairedCount: auto.length - review, reviewCount: review };
  }, [dustRemoval.marks]);
  const level = getDustLevel(dustRemoval.autoSensitivity);
  const dismissedCount = dustRemoval.dismissed?.length ?? 0;
  const manualCount = dustRemoval.marks.length - autoCount;

  const updateDustRemoval = useCallback((next: Partial<DustRemovalSettings>) => {
    onSettingsChange({
      ...dustRemoval,
      ...next,
    });
  }, [dustRemoval, onSettingsChange]);

  return (
    <div className="space-y-7">

      {/* ── Manual ── */}
      <section>
        <h2 className={SECTION_TITLE}>
          <Paintbrush size={12} /> Manual
        </h2>
        <button
          type="button"
          onClick={() => onBrushActiveChange(!brushActive)}
          aria-pressed={brushActive}
          className={`mb-4 ${panelToggleButton(brushActive)}`}
        >
          <Paintbrush size={13} />
          {brushActive ? 'Brush Active — click to deactivate' : 'Activate Brush'}
        </button>
        <Slider
          label="Brush Radius"
          value={dustRemoval.manualBrushRadius}
          min={2}
          max={50}
          unit="px"
          onChange={(value) => updateDustRemoval({ manualBrushRadius: value })}
          onInteractionStart={onInteractionStart}
          onInteractionEnd={onInteractionEnd}
        />
        <p className="mt-2 text-[11px] leading-relaxed text-zinc-500">
          Paint over dust or scratches directly on the image. Click a manual mark to resize it with the brush shortcuts. <span className="text-zinc-600">Alt-click removes a mark, and Backspace removes the last manual one.</span>
        </p>
        {manualCount > 0 && (
          <button
            type="button"
            onClick={() => updateDustRemoval({ marks: dustRemoval.marks.filter((mark) => mark.source !== 'manual') })}
            className="mt-3 flex items-center gap-2 rounded-md px-1 py-0.5 text-[11px] text-zinc-500 transition-colors hover:text-zinc-200"
          >
            <Eraser size={11} />
            Clear {manualCount} manual {manualCount === 1 ? 'mark' : 'marks'}
          </button>
        )}
      </section>

      {/* ── Auto Detection ── */}
      <section>
        <h2 className={SECTION_TITLE}>
          <Sparkles size={12} /> Auto Detection
        </h2>

        <div className="space-y-4">
          <div {...segmentTrack(3, ['spots', 'scratches', 'both'].indexOf(dustRemoval.autoDetectMode))}>
            {([
              ['spots', 'Spots'],
              ['scratches', 'Scratches'],
              ['both', 'Both'],
            ] as const).map(([value, label]) => (
              <button
                key={value}
                type="button"
                onClick={() => updateDustRemoval({ autoDetectMode: value })}
                aria-pressed={dustRemoval.autoDetectMode === value}
                className={segmentItem(dustRemoval.autoDetectMode === value)}
              >
                {label}
              </button>
            ))}
          </div>

          <div className="space-y-2">
            <h3 className="text-[11px] text-zinc-400">Sensitivity</h3>
            <div {...segmentTrack(3, LEVELS.findIndex(([value]) => value === level))} role="group" aria-label="Sensitivity">
              {LEVELS.map(([value, label]) => (
                <button
                  key={value}
                  type="button"
                  onClick={() => updateDustRemoval({ autoSensitivity: DUST_LEVEL_SENSITIVITY[value] })}
                  aria-pressed={level === value}
                  className={segmentItem(level === value)}
                >
                  {label}
                </button>
              ))}
            </div>
            <p className="text-[11px] leading-relaxed text-zinc-500">
              {LEVELS.find(([value]) => value === level)?.[2]}
            </p>
          </div>

          <Slider
            label="Maximum Defect Width"
            value={dustRemoval.autoMaxRadius}
            min={1}
            max={30}
            unit="px"
            onChange={(value) => updateDustRemoval({ autoMaxRadius: value })}
            onInteractionStart={onInteractionStart}
            onInteractionEnd={onInteractionEnd}
          />

          <button
            type="button"
            onClick={onDetectNow}
            disabled={isDetecting}
            className={PANEL_BUTTON}
          >
            <Sparkles size={13} />
            {isDetecting ? 'Detecting…' : 'Detect Now'}
          </button>

          {(autoCount > 0 || dismissedCount > 0) && (
            <div className="flex items-center justify-between gap-3">
              <span>
                {autoCount > 0 ? (
                  <span className="text-[10px] uppercase tracking-widest text-zinc-500">
                    {repairedCount} repaired · {reviewCount} to check
                  </span>
                ) : (
                  <span className="text-[11px] text-zinc-500">{dismissedCount} dismissed {dismissedCount === 1 ? 'mark is' : 'marks are'} skipped</span>
                )}
              </span>
              <button
                type="button"
                onClick={() => updateDustRemoval({ marks: dustRemoval.marks.filter((mark) => mark.source !== 'auto'), dismissed: undefined })}
                className="flex items-center gap-1.5 rounded-lg px-1.5 py-1 text-[11px] font-semibold text-zinc-500 transition-all hover:text-zinc-300"
              >
                <Eraser size={11} />
                {autoCount > 0 ? 'Clear' : 'Reset'}
              </button>
            </div>
          )}

          {repairedCount > 0 && (
            <button type="button" onClick={() => onReview(true)} className="w-full rounded-lg border border-zinc-700 px-3 py-2 text-xs text-zinc-200 hover:bg-zinc-800">
              Show what was removed
            </button>
          )}
          {reviewCount > 0 && (
            <div className="space-y-2">
              <p className="text-[11px] leading-relaxed text-zinc-500">
                Amber marks might be dust. The picture stays as it is until you decide. <span className="text-zinc-600">You can also click one to repair it, or Alt-click to dismiss it.</span>
              </p>
              <button type="button" onClick={() => onReview()} className={`${PRIMARY_BUTTON} w-full rounded-lg px-4 py-2.5 text-[13px]`}>
                Review {reviewCount} {reviewCount === 1 ? 'mark' : 'marks'}
              </button>
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => updateDustRemoval({ marks: dustRemoval.marks.map((mark) => (mark.review ? acceptMark(mark) : mark)) })}
                  className={PANEL_BUTTON}
                >
                  Repair all
                </button>
                <button
                  type="button"
                  onClick={() => onSettingsChange(withMarks(dustRemoval, dustRemoval.marks.filter((mark) => !mark.review)))}
                  className={PANEL_BUTTON}
                >
                  Dismiss all
                </button>
              </div>
            </div>
          )}

          <label className="flex items-center gap-2 cursor-pointer">
            <input
              type="checkbox"
              checked={dustRemoval.autoEnabled}
              onChange={(event) => updateDustRemoval({ autoEnabled: event.target.checked })}
            />
            <span className="text-[11px] text-zinc-400">Look for dust on this and new scans</span>
          </label>
        </div>
      </section>

    </div>
  );
});
