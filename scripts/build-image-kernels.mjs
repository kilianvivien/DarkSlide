import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
execFileSync('cargo', ['build', '--locked', '--profile', 'wasm', '--target', 'wasm32-unknown-unknown', '-p', 'darkslide-wasm'], { cwd: root, stdio: 'inherit' });
mkdirSync(`${root}/src/utils/wasm`, { recursive: true });
copyFileSync(`${root}/target/wasm32-unknown-unknown/wasm/darkslide_wasm.wasm`, `${root}/src/utils/wasm/darkslide_core.wasm`);
