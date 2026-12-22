import { describe, expect, it } from 'vitest';
import config from '../../src-tauri/tauri.conf.json';

describe('desktop security policy', () => {
  // Without these, Tauri silently falls back to sending pixels as text: ten
  // times the memory and several times slower.
  it('lets binary data through the desktop bridge', () => {
    const connect = config.app.security.csp.split(';').find((rule) => rule.trim().startsWith('connect-src'));
    expect(connect).toContain(' ipc:');
    expect(connect).toContain(' http://ipc.localhost');
  });
});
