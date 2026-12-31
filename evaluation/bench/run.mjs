// npm run bench -- [name] [ScanId ...]
// Decodes missing scans, measures them in parallel and writes a report to
// Resources/Bench/results/<name>/.
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { build } from 'vite';

const PARALLEL = 6; // about 1 GB per scan
const root = fileURLToPath(new URL('../..', import.meta.url));
const bench = `${root}Resources/Bench`;
const [name = 'latest', ...only] = process.argv.slice(2);
if (!/^[\w.-]+$/.test(name)) throw new Error('Run names may only use letters, digits, dots, dashes and underscores.');
const out = `${bench}/results/${name}`;
const cache = `${bench}/cache`;
const { scans } = JSON.parse(readFileSync(new URL('manifest.json', import.meta.url), 'utf8'));
const chosen = scans.filter((scan) => (only.length === 0 || only.includes(scan.id)) && existsSync(`${bench}/scans/${scan.file}`));
if (chosen.length === 0) throw new Error(`No bench scans found in ${bench}/scans.`);
mkdirSync(cache, { recursive: true });
mkdirSync(out, { recursive: true });

const missing = chosen.filter((scan) => !existsSync(`${cache}/${scan.id}.rawipc`));
for (const scan of missing) {
  execFileSync('cargo', ['run', '--quiet', '--locked', '--release', '--manifest-path', `${root}src-tauri/Cargo.toml`, '--example', 'raw_performance', '--',
    `${bench}/scans/${scan.file}`, `${cache}/${scan.id}.rawipc`], { stdio: ['ignore', 'ignore', 'inherit'] });
}
await build({ root, configFile: false, logLevel: 'error', build: { ssr: 'evaluation/bench/scan.ts', outDir: `${cache}/runner`, emptyOutDir: false, minify: false } });

const run = promisify(execFile);
const queue = [...chosen];
const failures = [];
await Promise.all(Array.from({ length: PARALLEL }, async () => {
  for (let scan = queue.shift(); scan; scan = queue.shift()) {
    try {
      await run(process.execPath, [`${cache}/runner/scan.js`, JSON.stringify(scan), cache, out, `${root}src/utils/wasm/darkslide_core.wasm`], { maxBuffer: 1 << 26 });
    } catch (error) { failures.push(`${scan.id}: ${error.stderr || error.message}`); }
  }
}));
if (failures.length) { console.error(failures.join('\n')); process.exitCode = 1; }

