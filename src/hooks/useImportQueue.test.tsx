import { useRef, useState } from 'react';
import { act, renderHook, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { DocumentTab } from '../types';
import { isRawExtension } from '../utils/rawImport';
import { useImportQueue } from './useImportQueue';

const extensionOf = (name: string) => name.slice(name.lastIndexOf('.'));
const files = (...names: string[]) => names.map((name) => ({ file: new File([], name) }));
const roll = (count: number, from = 1) => files(...Array.from({ length: count }, (_, index) => `${String(index + from).padStart(2, '0')}.nef`));
const makeTab = (name: string, dirty = false) => ({
  id: name, document: { id: name, dirty, status: 'ready', source: { name, extension: extensionOf(name) } },
}) as unknown as DocumentTab;

function setup(limit: number) {
  const started: string[] = [];
  const broken = new Set<string>();
  const madeRoom = vi.fn();
  const onFramesOpened = vi.fn();
  const setActiveTabId = vi.fn();
  let gate: Promise<void> | null = null;
  let mostOpen = 0;
  const view = renderHook(() => {
    const [tabs, setTabs] = useState<DocumentTab[]>([]);
    const tabsRef = useRef(tabs);
    tabsRef.current = tabs;
    mostOpen = Math.max(mostOpen, tabs.length);
    const closeFrame = (id: string) => setTabs((current) => current.filter((tab) => tab.id !== id));
    const queue = useImportQueue({
      tabs, tabsRef, limit, closeFrame, onFramesOpened, setActiveTabId,
      isRawFile: (file) => isRawExtension(extensionOf(file.name)),
      onMadeRoom: madeRoom,
      importFile: async ({ name }) => {
        started.push(name);
        setTabs((current) => [...current, makeTab(name)]);
        await gate;
        if (!broken.has(name)) return name;
        closeFrame(name);
        return null;
      },
    });
    return { queue, tabs, closeFrame, edit: (id: string) => setTabs((current) => current.map((tab) => tab.id === id ? makeTab(id, true) : tab)) };
  });
  const names = () => view.result.current.tabs.map((tab) => tab.id);
  const idle = (waiting: number) => waitFor(() => {
    expect(view.result.current.queue).toMatchObject({ running: false, waiting });
  });
  return {
    view, started, broken, madeRoom, onFramesOpened, setActiveTabId, names, idle,
    mostOpen: () => mostOpen,
    hold: () => { let open = () => {}; gate = new Promise((resolve) => { open = resolve; }); return () => { gate = null; open(); }; },
  };
}

describe('useImportQueue', () => {
  it('opens as many as allowed, at the limit and one above it', async () => {
    const { view, names, idle, onFramesOpened, setActiveTabId } = setup(2);
    act(() => view.result.current.queue.add(roll(2)));
    await idle(0);
    expect(names()).toEqual(['01.nef', '02.nef']);
    expect(setActiveTabId).toHaveBeenCalledWith('01.nef');
    expect(onFramesOpened).toHaveBeenCalledWith(['01.nef', '02.nef']);
    act(() => view.result.current.queue.add(roll(1, 3)));
    await idle(1);
    expect(names()).toEqual(['01.nef', '02.nef']);
    act(() => view.result.current.closeFrame('01.nef'));
    await idle(0);
    expect(names()).toEqual(['02.nef', '03.nef']);
  });

  it('takes a 36-frame roll through two places, in order, none missing or double', async () => {
    const { view, started, idle, mostOpen, madeRoom } = setup(2);
    act(() => view.result.current.queue.add(roll(36)));
    for (let waiting = 34; waiting > 0; waiting -= 1) {
      await idle(waiting);
      act(() => view.result.current.queue.openNext());
    }
    await idle(0);
    expect(started).toEqual(roll(36).map(({ file }) => file.name));
    expect(mostOpen()).toBe(2);
    expect(madeRoom).toHaveBeenCalledTimes(34);
  });

  it('puts a second drop behind the first, even during a decode', async () => {
    const { view, started, idle, hold } = setup(8);
    const letGo = hold();
    act(() => { view.result.current.queue.add(roll(2)); });
    act(() => { view.result.current.queue.add(files('a.tif', 'b.nef')); });
    letGo();
    await idle(0);
    expect(started).toEqual(['01.nef', '02.nef', 'a.tif', 'b.nef']);
  });

  it('forgets the rest when cancelled during a decode, and starts clean after', async () => {
    const { view, started, names, idle, hold } = setup(8);
    const letGo = hold();
    act(() => view.result.current.queue.add(roll(5)));
    await waitFor(() => expect(started).toEqual(['01.nef']));
    act(() => view.result.current.queue.cancel());
    letGo();
    await idle(0);
    expect(names()).toEqual(['01.nef']);
    act(() => view.result.current.queue.add(roll(1, 9)));
    await idle(0);
    expect(names()).toEqual(['01.nef', '09.nef']);
  });

  it('goes on past a broken file, which takes no place', async () => {
    const { view, broken, names, idle } = setup(2);
    broken.add('02.nef');
    act(() => view.result.current.queue.add(roll(3)));
    await idle(0);
    expect(names()).toEqual(['01.nef', '03.nef']);
  });

  it('never closes an edited frame', async () => {
    const { view, names, idle, madeRoom } = setup(2);
    act(() => view.result.current.queue.add(roll(4)));
    await idle(2);
    act(() => view.result.current.edit('01.nef'));
    act(() => view.result.current.queue.openNext());
    await idle(1);
    expect(names()).toEqual(['01.nef', '03.nef']);
    act(() => view.result.current.edit('03.nef'));
    expect(view.result.current.queue.canMakeRoom).toBe(false);
    act(() => view.result.current.queue.openNext());
    await idle(1);
    expect(names()).toEqual(['01.nef', '03.nef']);
    expect(madeRoom).toHaveBeenCalledTimes(1);
  });
});
