import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { beginExportActivity } from './exportActivity';

const { invoke, isDesktopShell } = vi.hoisted(() => ({ invoke: vi.fn(), isDesktopShell: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('./fileBridge', () => ({ isDesktopShell }));
vi.mock('./diagnostics', () => ({ appendDiagnostic: vi.fn() }));

beforeEach(() => {
  vi.stubGlobal('navigator', { platform: 'MacIntel' });
  isDesktopShell.mockReturnValue(true);
  invoke.mockReset().mockResolvedValue(undefined);
});
afterEach(() => vi.unstubAllGlobals());

it('holds one native activity across overlapping exports and releases it once', async () => {
  const [endBatch, endFrame] = await Promise.all([beginExportActivity(), beginExportActivity()]);
  expect(invoke.mock.calls).toEqual([['set_export_activity', { active: true }]]);
  await endFrame();
  await endFrame();
  expect(invoke).toHaveBeenCalledTimes(1);
  await endBatch();
  expect(invoke).toHaveBeenLastCalledWith('set_export_activity', { active: false });
});

it('serializes a new export behind an unfinished stop', async () => {
  const end = await beginExportActivity();
  let unblock!: () => void;
  invoke.mockImplementationOnce(() => new Promise<void>((resolve) => { unblock = resolve; }));
  const stopping = end();
  const next = beginExportActivity();
  await Promise.resolve();
  expect(invoke).toHaveBeenCalledTimes(2);
  unblock();
  await stopping;
  await (await next)();
  expect(invoke.mock.calls.map(([, options]) => options.active)).toEqual([true, false, true, false]);
});

it('keeps exporting if the optional native command fails', async () => {
  invoke.mockRejectedValue(new Error('unavailable'));
  await (await beginExportActivity())();
  expect(invoke).toHaveBeenCalledTimes(2);
});

it('skips native activity in browsers and on other desktop platforms', async () => {
  isDesktopShell.mockReturnValue(false);
  await (await beginExportActivity())();
  isDesktopShell.mockReturnValue(true);
  vi.stubGlobal('navigator', { platform: 'Linux x86_64' });
  await (await beginExportActivity())();
  expect(invoke).not.toHaveBeenCalled();
});

it('ends a batch activity when the consumer stops reading progress', async () => {
  const { runBatch } = await import('./batchProcessor');
  const { createDefaultSettings, DEFAULT_COLOR_MANAGEMENT, DEFAULT_EXPORT_OPTIONS, FILM_PROFILES } = await import('../constants');
  const batch = runBatch({} as never, [{
    id: 'tab', kind: 'open-tab', filename: 'tab.tiff', size: 1, status: 'pending',
  }], createDefaultSettings(), FILM_PROFILES[0], null, DEFAULT_COLOR_MANAGEMENT, null,
  DEFAULT_EXPORT_OPTIONS, null, { cancelled: false });
  expect((await batch.next()).value).toEqual({ type: 'start', entryId: 'tab' });
  await batch.return(undefined);
  expect(invoke.mock.calls.map(([, options]) => options.active)).toEqual([true, false]);
});
