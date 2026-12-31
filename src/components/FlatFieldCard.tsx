import { useRef, useState, useSyncExternalStore } from 'react';
import { FolderOpen, RefreshCw, Trash2 } from 'lucide-react';
import { RAW_EXTENSIONS } from '../constants';
import { isDesktopShell, pickRawFilePath } from '../utils/fileBridge';
import { measureFlatField } from '../utils/flatFieldReference';
import {
  addFlatFieldReference, getFlatFieldState, removeFlatFieldReference, replaceFlatFieldReference, setFlatFieldEnabled, subscribeFlatField,
} from '../utils/flatFieldStore';
import { describeSetup, isUnknownSetup } from '../utils/matchFlatField';
import { Toggle } from './Toggle';

const FLAT_FIELD_ERRORS = {
  'too-dark': 'The reference is too dark. Shoot the light source a little brighter.',
  clipped: 'The reference is clipped. Lower its exposure so no part reaches pure white.',
  'not-uniform': 'The reference has detail in it. Shoot the bare light source, with no film or holder in front.',
  'too-small': 'The reference is too small to measure.',
} as const;

const ICON_BUTTON = 'p-1.5 text-zinc-500 hover:text-zinc-200 hover:bg-zinc-800 rounded-lg transition-all disabled:opacity-50';

export function FlatFieldCard() {
  const { enabled, references, unsaved } = useSyncExternalStore(subscribeFlatField, getFlatFieldState, getFlatFieldState);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  // The reference that the next chosen file replaces, or null to add one.
  const replacing = useRef<string | null>(null);

  const measure = async (source: Parameters<typeof measureFlatField>[0], name: string) => {
    setBusy(true);
    try {
      const result = await measureFlatField(source, name);
      if (!result.ok) setError(FLAT_FIELD_ERRORS[result.reason]);
      else if (replacing.current) replaceFlatFieldReference(replacing.current, result.profile, result.setup);
      else addFlatFieldReference(result.profile, result.setup);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  };

  const chooseReference = async (id: string | null) => {
    setError(null);
    replacing.current = id;
    if (!isDesktopShell()) {
      fileInput.current?.click();
      return;
    }
    const path = await pickRawFilePath('Choose Flat-Field Reference');
    if (path) await measure({ path }, path.split(/[\\/]/).pop() ?? path);
  };

  return (
    <div className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-4 space-y-3">
      <div className="flex items-start justify-between gap-3">
        <div>
          <p className="text-[13px] font-semibold text-zinc-100">Flat-Field Correction</p>
          <p className="mt-0.5 text-[12px] leading-relaxed text-zinc-500">
            Evens out lens vignetting and an unevenly lit light source on RAW scans. For each setup, shoot one frame of the bare light source with the same camera, lens, aperture and light as your scans, then add it here. Scans opened afterwards get the reference that matches them.
          </p>
        </div>
        {references.length > 0 && (
          <Toggle checked={enabled} onChange={setFlatFieldEnabled} label="Apply flat-field correction" />
        )}
      </div>

      {references.length > 0 && (
        <ul className="divide-y divide-zinc-800 rounded-lg border border-zinc-800" aria-label="Flat-field references">
          {references.map(({ id, profile, setup }) => (
            <li key={id} className="flex items-center gap-2 px-3 py-2">
              <div className="min-w-0 flex-1">
                <p className="truncate text-[12px] text-zinc-200">{profile.name}</p>
                <p className="text-[11px] leading-snug text-zinc-500">{describeSetup(setup)}</p>
                <p className="text-[11px] text-zinc-500">
                  {profile.width}×{profile.height} · corrects up to {profile.maxCorrectionStops.toFixed(2)} stops
                </p>
                {isUnknownSetup(setup) && (
                  <p className="text-[11px] text-amber-400">Used for every scan of this size. Replace it to match it to its lens and aperture.</p>
                )}
              </div>
              <button type="button" disabled={busy} onClick={() => void chooseReference(id)} aria-label={`Replace ${profile.name}`} className={ICON_BUTTON}>
                <RefreshCw size={14} />
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => { setError(null); removeFlatFieldReference(id); }}
                aria-label={`Remove ${profile.name}`}
                className={ICON_BUTTON}
              >
                <Trash2 size={14} />
              </button>
            </li>
          ))}
        </ul>
      )}
      {error && <p className="text-[12px] text-amber-400">{error}</p>}
      {unsaved && <p className="text-[12px] text-amber-400">The references could not be stored. They work until you close DarkSlide.</p>}

      <button
        type="button"
        onClick={() => void chooseReference(null)}
        disabled={busy}
        className="flex items-center gap-2 rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-[13px] text-zinc-200 hover:bg-zinc-900 transition-all disabled:opacity-50"
      >
        <FolderOpen size={13} className="text-zinc-500" />
        {busy ? 'Measuring…' : 'Add Reference RAW…'}
      </button>
      {!isDesktopShell() && (
        <input
          ref={fileInput}
          type="file"
          accept={RAW_EXTENSIONS.join(',')}
          className="hidden"
          aria-label="Flat-field reference file"
          onChange={(event) => {
            const file = event.target.files?.[0];
            event.target.value = '';
            if (file) void measure({ file }, file.name);
          }}
        />
      )}
    </div>
  );
}
