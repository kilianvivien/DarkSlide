// npm run bench:golden [-- options] [ScanId ...]
// Compares what DarkSlide measures and converts with results recorded from
// v1.4.0, and names the first step that differs.
//   --public    only the committed set, made from synthetic pictures (CI)
//   --portable  allows pixels to differ by one 8-bit value (other computers)
//   --decode    decodes every RAW again instead of using the cache
//   --refresh   records the results again, from a temporary checkout of v1.4.0
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { gunzipSync, gzipSync } from 'node:zlib';
import { build } from 'vite';

// 1.4.0 wrote a shorter header, without the lens. The hash is of that layout.
function hashAsRecorded(scan) {
  const version = scan.readUInt16LE(8);
  const header = Buffer.from(scan.subarray(0, 68));
  header.writeUInt16LE(2, 8);
  return createHash('sha256').update(header).update(scan.subarray(version < 3 ? 68 : version < 4 ? 140 : 204)).digest('hex');
}

const REFERENCE = 'v1.4.0';
const PARALLEL = 6; // about 1.5 GB per scan
const root = fileURLToPath(new URL('../..', import.meta.url));
const bench = `${root}Resources/Bench`;
const golden = `${bench}/references/golden-1.4.0`;
const publicSet = fileURLToPath(new URL('golden/public-1.4.0.json.gz', import.meta.url));
const flags = new Set(process.argv.slice(2).filter((arg) => arg.startsWith('--')));
const unknown = [...flags].find((flag) => !['--public', '--portable', '--decode', '--refresh'].includes(flag));
if (unknown) throw new Error(`Unknown option ${unknown}`);
const only = process.argv.slice(2).filter((arg) => !arg.startsWith('--'));
const refresh = flags.has('--refresh');
const decode = refresh || flags.has('--decode');
const run = promisify(execFile);

const temporary = mkdtempSync(join(tmpdir(), 'darkslide-golden-'));
// Inside the repository, so the old sources find the installed packages.
const checkout = `${bench}/cache/golden-${REFERENCE}`;
const source = refresh ? `${checkout}/` : root;

const isNumber = (value) => typeof value === 'number';
const isPixels = (value) => typeof value?.data === 'string' && Boolean(value.hash);
/** 1.4.0 converted these without the tables that every other 16-bit export is read from. */
const WITHOUT_TABLES = ['LUT', 'Phoenix II LUT', 'parsed ICC profile'];
function comparePixels(expected, actual, path) {
  if (expected.hash === actual.hash) return null;
  const [a, b] = [expected, actual].map(({ data, bits }) => {
    const bytes = Uint8Array.from(Buffer.from(data, 'base64'));
    return bits === 16 ? new Uint16Array(bytes.buffer) : bytes;
  });
  if (a.length !== b.length) return `${a.length} samples against ${b.length}`;
  let [different, most] = [0, 0];
  a.forEach((value, i) => { if (value !== b[i]) { different += 1; most = Math.max(most, Math.abs(value - b[i])); } });
  const allowed = flags.has('--portable') ? (expected.bits === 16 ? 257 : 1)
    : expected.bits === 16 && path.some((step) => WITHOUT_TABLES.includes(step)) ? 1 : 0;
  return most <= allowed ? null : `${different} of ${a.length} samples differ, by up to ${most} of ${expected.bits === 16 ? 65535 : 255}`;
}
/** Every difference, in the order the app takes the steps. */
function differences(expected, actual, path = []) {
  if (isPixels(expected) && isPixels(actual)) {
    const problem = comparePixels(expected, actual, path);
    return problem ? [[path, problem]] : [];
  }
  if (isNumber(expected) && isNumber(actual)) {
    return Math.abs(expected - actual) <= 1e-9 * Math.max(1, Math.abs(expected)) ? [] : [[path, `${expected} is now ${actual}`]];
  }
  if (expected && actual && typeof expected === 'object' && typeof actual === 'object') {
    return [...new Set([...Object.keys(expected), ...Object.keys(actual)])].flatMap((key) => {
      // The hash of a curve is exact; its samples say what changed.
      if (key === 'hash' && flags.has('--portable')) return [];
      return differences(expected[key], actual[key], [...path, key]);
    });
  }
  return expected === actual ? [] : [[path, `${JSON.stringify(expected)?.slice(0, 80)} is now ${JSON.stringify(actual)?.slice(0, 80)}`]];
}

/** 1.4.0 kept marks to review between the others; now they come after them. */
const repairsFirst = (value) => {
  if (Array.isArray(value)) return value.some((item) => item?.review) ? [...value.filter((item) => !item.review), ...value.filter((item) => item.review)] : value;
  return value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, repairsFirst(inner)])) : value;
};

let failed = 0;
let checked = 0;
function settle(name, file, reference) {
  const actual = readFileSync(file);
  if (refresh) {
    writeFileSync(reference, reference.endsWith('.gz') ? gzipSync(actual, { level: 9 }) : actual);
    return;
  }
  checked += 1;
  if (!existsSync(reference)) { failed += 1; console.error(`${name}: no recorded result.`); return; }
  const stored = readFileSync(reference);
  const found = differences(repairsFirst(JSON.parse(reference.endsWith('.gz') ? gunzipSync(stored) : stored)), JSON.parse(actual));
  if (found.length === 0) return;
  failed += 1;
  const [path, problem] = found[0];
  console.error(`${name}: ${found.length} values differ. The first is ${path.join(' > ')}: ${problem}`);
}

