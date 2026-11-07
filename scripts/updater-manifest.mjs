#!/usr/bin/env node
/**
 * Write the `latest.json` that installed copies of DarkSlide read to update
 * themselves.
 *
 *   node scripts/updater-manifest.mjs <assets-dir> <tag> [notes.md] > latest.json
 *
 * `<assets-dir>` holds the `.sig` files of a release (the Build workflow
 * downloads every one on the release, so a selective rebuild of one platform
 * keeps the others in the manifest). Each signature names the asset it signs;
 * the manifest points at that asset on the same GitHub release. The app reads
 *   https://github.com/kilianvivien/DarkSlide/releases/latest/download/latest.json
 * and checks the download against the public key in `src-tauri/tauri.conf.json`.
 *
 * Platform keys follow tauri-plugin-updater: it looks up `<os>-<arch>-<installer>`
 * first, then `<os>-<arch>`, so every bundle is listed under its installer key
 * and the preferred one per platform also under the plain key.
 */
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const REPOSITORY = 'kilianvivien/DarkSlide';

/** Asset suffix → platform keys. Earlier entries win the plain `<os>-<arch>` key. */
const BUNDLE_KINDS = [
  { suffix: '_universal.app.tar.gz', keys: ['darwin-aarch64-app', 'darwin-x86_64-app'], plain: ['darwin-aarch64', 'darwin-x86_64'] },
  { suffix: '.AppImage', keys: ['linux-x86_64-appimage'], plain: ['linux-x86_64'] },
  { suffix: '.deb', keys: ['linux-x86_64-deb'], plain: [] },
  { suffix: '-setup.exe', keys: ['windows-x86_64-nsis'], plain: ['windows-x86_64'] },
  { suffix: '.msi', keys: ['windows-x86_64-msi'], plain: [] },
];

/** The lead paragraph of the release notes, without Markdown emphasis or links. */
export function summarizeReleaseNotes(markdown) {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const paragraph = [];
  for (const line of lines) {
    if (line.startsWith('#')) {
      if (paragraph.length > 0) break;
      continue;
    }
    if (line.trim() === '') {
      if (paragraph.length > 0) break;
      continue;
    }
    paragraph.push(line.trim());
  }
  return paragraph
    .join(' ')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/(\*\*|__|`)/g, '')
    .trim();
}

/**
 * @param {{ tag: string; signatures: Record<string, string>; notes?: string; pubDate?: string }} input
 *   `signatures` maps an asset file name (without `.sig`) to its signature.
 */
export function buildManifest({ tag, signatures, notes = '', pubDate = new Date().toISOString() }) {
  const version = tag.replace(/^v/, '');
  const platforms = {};
  for (const kind of BUNDLE_KINDS) {
    const asset = Object.keys(signatures).sort().find((name) => name.endsWith(kind.suffix));
    if (!asset) continue;
    const entry = {
      signature: signatures[asset].trim(),
      url: `https://github.com/${REPOSITORY}/releases/download/${tag}/${encodeURIComponent(asset)}`,
    };
    for (const key of kind.keys) platforms[key] = entry;
    for (const key of kind.plain) platforms[key] ??= entry;
  }
  if (Object.keys(platforms).length === 0) {
    throw new Error(`no signed updater bundles found for ${tag}`);
  }
  return {
    version,
    notes,
    pub_date: pubDate.replace(/\.\d{3}Z$/, 'Z'),
    platforms,
  };
}

async function main([assetsDir, tag, notesFile]) {
  if (!assetsDir || !tag) {
    console.error('usage: updater-manifest.mjs <assets-dir> <tag> [notes.md]');
    process.exit(2);
  }
  const signatures = {};
  for (const name of await readdir(assetsDir)) {
    if (!name.endsWith('.sig')) continue;
    signatures[name.slice(0, -'.sig'.length)] = await readFile(join(assetsDir, name), 'utf8');
  }
  const notes = notesFile ? summarizeReleaseNotes(await readFile(notesFile, 'utf8').catch(() => '')) : '';
  process.stdout.write(`${JSON.stringify(buildManifest({ tag, signatures, notes }), null, 2)}\n`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  await main(process.argv.slice(2));
}
