// The isolated page has no server and no access to the user's browser profile.
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { chromium } from 'playwright-core';
import { build } from 'vite';

const fixture = new URL('./gpu-samples.rgba', import.meta.url);
if (process.argv.includes('--refresh')) {
  // Scatter samples across each negative. Preserve code values without
  // distributing identifiable photographs in the CI fixture.
  const cache = new URL('../../Resources/Bench/cache/', import.meta.url);
  const files = readdirSync(cache).filter(name => name.endsWith('.rawipc')).sort();
  if (files.length !== 24) throw new Error('Run the 24-scan bench first.');
  const samples = [];
  for (const name of files) {
    const raw = readFileSync(new URL(name, cache));
    const header = ({ 2: 68, 3: 140, 4: 204 })[raw.readUInt16LE(8)];
    const pixels = (raw.length - header) / 6;
    for (let i = 0; i < 256; i++) {
      const offset = header + Math.floor(((i * 0.61803398875 + 0.5) % 1) * pixels) * 6;
      for (let c = 0; c < 3; c++) samples.push(Math.round(raw.readUInt16LE(offset + c * 2) / 257));
      samples.push(255);
    }
  }
  writeFileSync(fixture, Buffer.from(samples));
}
const result = await build({ configFile: false, logLevel: 'error', build: {
  write: false, lib: { entry: 'evaluation/bench/gpu.ts', name: 'bench', formats: ['iife'] },
} });
const browser = await chromium.launch({ channel: 'chrome', args: [
  '--enable-unsafe-webgpu', '--enable-unsafe-swiftshader', '--use-angle=swiftshader', '--use-webgpu-adapter=swiftshader',
] });
try {
  const page = await browser.newPage();
  await page.route('**/*', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html>' }));
  await page.goto('https://bench.invalid/');
  await page.addScriptTag({ content: result[0].output.find(item => item.type === 'chunk').code });
  const report = await page.evaluate(([samples, wasm]) => globalThis.bench.compare(samples, wasm), [
    readFileSync(fixture).toString('base64'), readFileSync('src/utils/wasm/darkslide_core.wasm').toString('base64'),
  ]);
  process.stdout.write(JSON.stringify(report) + '\n');
} finally { await browser.close(); }
