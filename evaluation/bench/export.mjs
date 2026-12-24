// npm run bench:export [ScanId ...]
// Exports the bench scans with the app's own TypeScript and with the desktop
// engine, and compares every sample of the two files.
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
const outDir = mkdtempSync(join(tmpdir(), 'darkslide-export-'));
try {
  execFileSync('cargo', ['build', '--quiet', '--locked', '--release', '--manifest-path', `${root}src-tauri/Cargo.toml`, '--example', 'export_job'], { stdio: 'inherit' });
  await build({ root, configFile: false, logLevel: 'error', build: { ssr: 'evaluation/bench/export.ts', outDir, minify: false, target: 'es2022' }, ssr: { noExternal: true } });
  const run = promisify(execFile);
  let failed = 0;
  await Promise.all(Array.from({ length: PARALLEL }, async () => {
    for (let id = queue.shift(); id; id = queue.shift()) {
      try {
        const { stdout } = await run(process.execPath, [join(outDir, 'export.js'), `${root}src/utils/wasm/image_kernels.wasm`, `${cache}/${id}.rawipc`, join(outDir, id), `${root}src-tauri/target/release/examples/export_job`], { maxBuffer: 1 << 26 });
        process.stdout.write(stdout);
      } catch (error) { failed += 1; console.error(`${id}: ${error.stdout ?? ''}${error.stderr || error.message}`); }
    }
  }));
  console.log(failed ? `${failed} of ${total} scans differ or failed.` : `${total} scans: every file is the same.`);
  if (failed) process.exitCode = 1;
} finally { rmSync(outDir, { recursive: true, force: true }); }
