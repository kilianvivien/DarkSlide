import { useEffect } from 'react';
import { useEvent } from './useEvent';
import { isModalOpen } from './useModalA11y';

export type ShortcutDefinition = {
  key: string;
  meta?: boolean;
  alt?: boolean;
  shift?: boolean;
  handler: () => void;
  when?: () => boolean;
  /** Also works while a dialog is open. */
  inDialogs?: boolean;
};

export type ShortcutMap = Record<string, ShortcutDefinition>;

type UseKeyboardShortcutsOptions = {
  shortcuts: ShortcutMap;
  /** Ignore keyboard shortcuts, e.g. while a modal owns the keyboard. */
  paused?: boolean;
  onMenuAction?: (action: string) => void;
  onMenuOpenRecent?: (path: string) => void;
  onOpenFiles?: (paths: string[]) => void;
  enableMenuEvents?: boolean;
};

// Digits need Shift on a French keyboard, and Shift turns brackets and digits
// into other characters, so these keys also count by their place.
const KEY_CODES: Record<string, string> = { '[': 'BracketLeft', ']': 'BracketRight' };

function matchesKey(shortcut: ShortcutDefinition, event: KeyboardEvent) {
  const wanted = shortcut.key.toLowerCase();
  if (wanted === event.key.toLowerCase()) return true;
  return event.code !== '' && event.code === (/^\d$/.test(wanted) ? `Digit${wanted}` : KEY_CODES[wanted]);
}

function isEditableTarget(target: EventTarget | null) {
  const element = target instanceof HTMLElement ? target : null;
  if (!element) {
    return false;
  }

  return Boolean(
    element.closest('input, textarea, select, [contenteditable="true"]'),
  );
}

export function useKeyboardShortcuts({
  shortcuts,
  paused = false,
  onMenuAction,
  onMenuOpenRecent,
  onOpenFiles,
  enableMenuEvents = false,
}: UseKeyboardShortcutsOptions) {
  const getShortcuts = useEvent(() => shortcuts);
  const handleMenuAction = useEvent((action: string) => {
    onMenuAction?.(action);
  });
  const handleMenuOpenRecent = useEvent((path: string) => {
    onMenuOpenRecent?.(path);
  });
  const handleOpenFiles = useEvent((paths: string[]) => {
    onOpenFiles?.(paths);
  });

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      // A focused control (e.g. arrow-nudging the crop box) already used it.
      if (paused || event.defaultPrevented) return;
      const entries = Object.values(getShortcuts());
      const inDialog = isModalOpen();

      for (const shortcut of entries) {
        if (!matchesKey(shortcut, event) || (inDialog && !shortcut.inDialogs)) {
          continue;
        }

        if (Boolean(shortcut.meta) !== Boolean(event.metaKey || event.ctrlKey)) {
          continue;
        }

        if (Boolean(shortcut.shift) !== Boolean(event.shiftKey)) {
          continue;
        }

        // Modifiers must match exactly, so plain, Alt and command variants of
        // the same key stay separate.
        if (Boolean(shortcut.alt) !== Boolean(event.altKey)) {
          continue;
        }

        if (shortcut.when && !shortcut.when()) {
          continue;
        }

        if (!shortcut.meta && isEditableTarget(event.target)) {
          continue;
        }

        event.preventDefault();
        shortcut.handler();
        break;
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [getShortcuts, paused]);

  useEffect(() => {
    if (!enableMenuEvents) {
      return;
    }

    let cancelled = false;
    let unlisten: (() => void) | null = null;

    (async () => {
      try {
        const { listen } = await import('@tauri-apps/api/event');
        if (cancelled) {
          return;
        }

        const unlistenAction = await listen<string>('menu-action', (event) => {
          handleMenuAction(event.payload);
        });
        if (cancelled) { unlistenAction(); return; }

        const unlistenRecent = await listen<string>('menu-open-recent', (event) => {
          handleMenuOpenRecent(event.payload);
        });
        if (cancelled) { unlistenAction(); unlistenRecent(); return; }

        // While starting, a file can arrive both as an event and in the list
        // below. Later, opening the same file again is meant.
        let isStarting = true;
        const seenOpenedPaths = new Set<string>();
        const handleOpenedPaths = (paths: string[]) => {
          const nextPaths = paths.filter((path) => !isStarting || !seenOpenedPaths.has(path));
          nextPaths.forEach((path) => seenOpenedPaths.add(path));
          if (nextPaths.length > 0) {
            handleOpenFiles(nextPaths);
          }
        };

        const unlistenOpenFiles = await listen<string[]>('app-open-files', (event) => {
          handleOpenedPaths(event.payload);
        });
        if (cancelled) { unlistenAction(); unlistenRecent(); unlistenOpenFiles(); return; }

        const { invoke } = await import('@tauri-apps/api/core');
        const pendingPaths = await invoke<string[]>('drain_opened_files').catch(() => []);
        if (!cancelled && Array.isArray(pendingPaths)) {
          handleOpenedPaths(pendingPaths);
        }
        isStarting = false;

        unlisten = () => { unlistenAction(); unlistenRecent(); unlistenOpenFiles(); };
      } catch {
        // Ignore non-Tauri environments.
      }
    })();

    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [enableMenuEvents, handleMenuAction, handleMenuOpenRecent, handleOpenFiles]);
}