const results = chosen.map((scan) => `${out}/${scan.id}.json`).filter(existsSync).map((path) => JSON.parse(readFileSync(path, 'utf8')));
const percent = (a, b) => (b ? `${Math.round((100 * a) / b)}% (${a}/${b})` : 'n/a');
// Applying a built-in preset must not undo the automatic conversion. Compares
// each preset with the generic one on the same scans; returns what is wrong.
// Effect films are meant to shift colour.
const EFFECT_FILMS = new Set(['harman-red-125', 'lomo-redscale-xr']);
const checkPresets = (key) => ['color', 'bw'].flatMap((film) => {
  const set = results.filter((r) => r.film === film);
  if (set.length === 0) return [];
  const change = (id, value) => set.map((r) => r[key][id][value] - r[key][`generic-${film}`][value]);
  const median = (list) => list.sort((a, b) => a - b)[list.length >> 1];
  return Object.keys(set[0][key]).flatMap((id) => {
    const problems = [];
    const darker = Math.min(...change(id, 'p50'));
    const crushed = Math.max(...change(id, 'crushed'));
    const blown = Math.max(...change(id, 'blown'));
    const [red, blue] = [median(change(id, 'red')), median(change(id, 'blue'))];
    if (darker < -10) problems.push(`middle tone ${darker}`);
    if (crushed > 4.5) problems.push(`lost shadows +${crushed.toFixed(1)}%`);
    if (blown > 1) problems.push(`lost highlights +${blown.toFixed(1)}%`);
    if (!EFFECT_FILMS.has(id) && Math.max(Math.abs(red), Math.abs(blue)) > 20) problems.push(`colour shift red ${red} blue ${blue}`);
    return problems.length ? [`${id}: ${problems.join(', ')}`] : [];
  });
});
const summarise = (set) => {
  const over = (variant, test) => { const all = set.map((r) => r.variants[variant]); return percent(all.filter(test).length, all.length); };
  const recall = (level, kind, column = 0) => { const all = set.map((r) => r.dust.recall[level][kind]); return percent(all.reduce((s, v) => s + v[column], 0), all.reduce((s, v) => s + v[column - (column % 3) + 2], 0)); };
  const total = (key) => set.reduce((s, r) => s + r.dust[key], 0);
  const visible = set.filter((r) => r.variants['trim-3%'].baseVisible);
  const stable = visible.filter(({ variants }) => {
    const before = variants['as-is'].error;
    const after = variants['trim-3%'].error;
    return before && after && before.every((v, i) => Math.round(Math.abs(v - after[i]) * 1000) <= 30);
  });
  return {
    scans: set.length,
    'base shift within 0.03 D, 3% trimmed with clear film visible': percent(stable.length, visible.length),
    'base within 0.05 D, as scanned': over('as-is', (v) => v.worst <= 0.05),
    'base within 0.05 D, 3% trimmed': over('trim-3%', (v) => v.worst <= 0.05),
    'confident (>= 0.6) but off by > 0.15 D, as scanned': over('as-is', (v) => v.confidence >= 0.6 && v.worst > 0.15),
    'confident (>= 0.6) but off by > 0.15 D, picture only': over('picture-only', (v) => v.confidence >= 0.6 && v.worst > 0.15),
    'SMOOTH GROUND at 50, found: specks / hairs / scratches': ['speck', 'hair', 'scratch'].map((kind) => recall(50, kind, 6)).join(' / '),
    'SMOOTH GROUND at 50, repaired without asking: specks / hairs': ['speck', 'hair'].map((kind) => recall(50, kind, 7)).join(' / '),
    'NOTICEABLE at 50, found: specks / hairs / scratches': ['speck', 'hair', 'scratch'].map((kind) => recall(50, kind, 3)).join(' / '),
    'NOTICEABLE specks repaired without asking at 50': recall(50, 'speck', 4),
    'SMOOTH GROUND specks repaired at low / normal / high': [20, 50, 80].map((level) => recall(level, 'speck', 7)).join(' / '),
    'repaired + to check on the untouched scans at low / normal / high': [20, 50, 80].map((level) => [0, 1].map((i) => set.reduce((sum, r) => sum + r.dust.levels[level][i], 0)).join(' + ')).join(' / '),
    'speck recall at 50 / 80': `${recall(50, 'speck')} / ${recall(80, 'speck')}`,
    'specks repaired without asking at 50 / 80': `${recall(50, 'speck', 1)} / ${recall(80, 'speck', 1)}`,
    'hair recall at 50 / 80': `${recall(50, 'hair')} / ${recall(80, 'hair')}`,
    'scratch recall at 50 / 80': `${recall(50, 'scratch')} / ${recall(80, 'scratch')}`,
    'automatic repairs / marks to check on the untouched scans': `${total('repairsOnScan')} / ${total('reviewOnScan')}`,
  };
};
const presetProblems = checkPresets('presets');
const rasterProblems = checkPresets('presetsAsRaster');
const summary = { presets: { 'undo the conversion on RAW': presetProblems, 'undo it on TIFF and JPEG': rasterProblems }, tune: summarise(results.filter((r) => r.split === 'tune')), 'held-out': summarise(results.filter((r) => r.split === 'held-out')), all: summarise(results) };
writeFileSync(`${out}/summary.json`, `${JSON.stringify(summary, null, 1)}\n`);
writeFileSync(`${out}/report.html`, `<!doctype html><meta charset="utf-8"><title>DarkSlide bench: ${name}</title>
<style>body{font:14px system-ui;background:#222;color:#ddd;margin:24px}table{border-collapse:collapse}td,th{padding:4px 10px;text-align:left;border-bottom:1px solid #444}img{max-width:30vw;max-height:420px}figure{display:inline-block;margin:4px}</style>
<h1>DarkSlide bench: ${name}</h1><table><tr><th></th><th>tune</th><th>held-out</th><th>all</th></tr>${Object.keys(summary.all).map((key) => `<tr><td>${key}</td>${['tune', 'held-out', 'all'].map((set) => `<td>${summary[set][key]}</td>`).join('')}</tr>`).join('')}</table>
${results.map((r) => `<h2>${r.id} (${r.film}, ${r.format}, ${r.split})</h2>${[['auto', 'Automatic'], ['reference-base', 'Reference film base'], ['cropped', 'Automatic, picture only']].map(([key, label]) => `<figure><img loading="lazy" src="${r.id}-${key}.png"><figcaption>${label}</figcaption></figure>`).join('')}`).join('')}`);
console.log(JSON.stringify(summary, null, 1));
console.log(`Report: ${out}/report.html`);
if (presetProblems.length) process.exitCode = 1;
