// Starts the browsers for the benches, serves files to them and reads their memory.
import { execFileSync } from 'node:child_process';
import { createReadStream, existsSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, normalize } from 'node:path';

// BENCH_PLAYWRIGHT=/path uses another version, for browsers installed with it.
const playwright = await import(process.env.BENCH_PLAYWRIGHT ?? 'playwright-core');
export const marks = { chromium: 'ms-playwright/chromium', firefox: 'ms-playwright/firefox', webkit: 'ms-playwright/webkit' };

export function launch(engine, home) {
  // BENCH_FIREFOX=/path uses another copy than the one Playwright wants.
  const executablePath = process.env[`BENCH_${engine.toUpperCase()}`];
  // Firefox does not start when it cannot write to the user's own folder.
  const env = engine === 'firefox' ? { ...process.env, HOME: home, CFFIXED_USER_HOME: home } : undefined;
  return playwright[engine].launch({ executablePath, env });
}

/** Only this computer can reach it: the scans are private. */
export async function serve(findFile) {
  const types = { '.html': 'text/html', '.js': 'text/javascript', '.wasm': 'application/wasm', '.css': 'text/css', '.svg': 'image/svg+xml' };
  const server = createServer((request, response) => {
    const path = normalize(decodeURIComponent(new URL(request.url, 'http://localhost').pathname));
    const file = findFile(path);
    if (!existsSync(file) || !statSync(file).isFile()) { response.writeHead(404).end(); return; }
    response.writeHead(200, { 'content-type': types[extname(file)] ?? 'application/octet-stream' });
    createReadStream(file).pipe(response);
  });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  return { server, origin: `http://localhost:${server.address().port}` };
}

/** Memory of the browser's own processes, found by a mark on its command line. */
export function memoryOf(mark) {
  const rows = execFileSync('ps', ['-axo', 'pid=,ppid=,rss=,command='], { encoding: 'utf8', maxBuffer: 1 << 26 }).split('\n')
    .map((line) => /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/.exec(line)).filter(Boolean).map(([, pid, ppid, rss, command]) => ({ pid, ppid, rss: Number(rss), command }));
  const mine = new Set(rows.filter((row) => row.command.includes(mark)).map((row) => row.pid));
  for (let before = -1; before !== mine.size;) { before = mine.size; for (const row of rows) if (mine.has(row.ppid)) mine.add(row.pid); }
  return rows.filter((row) => mine.has(row.pid)).reduce((sum, row) => sum + row.rss, 0) / 1024;
}

export async function peakDuring(mark, work) {
  let peak = 0; let done = false;
  const watch = (async () => { while (!done) { peak = Math.max(peak, memoryOf(mark)); await new Promise((resolve) => { setTimeout(resolve, 100); }); } })();
  try { await work; } finally { done = true; await watch; }
  return peak;
}
