// npm run bench:browser [-- chromium firefox webkit Img1858 ...]
// Reads real RAWs in real browsers and compares them with the desktop engine.
import { execFileSync } from 'node:child_process';
import { createReadStream, existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';

// BENCH_PLAYWRIGHT=/path uses another version, for browsers installed with it.
const playwright = await import(process.env.BENCH_PLAYWRIGHT ?? 'playwright-core');
const root = fileURLToPath(new URL('../../', import.meta.url));
const bench = `${root}Resources/Bench`;
const wanted = process.argv.slice(2);
const engines = ['chromium', 'firefox', 'webkit'].filter((name) => !wanted.some((item) => item in playwright) || wanted.includes(name));
const { scans } = JSON.parse(readFileSync(new URL('manifest.json', import.meta.url), 'utf8'));
const ids = wanted.filter((item) => scans.some((scan) => scan.id === item));
const chosen = scans.filter((scan) => (ids.length ? ids.includes(scan.id) : scan === scans[0]));
for (const scan of chosen) {
  if (!existsSync(`${bench}/cache/${scan.id}.rawipc`)) throw new Error('Run "npm run bench" first: it makes the pixels to compare with.');
}
const home = mkdtempSync(join(tmpdir(), 'darkslide-bench-'));
const CYCLES = 10;
const LIMITS = { sample: 2, tile: 1, previewMs: 5000, memoryMB: 600 };

const site = `${bench}/cache/browser`;
await build({ root, configFile: false, logLevel: 'error', build: { outDir: site, emptyOutDir: true, target: 'es2022', rollupOptions: { input: `${root}evaluation/bench/browser.html` } }, assetsInclude: ['**/*.wgsl'] });
const types = { '.html': 'text/html', '.js': 'text/javascript', '.wasm': 'application/wasm' };
// Only this computer can reach it: the scans are private.
const server = createServer((request, response) => {
  const path = normalize(decodeURIComponent(new URL(request.url, 'http://localhost').pathname));
  const file = path.startsWith('/native/') ? join(bench, 'cache', path.slice(8)) : join(site, path);
  if (!existsSync(file) || !statSync(file).isFile()) { response.writeHead(404).end(); return; }
  response.writeHead(200, { 'content-type': types[extname(file)] ?? 'application/octet-stream' });
  createReadStream(file).pipe(response);
});
await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
const origin = `http://localhost:${server.address().port}`;

/** Memory of the browser's own processes, found by a mark on its command line. */
function memoryOf(mark) {
  const rows = execFileSync('ps', ['-axo', 'pid=,ppid=,rss=,command='], { encoding: 'utf8', maxBuffer: 1 << 26 }).split('\n')
    .map((line) => /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/.exec(line)).filter(Boolean).map(([, pid, ppid, rss, command]) => ({ pid, ppid, rss: Number(rss), command }));
  const mine = new Set(rows.filter((row) => row.command.includes(mark)).map((row) => row.pid));
  for (let before = -1; before !== mine.size;) { before = mine.size; for (const row of rows) if (mine.has(row.ppid)) mine.add(row.pid); }
  return rows.filter((row) => mine.has(row.pid)).reduce((sum, row) => sum + row.rss, 0) / 1024;
}

let failed = false;
const check = (what, fine) => { if (!fine) { failed = true; console.log(`  TOO MUCH: ${what}`); } };
try {
  for (const engine of engines) {
    let browser;
    // BENCH_FIREFOX=/path uses another copy than the one Playwright wants.
    const executablePath = process.env[`BENCH_${engine.toUpperCase()}`];
    // Firefox does not start when it cannot write to the user's own folder.
    const env = engine === 'firefox' ? { ...process.env, HOME: home, CFFIXED_USER_HOME: home } : undefined;
    try { browser = await playwright[engine].launch({ executablePath, env }); } catch (error) {
      failed = true; console.log(`${engine}: could not start. ${error.message.split('\n')[0]}`); continue;
    }
    try {
      const page = await browser.newPage();
      page.on('pageerror', (error) => console.log(`  ${error.message}`));
      await page.goto(`${origin}/evaluation/bench/browser.html`);
      await page.setInputFiles('input', chosen.map((scan) => `${bench}/scans/${scan.file}`));
      console.log(`${engine} ${browser.version()}, WebGPU ${await page.evaluate(async () => Boolean(await navigator.gpu?.requestAdapter().catch(() => null)))}`);
      for (const [index, scan] of chosen.entries()) {
        const result = await page.evaluate(([at, url]) => globalThis.bench.compare(at, url), [index, `/native/${scan.id}.rawipc`]);
        console.log(`  ${scan.id} ${JSON.stringify(result, (_, value) => (typeof value === 'number' ? Number(value.toFixed(4)) : value))}`);
        check('pixels', result.pixels.worst <= LIMITS.sample);
        check('exported TIFF', result.worstTile <= LIMITS.tile && result.sixteenBit > 0.9 && result.depth.every((bits) => bits === 16));
        check('time to the first preview', result.previewMs <= LIMITS.previewMs);
        check('memory of the reader', result.readerMemoryMB <= LIMITS.memoryMB);
      }
      const reader = []; const total = [];
      const mark = engine === 'chromium' ? 'ms-playwright/chromium' : `ms-playwright/${engine}`;
      for (let i = 0; i < CYCLES; i += 1) {
        reader.push(Math.round(await page.evaluate(() => globalThis.bench.cycle(0))));
        total.push(Math.round(memoryOf(mark)));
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
