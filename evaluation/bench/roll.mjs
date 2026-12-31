// npm run bench:roll [-- chromium firefox webkit open convert 6]
// Takes a 36-frame roll of NEFs, with a broken file in the middle, through the
// built page: opened two at a time, and through Convert Files. Run "npm run
// build" first. A number uses fewer frames.
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, marks, memoryOf, serve } from './browserTools.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const folder = `${root}Resources/Bench/scans/roll`;
const wanted = process.argv.slice(2);
const pick = (all) => (all.some((item) => wanted.includes(item)) ? all.filter((item) => wanted.includes(item)) : all);
const count = Number(wanted.find((item) => /^\d+$/.test(item)) ?? 36);
const LIMIT = 2;
if (!existsSync(`${root}dist/index.html`)) throw new Error('Run "npm run build" first.');

const home = mkdtempSync(join(tmpdir(), 'darkslide-roll-'));
const names = readdirSync(folder).filter((name) => name.endsWith('.nef')).sort().slice(0, count);
if (names.length < count) throw new Error(`Only ${names.length} frames in ${folder}.`);
const files = names.map((name) => `${folder}/${name}`);
const broken = join(home, 'broken.nef');
writeFileSync(broken, readFileSync(files[0]).subarray(0, 300_000));
files.splice(Math.floor(count / 2), 0, broken);

const { server, origin } = await serve((path) => join(root, 'dist', path === '/' ? 'index.html' : path));
let failed = false;
const check = (what, fine) => { if (!fine) { failed = true; console.log(`  WRONG: ${what}`); } };

/** The most memory in each sixth of a run, to see whether it grows. */
function watchMemory(engine) {
  const samples = [];
  const timer = setInterval(() => samples.push(memoryOf(marks[engine])), 500);
  return () => {
    clearInterval(timer);
    const part = Math.max(1, Math.ceil(samples.length / 6));
    return Array.from({ length: Math.ceil(samples.length / part) }, (_, index) => Math.round(Math.max(...samples.slice(index * part, (index + 1) * part))));
  };
}
// A short run only shows the browser warming up.
const isLevel = (peaks) => count < 24 || peaks.at(-1) <= Math.max(...peaks.slice(0, 3)) * 1.15;

async function openRoll(page, engine) {
  const events = [];
  await page.exposeFunction('noteDiagnostic', (code, message) => { events.push(`${code} ${message}`); });
  await page.addInitScript(() => {
    const set = Storage.prototype.setItem; const seen = new Set();
    Storage.prototype.setItem = function setItem(key, value) {
      set.call(this, key, value);
      if (key !== 'darkslide_diagnostics_v1') return;
      for (const entry of JSON.parse(value)) {
        const id = entry.id ?? JSON.stringify(entry);
        if (seen.has(id)) continue;
        seen.add(id);
        if (['FILE_IMPORTED', 'IMPORT_FAILED', 'WORKER_FATAL', 'IMPORT_STALE_IGNORED'].includes(entry.code)) globalThis.noteDiagnostic(entry.code, entry.message);
      }
    };
    localStorage.setItem('darkslide_max_open_raws', '2');
  });
  await page.goto(origin);
  const stop = watchMemory(engine);
  const startedAt = Date.now();
  await page.locator('input[type=file]').first().setInputFiles(files);
  let mostOpen = 0;
  const next = page.getByRole('button', { name: 'Open next' });
  const bar = page.getByLabel('Files waiting to open');
  await bar.waitFor();
  while (await bar.count()) {
    const text = await bar.textContent().catch(() => null);
    mostOpen = Math.max(mostOpen, Number(/^(\d+) RAW/.exec(text ?? '')?.[1] ?? 0));
    await next.click({ timeout: 500 }).catch(() => undefined);
  }
  while (events.length < files.length && Date.now() - startedAt < files.length * 15_000) await page.waitForTimeout(200);
  const seconds = Math.round((Date.now() - startedAt) / 1000);
  const memory = stop();
  const order = events.filter((event) => event.startsWith('FILE_IMPORTED')).map((event) => event.slice(14));
  console.log(`${engine} open: ${order.length} of ${count} in ${seconds} s, at most ${mostOpen} open, memory ${memory.join(' ')} MB`);
  check('the order', order.join() === names.join());
  check('other events', events.filter((event) => !event.startsWith('FILE_IMPORTED')).length === 1 && events.some((event) => event.startsWith('IMPORT_FAILED')));
  check('the limit', mostOpen <= LIMIT);
  check('level memory', isLevel(memory));
}

