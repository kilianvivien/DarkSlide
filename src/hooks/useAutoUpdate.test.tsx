import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isUpdateOffered, updateDownloadPercent, useAutoUpdate } from './useAutoUpdate';

const mocks = vi.hoisted(() => ({
  check: vi.fn(),
  relaunch: vi.fn(),
  isDesktopShell: vi.fn(() => true),
}));

vi.mock('@tauri-apps/plugin-updater', () => ({ check: mocks.check }));
vi.mock('@tauri-apps/plugin-process', () => ({ relaunch: mocks.relaunch }));
vi.mock('../utils/fileBridge', () => ({ isDesktopShell: mocks.isDesktopShell }));

type ProgressEvent =
  | { event: 'Started'; data: { contentLength?: number } }
  | { event: 'Progress'; data: { chunkLength: number } }
  | { event: 'Finished' };

function fakeUpdate(version = '1.4.0', install?: (onEvent: (event: ProgressEvent) => void) => Promise<void>) {
  return {
    version,
    body: 'Faster RAW import.\nMore details.',
    close: vi.fn(() => Promise.resolve()),
    downloadAndInstall: vi.fn(install ?? (async (onEvent) => {
      onEvent({ event: 'Started', data: { contentLength: 200 } });
      onEvent({ event: 'Progress', data: { chunkLength: 50 } });
      onEvent({ event: 'Progress', data: { chunkLength: 150 } });
      onEvent({ event: 'Finished' });
    })),
  };
}

describe('useAutoUpdate', () => {
  beforeEach(() => {
    mocks.check.mockReset();
    mocks.relaunch.mockReset();
    mocks.isDesktopShell.mockReturnValue(true);
    window.localStorage.clear();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('reports up to date on a manual check with no release', async () => {
    mocks.check.mockResolvedValue(null);
    const { result } = renderHook(() => useAutoUpdate());

    let outcome: Awaited<ReturnType<typeof result.current.check>> | undefined;
    await act(async () => {
      outcome = await result.current.check({ manual: true });
    });

    expect(outcome).toEqual({ kind: 'current' });
    expect(result.current.state.phase).toBe('idle');
    expect(result.current.state.lastCheckedAt).not.toBeNull();
    expect(isUpdateOffered(result.current.state)).toBe(false);
  });

  it('offers a release, installs it with progress, then waits for a restart', async () => {
    mocks.check.mockResolvedValue(fakeUpdate());
    const { result } = renderHook(() => useAutoUpdate());

    await act(async () => {
      await result.current.check();
    });
    expect(result.current.state.phase).toBe('available');
    expect(result.current.state.version).toBe('1.4.0');
    expect(isUpdateOffered(result.current.state)).toBe(true);

    await act(async () => {
      await result.current.install();
    });
    expect(result.current.state.phase).toBe('ready');
    expect(updateDownloadPercent(result.current.state)).toBe(100);
    expect(mocks.relaunch).not.toHaveBeenCalled();

    await act(async () => {
      await result.current.restart();
    });
    expect(mocks.relaunch).toHaveBeenCalledTimes(1);
  });

  it('keeps a skipped version quiet in background checks but offers it on a manual check', async () => {
    mocks.check.mockResolvedValue(fakeUpdate());
    const { result } = renderHook(() => useAutoUpdate());

    await act(async () => {
      await result.current.check();
    });
    act(() => result.current.skip());
    expect(isUpdateOffered(result.current.state)).toBe(false);

    await act(async () => {
      await result.current.check();
    });
    expect(result.current.state.phase).toBe('available');
    expect(isUpdateOffered(result.current.state)).toBe(false);

    await act(async () => {
      await result.current.check({ manual: true });
    });
    expect(isUpdateOffered(result.current.state)).toBe(true);
  });

  it('surfaces an install failure and allows a retry', async () => {
    const update = fakeUpdate('1.4.0', async () => {
      throw new Error('signature verification failed');
    });
    mocks.check.mockResolvedValue(update);
    const { result } = renderHook(() => useAutoUpdate());

    await act(async () => {
      await result.current.check();
    });
    await act(async () => {
      await result.current.install();
    });
    expect(result.current.state.phase).toBe('error');
    expect(result.current.state.error).toContain('signature');
    expect(isUpdateOffered(result.current.state)).toBe(true);

    update.downloadAndInstall.mockImplementationOnce(async () => undefined);
    await act(async () => {
      await result.current.install();
    });
    expect(result.current.state.phase).toBe('ready');
  });

  it('returns a failed outcome without leaving the checking phase', async () => {
    mocks.check.mockRejectedValue(new Error('network unreachable'));
    const { result } = renderHook(() => useAutoUpdate());

    let outcome: Awaited<ReturnType<typeof result.current.check>> | undefined;
    await act(async () => {
      outcome = await result.current.check({ manual: true });
    });
    expect(outcome).toEqual({ kind: 'failed', message: 'network unreachable' });
    expect(result.current.state.phase).toBe('idle');
  });

  it('checks in the background shortly after launch', async () => {
    vi.useFakeTimers();
    mocks.check.mockResolvedValue(null);
    renderHook(() => useAutoUpdate());

    expect(mocks.check).not.toHaveBeenCalled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(mocks.check).toHaveBeenCalledTimes(1);
  });

  it('does nothing in the browser build', async () => {
    mocks.isDesktopShell.mockReturnValue(false);
    const { result } = renderHook(() => useAutoUpdate());

    let outcome: Awaited<ReturnType<typeof result.current.check>> | undefined;
    await act(async () => {
      outcome = await result.current.check({ manual: true });
    });
    expect(outcome).toEqual({ kind: 'unsupported' });
    expect(result.current.state.supported).toBe(false);
    expect(mocks.check).not.toHaveBeenCalled();
  });
});
