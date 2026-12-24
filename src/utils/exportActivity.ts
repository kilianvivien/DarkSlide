import { invoke } from '@tauri-apps/api/core';
import { isDesktopShell } from './fileBridge';
import { appendDiagnostic } from './diagnostics';

// One activity for the entire batch, even when individual exports overlap or
// nest inside a roll. Serialize IPC so a late stop cannot cancel a new start.
let users = 0;
let pending = Promise.resolve();

function setActive(active: boolean) {
  pending = pending.then(() => invoke<void>('set_export_activity', { active })).catch((error) => {
    appendDiagnostic({ level: 'info', code: 'EXPORT_ACTIVITY_FAILED', message: String(error) });
  });
  return pending;
}

export async function beginExportActivity() {
  if (!isDesktopShell() || !navigator.platform?.startsWith('Mac')) return async () => {};
  if (++users === 1) await setActive(true);
  else await pending;
  let released = false;
  return async () => {
    if (released) return;
    released = true;
    if (--users === 0) await setActive(false);
  };
}
