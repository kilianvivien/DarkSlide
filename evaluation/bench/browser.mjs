// npm run bench:browser [-- chromium firefox webkit memory Img1858 ...]
// "memory" measures 1 to 8 open RAWs instead.
// Reads real RAWs in real browsers and compares them with the desktop engine.
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { launch, marks, memoryOf, peakDuring, serve } from './browserTools.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const bench = `${root}Resources/Bench`;
const wanted = process.argv.slice(2);
const engines = ['chromium', 'firefox', 'webkit'].filter((name) => !wanted.some((item) => item in marks) || wanted.includes(name));
const { scans } = JSON.parse(readFileSync(new URL('manifest.json', import.meta.url), 'utf8'));
const ids = wanted.filter((item) => scans.some((scan) => scan.id === item));
const chosen = scans.filter((scan) => (ids.length ? ids.includes(scan.id) : scan === scans[0]));
for (const scan of chosen) {
  if (!existsSync(`${bench}/cache/${scan.id}.rawipc`)) throw new Error('Run "npm run bench" first: it makes the pixels to compare with.');
}
const memoryOnly = wanted.includes('memory');
const CYCLES = 10;
const LIMITS = { sample: 2, tile: 1, previewMs: 5000, memoryMB: 600 };

// Of its own, so that two runs do not disturb each other.
const home = mkdtempSync(join(tmpdir(), 'darkslide-bench-'));
const site = join(home, 'site');
await build({ root, configFile: false, logLevel: 'error', build: { outDir: site, emptyOutDir: true, target: 'es2022', rollupOptions: { input: `${root}evaluation/bench/browser.html` } }, assetsInclude: ['**/*.wgsl'] });
const { server, origin } = await serve((path) => path.startsWith('/native/') ? join(bench, 'cache', path.slice(8)) : join(site, path));

let failed = false;
const check = (what, fine) => { if (!fine) { failed = true; console.log(`  TOO MUCH: ${what}`); } };
try {
  for (const engine of engines) {
    let browser;
    try { browser = await launch(engine, home); } catch (error) {
      failed = true; console.log(`${engine}: could not start. ${error.message.split('\n')[0]}`); continue;
    }
    try {
      const page = await browser.newPage();
      page.on('pageerror', (error) => console.log(`  ${error.message}`));
      await page.goto(`${origin}/evaluation/bench/browser.html`);
      await page.setInputFiles('input', chosen.map((scan) => `${bench}/scans/${scan.file}`));
      if (memoryOnly) {
        const files = readdirSync(`${bench}/scans/roll`).sort().slice(0, 8).map((name) => `${bench}/scans/roll/${name}`);
        for (const [count, awake] of [[1, null], [2, null], [4, null], [8, null], [8, 1]]) {
          await page.reload();
          await page.setInputFiles('input', files);
          const before = memoryOf(marks[engine]);
          const opened = await peakDuring(marks[engine], page.evaluate(([n, limit]) => globalThis.bench.open(n, limit), [count, awake]));
          await page.waitForTimeout(1000);
          const rest = memoryOf(marks[engine]);
          const exported = await peakDuring(marks[engine], page.evaluate((n) => globalThis.bench.exportFrame(n), count - 1));
          console.log(`${engine} ${count} open, ${awake ?? 'all'} awake: ${[before, rest, opened, exported].map(Math.round).join(' / ')} MB before / at rest / peak opening / peak exporting`);
        }
        continue;
      }
      console.log(`${engine} ${browser.version()}, WebGPU ${await page.evaluate(async () => Boolean(await navigator.gpu?.requestAdapter().catch(() => null)))}`);
      for (const [index, scan] of chosen.entries()) {
        const result = await page.evaluate(([at, url]) => globalThis.bench.compare(at, url), [index, `/native/${scan.id}.rawipc`]);
        console.log(`  ${scan.id} ${JSON.stringify(result, (_, value) => (typeof value === 'number' ? Number(value.toFixed(4)) : value))}`);
        check('pixels', result.pixels.worst <= LIMITS.sample);
        check('exported TIFF', result.worstTile <= LIMITS.tile && result.sixteenBit > 0.9 && result.depth.every((bits) => bits === 16));
        check('time to the first preview', result.previewMs <= LIMITS.previewMs);
        check('memory of the reader', result.readerMemoryMB <= LIMITS.memoryMB);
      }
      await page.setInputFiles('input', readdirSync(`${bench}/scans/roll`).sort().slice(0, 2).map((name) => `${bench}/scans/roll/${name}`));
      const slept = await page.evaluate(() => globalThis.bench.sleep());
      console.log(`  A sleeping frame: ${JSON.stringify(slept)}`);
      check('what a frame loses by sleeping', Object.values(slept).every(Boolean));
      await page.setInputFiles('input', chosen.map((scan) => `${bench}/scans/${scan.file}`));
      const corrected = await page.evaluate(() => globalThis.bench.flatField());
      console.log(`  A flat field on an open frame: ${JSON.stringify(corrected)}`);
      check('what a flat field does', Object.values(corrected).every(Boolean));
      const reader = []; const total = [];
      for (let i = 0; i < CYCLES; i += 1) {
        reader.push(Math.round(await page.evaluate(() => globalThis.bench.cycle(0))));
        total.push(Math.round(memoryOf(marks[engine])));
      }
      console.log(`  ${CYCLES} times: reader ${reader.join(' ')} MB, browser ${total.join(' ')} MB`);
      check('growth of the reader', reader.at(-1) <= reader[0]);
      const garbage = await page.evaluate(() => globalThis.bench.refusal('x.nef', Array.from({ length: 5000 }, (_, i) => i % 251)));
      const half = await page.evaluate((bytes) => globalThis.bench.refusal('half.nef', bytes), Array.from(readFileSync(`${bench}/scans/${chosen[0].file}`).subarray(0, 300_000)));
      console.log(`  Not a RAW: ${garbage}. Cut short: ${half}.`);
      check('a refusal', garbage === 'RAW_UNREADABLE' && ['RAW_DAMAGED', 'RAW_UNREADABLE'].includes(half));
    } catch (error) { failed = true; console.log(`  ${error.message}`); } finally { await browser.close(); }
  }
} finally {
  server.close();
  // Firefox may still be writing there. It is in the temporary folder anyway.
  try { rmSync(home, { recursive: true, force: true }); } catch { /* left to the system */ }
}
if (failed) process.exitCode = 1;
