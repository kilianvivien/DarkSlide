// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { buildManifest, summarizeReleaseNotes } from './updater-manifest.mjs';

describe('updater manifest', () => {
  it('maps every signed bundle to its updater platform keys', () => {
    const manifest = buildManifest({
      tag: 'v1.3.2',
      pubDate: '2026-11-07T10:00:00.123Z',
      notes: 'Notes',
      signatures: {
        'DarkSlide_1.3.2_universal.app.tar.gz': 'mac-sig\n',
        'DarkSlide_1.3.2_amd64.AppImage': 'appimage-sig',
        'DarkSlide_1.3.2_amd64.deb': 'deb-sig',
        'DarkSlide_1.3.2_x64-setup.exe': 'nsis-sig',
        'DarkSlide_1.3.2_x64_en-US.msi': 'msi-sig',
      },
    });

    expect(manifest.version).toBe('1.3.2');
    expect(manifest.pub_date).toBe('2026-11-07T10:00:00Z');
    expect(manifest.platforms['darwin-aarch64']).toEqual({
      signature: 'mac-sig',
      url: 'https://github.com/kilianvivien/DarkSlide/releases/download/v1.3.2/DarkSlide_1.3.2_universal.app.tar.gz',
    });
    expect(manifest.platforms['darwin-x86_64']).toEqual(manifest.platforms['darwin-aarch64']);
    expect(manifest.platforms['linux-x86_64'].signature).toBe('appimage-sig');
    expect(manifest.platforms['linux-x86_64-deb'].signature).toBe('deb-sig');
    expect(manifest.platforms['windows-x86_64'].signature).toBe('nsis-sig');
    expect(manifest.platforms['windows-x86_64-msi'].signature).toBe('msi-sig');
  });

  it('lists only the platforms present on the release', () => {
    const manifest = buildManifest({
      tag: 'v1.3.2',
      signatures: { 'DarkSlide_1.3.2_x64-setup.exe': 'nsis-sig' },
    });
    expect(Object.keys(manifest.platforms).sort()).toEqual(['windows-x86_64', 'windows-x86_64-nsis']);
  });

  it('refuses a release with nothing signed', () => {
    expect(() => buildManifest({ tag: 'v1.3.2', signatures: {} })).toThrow(/no signed updater bundles/);
  });

  it('summarizes release notes as their plain lead paragraph', () => {
    const markdown = '# DarkSlide v1.3.2\n\nDarkSlide 1.3.2 **updates itself** via [GitHub](https://github.com).\nSecond line.\n\n## Highlights\n\n- More';
    expect(summarizeReleaseNotes(markdown)).toBe('DarkSlide 1.3.2 updates itself via GitHub. Second line.');
  });
});
