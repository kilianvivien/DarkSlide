const STORAGE_KEY = 'darkslide_auto_dust';

/** Whether scans opened from now on look for dust by themselves. */
export function loadAutoDust() {
  try {
    return localStorage.getItem(STORAGE_KEY) === 'on';
  } catch {
    return false;
  }
}

export function saveAutoDust(enabled: boolean) {
  try {
    localStorage.setItem(STORAGE_KEY, enabled ? 'on' : 'off');
  } catch {
    // The choice still applies to the open frame.
  }
}
