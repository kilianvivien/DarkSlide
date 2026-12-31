// The original negatives stay local. CI checks the recorded run against the
// exact sources being released, including the native and WebAssembly engines.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

const read = (file) => JSON.parse(readFileSync(file, 'utf8'));
const receipt = 'evaluation/bench/release-check.json';
const { version } = read('package.json');
const { scans } = read('evaluation/bench/manifest.json');

function sourceDigest() {
  const paths = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--',
    'src', 'src-tauri/src', 'src-tauri/examples', 'src-tauri/Cargo.*', 'image-kernels', 'crates', 'Cargo.*', 'evaluation/bench',
    'package*.json', 'scripts/build-image-kernels.mjs', 'vite.config.ts'], { encoding: 'utf8' });
  const hash = createHash('sha256');
  for (const path of paths.split('\0').filter((path) => path && path !== receipt).sort()) {
    hash.update(path).update('\0').update(createHash('sha256').update(readFileSync(path)).digest());
  }
  return hash.digest('hex');
}

const verify = process.argv[2] === '--verify';
const run = (...args) => execFileSync(process.execPath, args, { stdio: 'inherit' });
if (!verify) run('scripts/build-image-kernels.mjs');
const source = sourceDigest();
if (verify) {
  const record = read(receipt);
  if (record.version !== version || record.source !== source || record.scans !== scans.length) {
    throw new Error('Run npm run bench:release with the full scan set and commit the updated release-check.json.');
  }
} else {
  for (const scan of scans) {
    const bytes = readFileSync('Resources/Bench/scans/' + scan.file);
    if (createHash('sha256').update(bytes).digest('hex') !== scan.sha256) throw new Error('Wrong scan: ' + scan.id);
  }
  const name = 'release-' + version;
  run('evaluation/bench/run.mjs', name);
  const summary = read('Resources/Bench/results/' + name + '/summary.json');
  if (summary.all.scans !== scans.length || scans.length === 0) throw new Error('Incomplete scan set.');
  for (const check of ['analysis', 'export']) run('evaluation/bench/' + check + '.mjs', ...scans.map(({ id }) => id));
  if (source !== sourceDigest()) throw new Error('Sources changed during the bench. Run again.');
  writeFileSync(receipt, JSON.stringify({ version, source, ...summary.all }, null, 2) + '\n');
}