async function inParallel(items, work) {
  const queue = [...items];
  await Promise.all(Array.from({ length: PARALLEL }, async () => {
    for (let item = queue.shift(); item; item = queue.shift()) {
      try { await work(item); } catch (error) { failed += 1; console.error(`${item.id}: ${error.stderr || error.message}`); }
    }
  }));
}

try {
  if (refresh) {
    execFileSync('git', ['worktree', 'add', '--detach', checkout, REFERENCE], { cwd: root, stdio: ['ignore', 'ignore', 'inherit'] });
  }
  await build({
    root, configFile: false, logLevel: 'error', ssr: { noExternal: true },
    build: { ssr: 'evaluation/bench/golden.ts', outDir: temporary, minify: false, target: 'es2022' },
    plugins: refresh ? [{
      name: 'reference-sources', enforce: 'pre',
      resolveId(id, importer) {
        if (id === './goldenEngine') return `${root}evaluation/bench/goldenEngine140.mjs`;
        return id.startsWith('../../src/') ? this.resolve(`${checkout}/${id.slice(6)}`, importer, { skipSelf: true }) : null;
      },
    }] : [],
  });
  const measure = (...args) => run(process.execPath, [`${temporary}/golden.js`, args[0], `${source}src/utils/wasm/${refresh ? 'image_kernels' : 'darkslide_core'}.wasm`, ...args.slice(1)]);

  const sets = `${temporary}/public.json`;
  const publicRun = measure('public', sets, fileURLToPath(new URL('gpu-samples.rgba', import.meta.url))).then(() => {
    mkdirSync(join(publicSet, '..'), { recursive: true });
    settle('public set', sets, publicSet);
  });
  const isPrivate = !flags.has('--public') && existsSync(`${bench}/scans`);
  if (isPrivate) {
    const { scans } = JSON.parse(readFileSync(new URL('manifest.json', import.meta.url), 'utf8'));
    const rollFiles = existsSync(`${bench}/scans/roll`) ? readdirSync(`${bench}/scans/roll`).filter((file) => /\.nef$/i.test(file)).sort() : [];
    const wanted = ({ id }) => only.length === 0 || only.includes(id);
    const items = [
      ...scans.map((scan) => ({ id: scan.id, film: scan.film, file: `${bench}/scans/${scan.file}`, cache: `${bench}/cache/${scan.id}.rawipc` })),
      ...rollFiles.map((file) => ({ id: file.replace(/\.[^.]*$/, ''), roll: true, film: 'color', file: `${bench}/scans/roll/${file}`, cache: `${bench}/cache/roll/${file.replace(/\.[^.]*$/, '')}.rawipc` })),
    ].filter((item) => existsSync(item.file) && wanted(item));
    mkdirSync(golden, { recursive: true });
    mkdirSync(`${bench}/cache/roll`, { recursive: true });

    const target = refresh ? `${bench}/cache/golden-target` : `${root}target`;
    if (decode || items.some((item) => !existsSync(item.cache))) {
      execFileSync('cargo', ['build', '--quiet', '--locked', '--release', '--manifest-path', `${source}src-tauri/Cargo.toml`, '--example', 'raw_performance'],
        { stdio: 'inherit', env: { ...process.env, CARGO_TARGET_DIR: target } });
    }
    const develop = (item, output, ...options) => run(`${target}/release/examples/raw_performance`, [item.file, output, ...options]);
    await inParallel(items, async (item) => {
      let scan = item.cache;
      if (decode) await develop(item, scan = `${temporary}/${item.id}.rawipc`);
      else if (!existsSync(scan)) await develop(item, scan);
      const output = `${temporary}/${item.id}.json`;
      if (item.roll) await measure('frame', output, scan, item.film, `${temporary}/${item.id}.frame`);
      else await measure('scan', output, scan, item.film, `${root}Resources/PhoenixII.cube`);
      if (decode && !item.roll) {
        // Edits from 1.3 are still decoded the old way.
        await develop(item, scan, 'classic');
        const steps = JSON.parse(readFileSync(output, 'utf8'));
        writeFileSync(output, JSON.stringify({ ...steps, 'decoded as in 1.3': hashAsRecorded(readFileSync(scan)) }));
      } else if (!refresh && !item.roll && existsSync(`${golden}/${item.id}.json`)) {
        const known = JSON.parse(readFileSync(`${golden}/${item.id}.json`, 'utf8'))['decoded as in 1.3'];
        writeFileSync(output, JSON.stringify({ ...JSON.parse(readFileSync(output, 'utf8')), 'decoded as in 1.3': known }));
      }
      if (decode) rmSync(scan);
      settle(item.id, output, `${golden}/${item.id}.json`);
    });
    const frames = items.filter((item) => item.roll).map((item) => `${temporary}/${item.id}.frame`).filter(existsSync);
    if (rollFiles.length > 0 && frames.length === rollFiles.length) {
      await measure('roll', `${temporary}/roll.json`, ...frames);
      settle('roll', `${temporary}/roll.json`, `${golden}/roll.json`);
    }
  } else if (!flags.has('--public')) console.log('No local scans found: only the public set was compared.');
  await publicRun;
  if (refresh) console.log(`Recorded from ${REFERENCE}: ${golden} and ${publicSet} (${Math.round(statSync(publicSet).size / 1024)} KB).`);
  else console.log(failed ? `${failed} of ${checked} sets differ or failed.` : `${checked} sets: the same as ${REFERENCE}.`);
  if (failed) process.exitCode = 1;
} finally {
  rmSync(temporary, { recursive: true, force: true });
  if (refresh && existsSync(checkout)) execFileSync('git', ['worktree', 'remove', '--force', checkout], { cwd: root, stdio: 'inherit' });
}
