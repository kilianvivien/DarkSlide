import { createDefaultSettings } from '../../src/constants';
import { WebGPUPipeline } from '../../src/utils/gpu/WebGPUPipeline';
import { ImageKernels, setImageKernels } from '../../src/utils/imageKernels';
import { processImageData } from '../../src/utils/imagePipeline';

export async function compare(samples: string, wasm: string) {
  const { instance } = await WebAssembly.instantiate(Uint8Array.from(atob(wasm), c => c.charCodeAt(0)));
  setImageKernels(new ImageKernels(instance));
  const gpu = await WebGPUPipeline.create();
  if (!gpu) throw new Error('WebGPU unavailable');
  const bytes = Uint8ClampedArray.from(atob(samples), c => c.charCodeAt(0));
  const size = 16;
  const length = size * size * 4;
  if (bytes.length !== 24 * length) throw new Error('Expected 24 bench tiles');
  let maximum = 0;
  try {
    for (const [mode, color] of [['original', true], ['processed', true], ['processed', false]] as const) {
      const settings = createDefaultSettings({ filmBaseSample: { r: 235, g: 168, b: 125 }, contrast: 12, temperature: 4 });
      for (let offset = 0; offset < bytes.length; offset += length) {
        const image = () => new ImageData(bytes.slice(offset, offset + length), size, size);
        const reference = image();
        processImageData(reference, { settings, isColor: color, comparisonMode: mode });
        const actual = await gpu.processTile({
          imageData: image(), width: size, height: size, x: 0, y: 0, documentId: 'bench', jobId: 'gpu',
          haloLeft: 0, haloRight: 0, haloTop: 0, haloBottom: 0,
        }, { settings, isColor: color, comparisonMode: mode });
        if (actual.data.length !== length) throw new Error('Incomplete GPU tile');
        for (let i = 0; i < length; i++) {
          const delta = Math.abs(reference.data[i] - actual.data[i]);
          if (delta > 1) throw new Error(`Tile ${offset / length}, ${mode}, color=${color}, byte ${i}: Rust ${reference.data[i]}, GPU ${actual.data[i]}`);
          maximum = Math.max(maximum, delta);
        }
      }
    }
    return { adapter: gpu.adapterName, tiles: 24, maximum };
  } finally { gpu.destroy(); }
}
