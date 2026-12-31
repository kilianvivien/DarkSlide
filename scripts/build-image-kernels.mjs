// Builds the two browser modules: the image kernels, and the RAW reader with
// the JavaScript that wasm-bindgen writes for it.
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const built = `${root}/target/wasm32-unknown-unknown/wasm`;
const output = `${root}/src/utils/wasm`;

const wanted = /name = "wasm-bindgen"\nversion = "([^"]+)"/.exec(readFileSync(`${root}/Cargo.lock`, 'utf8'))?.[1];
let found = null;
try { found = execFileSync('wasm-bindgen', ['--version'], { encoding: 'utf8' }).trim().split(' ')[1]; } catch { /* not installed */ }
if (found !== wanted) {
  throw new Error(`wasm-bindgen ${wanted} is needed, ${found ? `not ${found}` : 'but it is not installed'}. Run: cargo install wasm-bindgen-cli --version ${wanted} --locked`);
}

const compile = (crate, flags = {}) => execFileSync('cargo', ['build', '--locked', '--profile', 'wasm', '--target', 'wasm32-unknown-unknown', '-p', crate], { cwd: root, stdio: 'inherit', env: { ...process.env, ...flags } });
compile('darkslide-wasm');
// Every browser with the canvas this app draws on also has these instructions.
// The file is published, so it must not name folders of this computer.
const cargoHome = process.env.CARGO_HOME ?? `${homedir()}/.cargo`;
const flags = ['-Ctarget-feature=+simd128', `--remap-path-prefix=${cargoHome}=/cargo`, `--remap-path-prefix=${resolve(root)}=/darkslide`];
compile('darkslide-raw-wasm', { CARGO_ENCODED_RUSTFLAGS: flags.join('\x1f') });
mkdirSync(output, { recursive: true });
copyFileSync(`${built}/darkslide_wasm.wasm`, `${output}/darkslide_core.wasm`);
execFileSync('wasm-bindgen', ['--target', 'web', '--out-dir', output, '--out-name', 'darkslide_raw', `${built}/darkslide_raw_wasm.wasm`], { stdio: 'inherit' });
if (readFileSync(`${output}/darkslide_raw_bg.wasm`).includes(homedir())) throw new Error('The RAW reader names a folder of this computer.');
