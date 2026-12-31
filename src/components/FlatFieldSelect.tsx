import { useSyncExternalStore } from 'react';
import type { FlatFieldChoice, SourceMetadata } from '../types';
import { findFlatField, getFlatFieldState, subscribeFlatField, toFlatFieldChoice } from '../utils/flatFieldStore';
import { describeSetup } from '../utils/matchFlatField';
import { FIELD_LABEL, SELECT_INPUT } from './ui';

interface FlatFieldSelectProps {
  source: SourceMetadata | null;
  flatField: FlatFieldChoice | null | undefined;
  onChange?: (choice: FlatFieldChoice | null) => void;
}

/** Which reference corrects this scan. Only there when it could make a difference. */
export function FlatFieldSelect({ source, flatField, onChange }: FlatFieldSelectProps) {
  const { references } = useSyncExternalStore(subscribeFlatField, getFlatFieldState, getFlatFieldState);
  if (!source?.capture) return null;
  const usable = references.filter(({ profile }) => profile.width === source.width && profile.height === source.height);
  // Removed or replaced while the frame was open: the frame keeps it.
  const isGone = Boolean(flatField) && !findFlatField(flatField);
  if (usable.length === 0 && !flatField) return null;

  return (
    <>
      <label htmlFor="develop-flat-field" className={FIELD_LABEL}>Flat Field</label>
      <select
        id="develop-flat-field"
        value={isGone ? 'gone' : flatField?.id ?? 'none'}
        onChange={(event) => onChange?.(toFlatFieldChoice(usable.find(({ id }) => id === event.target.value) ?? null))}
        className={SELECT_INPUT}
      >
        <option value="none">None</option>
        {isGone && <option value="gone" disabled>Earlier reference</option>}
        {usable.map(({ id, profile, setup }) => (
          <option key={id} value={id}>{`${profile.name} (${describeSetup(setup, ['focalMm', 'aperture'])})`}</option>
        ))}
      </select>
    </>
  );
}
