// Builds the two browser modules: the engine, and the RAW reader with
// the JavaScript that wasm-bindgen writes for it.
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const built = `${root}/target/wasm32-unknown-unknown/wasm`;
const output = `${root}/src/utils/wasm`;

// Git on Windows may give the file Windows line endings.
const wanted = /name = "wasm-bindgen"\r?\nversion = "([^"]+)"/.exec(readFileSync(`${root}/Cargo.lock`, 'utf8'))?.[1];
let found = null;
try { found = execFileSync('wasm-bindgen', ['--version'], { encoding: 'utf8' }).trim().split(' ')[1]; } catch { /* not installed */ }
if (found !== wanted) {
  throw new Error(`wasm-bindgen ${wanted} is needed, ${found ? `not ${found}` : 'but it is not installed'}. Run: cargo install wasm-bindgen-cli --version ${wanted} --locked`);
}

const compile = (crate, flags = {}) => execFileSync('cargo', ['build', '--locked', '--profile', 'wasm', '--target', 'wasm32-unknown-unknown', '-p', crate], { cwd: root, stdio: 'inherit', env: { ...process.env, ...flags } });
// The files are published, so they must not name folders of this computer.
const cargoHome = resolve(process.env.CARGO_HOME ?? `${homedir()}/.cargo`);
const remap = [`--remap-path-prefix=${cargoHome}=/cargo`, `--remap-path-prefix=${resolve(root)}=/darkslide`];
const rustFlags = (...flags) => ({ CARGO_ENCODED_RUSTFLAGS: [...flags, ...remap].join('\x1f') });
// Every worker loads this one, so it is worth a slower build.
compile('darkslide-wasm', { ...rustFlags(), CARGO_PROFILE_WASM_LTO: 'fat', CARGO_PROFILE_WASM_CODEGEN_UNITS: '1', CARGO_PROFILE_WASM_STRIP: 'symbols' });
// Every browser with the canvas this app draws on also has these instructions.
compile('darkslide-raw-wasm', rustFlags('-Ctarget-feature=+simd128'));
mkdirSync(output, { recursive: true });
copyFileSync(`${built}/darkslide_wasm.wasm`, `${output}/darkslide_core.wasm`);
execFileSync('wasm-bindgen', ['--target', 'web', '--out-dir', output, '--out-name', 'darkslide_raw', `${built}/darkslide_raw_wasm.wasm`], { stdio: 'inherit' });
for (const file of ['darkslide_core.wasm', 'darkslide_raw_bg.wasm']) {
  if (readFileSync(`${output}/${file}`).includes(homedir())) throw new Error(`${file} names a folder of this computer.`);
}
