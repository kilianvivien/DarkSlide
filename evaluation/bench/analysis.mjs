// npm run bench:analysis [ScanId ...]
// Finds the film base and the dust and makes the previews, samples and traces of the bench scans with the app's own
// TypeScript and with the desktop engine, and compares every number exactly.
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { build } from 'vite';

const PARALLEL = 4; // about 2 GB per scan
const root = fileURLToPath(new URL('../..', import.meta.url));
const cache = `${root}Resources/Bench/cache`;
if (!existsSync(cache)) throw new Error('Run npm run bench first: it decodes the scans.');
const known = readdirSync(cache).filter((file) => file.endsWith('.rawipc')).map((file) => file.slice(0, -7));
const queue = process.argv.length > 2 ? process.argv.slice(2) : known;
const total = queue.length;
const outDir = mkdtempSync(join(tmpdir(), 'darkslide-analysis-'));
try {
  execFileSync('cargo', ['build', '--quiet', '--locked', '--release', '--manifest-path', `${root}src-tauri/Cargo.toml`, '--example', 'analysis_job'], { stdio: 'inherit' });
  await build({ root, configFile: false, logLevel: 'error', build: { ssr: 'evaluation/bench/analysis.ts', outDir, minify: false, target: 'es2022' }, ssr: { noExternal: true } });
  const run = promisify(execFile);
  let failed = 0;
  await Promise.all(Array.from({ length: PARALLEL }, async () => {
    for (let id = queue.shift(); id; id = queue.shift()) {
      try {
        const { stdout } = await run(process.execPath, [join(outDir, 'analysis.js'), `${cache}/${id}.rawipc`, join(outDir, id), `${root}src-tauri/target/release/examples/analysis_job`, `${root}src/utils/wasm/image_kernels.wasm`], { maxBuffer: 1 << 26 });
        process.stdout.write(stdout);
      } catch (error) { failed += 1; console.error(`${id}: ${error.stdout ?? ''}${error.stderr || error.message}`); }
    }
  }));
  console.log(failed ? `${failed} of ${total} scans differ or failed.` : `${total} scans: every number is the same.`);
  if (failed) process.exitCode = 1;
} finally { rmSync(outDir, { recursive: true, force: true }); }