async function convertRoll(page, engine) {
  await page.goto(origin);
  await page.locator('input[type=file]').first().setInputFiles(files[0]);
  await page.getByRole('button', { name: /^Export/ }).first().waitFor();
  await page.waitForTimeout(4000);
  const downloads = [];
  page.on('download', (download) => downloads.push((async () => {
    const digest = createHash('sha256').update(readFileSync(await download.path())).digest('hex');
    await download.delete();
    return { name: download.suggestedFilename(), digest };
  })()));
  // The panel of the tool rail. The Export button of the header would save the open frame.
  await page.getByRole('navigation').getByRole('button', { name: 'Export' }).click();
  await page.getByRole('button', { name: /Convert Files/ }).first().click();
  check('nothing saved yet', downloads.length === 0);
  const dialog = page.getByRole('dialog', { name: 'Convert Files' });
  // Frames open in the app are listed too.
  await dialog.getByRole('button', { name: 'Clear' }).click();
  await dialog.locator('input[type=file]').setInputFiles(files);
  // The open frame comes back when its preview is done after the list was cleared.
  await page.waitForTimeout(3000);
  if (await dialog.getByText('Open in app').count()) await dialog.getByRole('button', { name: `Remove ${names[0]}` }).first().click({ force: true });
  check('only the chosen files listed', await dialog.getByText('Open in app').count() === 0 && await dialog.getByText('Added file').count() === files.length);
  const stop = watchMemory(engine);
  const startedAt = Date.now();
  await dialog.getByRole('button', { name: /^Convert \d+/ }).click();
  const retry = dialog.getByRole('button', { name: /^Retry 1 failed/ });
  await retry.waitFor({ timeout: files.length * 40_000 });
  const seconds = Math.round((Date.now() - startedAt) / 1000);
  const memory = stop();
  const first = downloads.length;
  await retry.click();
  await page.waitForTimeout(500);
  await retry.waitFor({ timeout: 30_000 });
  await page.waitForTimeout(1000);
  const saved = await Promise.all(downloads);
  console.log(`${engine} convert: ${saved.length} files in ${seconds} s, memory ${memory.join(' ')} MB`);
  if (saved.length !== count) console.log(`  saved: ${saved.map(({ name }) => name).join(' ')}`);
  check('the names and their order', saved.map(({ name }) => name.split(/[._]/)[0]).join() === names.map((name) => name.split('.')[0]).join());
  check('double files', new Set(saved.map(({ digest }) => digest)).size === count);
  check('files made again by a retry', first === count && saved.length === count);
  check('level memory', isLevel(memory));
}

try {
  for (const engine of pick(['chromium', 'firefox', 'webkit'])) {
    for (const [name, run] of Object.entries({ open: openRoll, convert: convertRoll })) {
      if (!pick(['open', 'convert']).includes(name)) continue;
      const browser = await launch(engine, home);
      const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 }, acceptDownloads: true })).newPage();
      page.on('pageerror', (error) => { check(`page error: ${error.message}`, false); });
      try { await run(page, engine); } catch (error) {
        check(error.message.split('\n')[0], false);
        await page.screenshot({ path: `${root}Resources/Bench/cache/roll-${engine}-${name}.png` }).catch(() => undefined);
      } finally { await browser.close(); }
    }
  }
} finally {
  server.close();
  try { rmSync(home, { recursive: true, force: true }); } catch { /* left to the system */ }
}
if (failed) process.exitCode = 1;
