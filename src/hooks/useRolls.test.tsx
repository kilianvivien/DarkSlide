import { act, render, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import { useRolls } from './useRolls';
import { Roll } from '../types';

function createLegacyRoll(id: string): Roll {
  return {
    id,
    name: `Roll ${id}`,
    filmStock: null,
    profileId: null,
    camera: null,
    date: null,
    notes: '',
    filmBaseSample: null,
    createdAt: Date.now(),
    directory: null,
  };
}

describe('useRolls', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it('migrates legacy v1 storage into v2 roll storage', async () => {
    window.localStorage.setItem('darkslide_rolls_v1', JSON.stringify({
      version: 1,
      rolls: [createLegacyRoll('legacy-roll')],
    }));

    let hookValue: ReturnType<typeof useRolls> | undefined;
    function Harness() {
      hookValue = useRolls();
      return null;
    }

    render(<Harness />);

    await waitFor(() => {
      expect(hookValue?.rolls.get('legacy-roll')).toBeTruthy();
    });

    act(() => {
      hookValue?.createRoll('Migrated Roll');
    });

    const migrated = JSON.parse(window.localStorage.getItem('darkslide_rolls_v2') ?? 'null');
    expect(migrated).toMatchObject({
      version: 2,
    });
    expect(migrated.rolls).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: 'legacy-roll',
      }),
    ]));
    expect(window.localStorage.getItem('darkslide_rolls_v1')).toBeNull();
  });

  it('stores a sampled film base on the roll', async () => {
    let hookValue: ReturnType<typeof useRolls> | undefined;
    function Harness() {
      hookValue = useRolls();
      return null;
    }

    render(<Harness />);

    let rollId = '';
    act(() => {
      rollId = hookValue?.createRoll('Test Roll').id ?? '';
    });

    act(() => {
      hookValue?.applyFilmBaseToRoll({ r: 245, g: 244, b: 243 }, rollId, 'adobe-rgb');
    });

    expect(hookValue?.rolls.get(rollId)?.filmBaseSample).toEqual({ r: 245, g: 244, b: 243 });
    expect(hookValue?.rolls.get(rollId)?.filmBaseSampleProfileId).toBe('adobe-rgb');
    const stored = JSON.parse(localStorage.getItem('darkslide_rolls_v2')!);
    expect(stored.rolls[0].filmBaseSampleProfileId).toBe('adobe-rgb');
  });

  it('keeps one roll per folder while many scans open in one go', () => {
    const { result } = renderHook(() => useRolls());
    // A long import keeps the callbacks of the render it started in.
    const { ensureRollForDirectory, updateRoll, getRollById } = result.current;
    const [first, second, other] = ['/scans/ani', '/scans/ani', '/scans/kars'].map((folder) => {
      let roll!: Roll;
      act(() => { roll = ensureRollForDirectory(folder); });
      return roll;
    });
    expect(second.id).toBe(first.id);
    expect(other.id).not.toBe(first.id);
    expect(result.current.rolls.size).toBe(2);
    act(() => updateRoll(first.id, { keepFramesSeparate: true }));
    expect(getRollById(first.id)?.keepFramesSeparate).toBe(true);
  });
});
