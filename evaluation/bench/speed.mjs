// npm run bench:speed -- [report.json] [stage filter]
// Times the heavy pipeline stages on a synthetic 24 MP negative, so it runs
// anywhere, and prints a hash of each result: equal hashes mean equal pixels.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';

const root = fileURLToPath(new URL('../..', import.meta.url));
const outDir = mkdtempSync(join(tmpdir(), 'darkslide-speed-'));
try {
  await build({ root, configFile: false, logLevel: 'error', build: { ssr: 'evaluation/bench/speed.ts', outDir, minify: false, target: 'es2022' }, ssr: { noExternal: true } });
  execFileSync(process.execPath, ['--max-old-space-size=8192', join(outDir, 'speed.js'), `${root}src/utils/wasm/darkslide_core.wasm`, ...process.argv.slice(2)], { stdio: 'inherit' });
} finally { rmSync(outDir, { recursive: true, force: true }); }
