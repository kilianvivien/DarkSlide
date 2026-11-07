/**
 * Self-update for the desktop app.
 *
 * Every release published on GitHub carries a signed `latest.json` (written by
 * the Build workflow). `tauri-plugin-updater` reads it from
 * `releases/latest/download/latest.json`, compares versions, and verifies the
 * download against the public key in `tauri.conf.json` before replacing the
 * app. The browser build has nothing to update.
 *
 * A background check never interrupts: it only fills in this state, and the
 * banner appears when there is something to install that the user has not
 * skipped. A failed background check says nothing. A manual check (menu or
 * Settings) always answers, including "up to date". Installing and restarting
 * are separate steps so a download never closes open frames by surprise.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Update } from '@tauri-apps/plugin-updater';
import { isDesktopShell } from '../utils/fileBridge';
import { useEvent } from './useEvent';

const SKIPPED_UPDATE_KEY = 'darkslide_dismissed_update';
const FIRST_CHECK_DELAY_MS = 10_000;
const RECHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;

export type UpdatePhase =
  | 'idle'
  | 'checking'
  /** A newer release was found and has not been downloaded. */
  | 'available'
  | 'downloading'
  /** The new version is installed on disk; a restart switches to it. */
  | 'ready'
  /** The last install failed. A failed *check* returns to the prior phase. */
  | 'error';

export type UpdateCheckOutcome =
  | { kind: 'available'; version: string }
  | { kind: 'current' }
  | { kind: 'busy' }
  | { kind: 'unsupported' }
  | { kind: 'failed'; message: string };

export type UpdateState = {
  supported: boolean;
  phase: UpdatePhase;
  version: string | null;
  releaseNotes: string | null;
  /** Bytes downloaded so far; `total` is 0 when the server sent no length. */
  downloaded: number;
  total: number;
  error: string | null;
  /** Whether the banner offers the release. False for a skipped version found
   * in the background, or after "Later". */
  offered: boolean;
  lastCheckedAt: number | null;
};

function readSkippedVersion(): string | null {
  try {
    return window.localStorage.getItem(SKIPPED_UPDATE_KEY);
  } catch {
    return null;
  }
}

function writeSkippedVersion(version: string) {
  try {
    window.localStorage.setItem(SKIPPED_UPDATE_KEY, version);
  } catch {
    // Storage unavailable: the skip lasts for this session only.
  }
}

function messageOf(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

/** Percentage of the download, or null when the size is unknown. */
export function updateDownloadPercent(state: Pick<UpdateState, 'downloaded' | 'total'>): number | null {
  return state.total > 0 ? Math.min(100, Math.round((state.downloaded / state.total) * 100)) : null;
}

/** Whether the update banner is shown at all. */
export function isUpdateOffered(state: UpdateState): boolean {
  return state.offered && state.version !== null
    && (state.phase === 'available' || state.phase === 'downloading' || state.phase === 'ready' || state.phase === 'error');
}

export function useAutoUpdate() {
  const supported = useMemo(() => isDesktopShell(), []);
  const [state, setState] = useState<UpdateState>({
    supported,
    phase: 'idle',
    version: null,
    releaseNotes: null,
    downloaded: 0,
    total: 0,
    error: null,
    offered: false,
    lastCheckedAt: null,
  });
  // The plugin's handle to the pending release, and the phase as of the last
  // render, read synchronously so overlapping checks and installs are refused.
  const updateRef = useRef<Update | null>(null);
  const phaseRef = useRef<UpdatePhase>('idle');
  const setPhase = useCallback((phase: UpdatePhase, patch: Partial<UpdateState> = {}) => {
    phaseRef.current = phase;
    setState((current) => ({ ...current, ...patch, phase }));
  }, []);

  const releaseHandle = useCallback(() => {
    const handle = updateRef.current;
    updateRef.current = null;
    void handle?.close().catch(() => undefined);
  }, []);

  const check = useCallback(async ({ manual = false }: { manual?: boolean } = {}): Promise<UpdateCheckOutcome> => {
    if (!supported) {
      return { kind: 'unsupported' };
    }
    const phase = phaseRef.current;
    // Never re-check out from under a download, or away from an update that
    // is already installed and waiting for a restart.
    if (phase === 'checking' || phase === 'downloading') {
      return { kind: 'busy' };
    }
    if (phase === 'ready') {
      if (manual) {
        setState((current) => ({ ...current, offered: true }));
      }
      return { kind: 'available', version: state.version ?? '' };
    }

    const previousPhase = phase;
    setPhase('checking');
    let update: Update | null;
    try {
      const { check: checkForUpdate } = await import('@tauri-apps/plugin-updater');
      update = await checkForUpdate();
    } catch (error) {
      setPhase(previousPhase === 'error' ? 'error' : updateRef.current ? 'available' : 'idle', { lastCheckedAt: Date.now() });
      return { kind: 'failed', message: messageOf(error) };
    }

    releaseHandle();
    if (!update) {
      setPhase('idle', {
        version: null,
        releaseNotes: null,
        downloaded: 0,
        total: 0,
        error: null,
        offered: false,
        lastCheckedAt: Date.now(),
      });
      return { kind: 'current' };
    }

    updateRef.current = update;
    const skipped = readSkippedVersion() === update.version;
    setPhase('available', {
      version: update.version,
      releaseNotes: update.body?.trim() || null,
      downloaded: 0,
      total: 0,
      error: null,
      offered: manual || !skipped,
      lastCheckedAt: Date.now(),
    });
    return { kind: 'available', version: update.version };
  }, [releaseHandle, setPhase, state.version, supported]);

  const install = useCallback(async () => {
    const update = updateRef.current;
    const phase = phaseRef.current;
    if (!update || phase === 'downloading' || phase === 'ready') {
      return;
    }
    setPhase('downloading', { downloaded: 0, total: 0, error: null, offered: true });
    let downloaded = 0;
    let total = 0;
    try {
      await update.downloadAndInstall((event) => {
        if (event.event === 'Started') {
          total = event.data.contentLength ?? 0;
        } else if (event.event === 'Progress') {
          downloaded += event.data.chunkLength;
        } else {
          downloaded = total || downloaded;
        }
        setState((current) => ({ ...current, downloaded, total }));
      });
      setPhase('ready');
    } catch (error) {
      setPhase('error', { error: messageOf(error) });
    }
  }, [setPhase]);

  const restart = useCallback(async () => {
    const { relaunch } = await import('@tauri-apps/plugin-process');
    await relaunch();
  }, []);

  /** Stay quiet about this version in background checks. */
  const skip = useCallback(() => {
    if (state.version) {
      writeSkippedVersion(state.version);
    }
    releaseHandle();
    setPhase('idle', { version: null, releaseNotes: null, downloaded: 0, total: 0, error: null, offered: false });
  }, [releaseHandle, setPhase, state.version]);

  /** Hide the offer until the next check. An installed update stays installed. */
  const later = useCallback(() => {
    setState((current) => ({ ...current, offered: false }));
  }, []);

  const backgroundCheck = useEvent(() => {
    void check();
  });

  useEffect(() => {
    if (!supported) {
      return;
    }
    let interval: number | undefined;
    const first = window.setTimeout(() => {
      backgroundCheck();
      interval = window.setInterval(backgroundCheck, RECHECK_INTERVAL_MS);
    }, FIRST_CHECK_DELAY_MS);

    return () => {
      window.clearTimeout(first);
      if (interval !== undefined) {
        window.clearInterval(interval);
      }
    };
  }, [backgroundCheck, supported]);

  useEffect(() => releaseHandle, [releaseHandle]);

  return { state, check, install, restart, skip, later };
}
