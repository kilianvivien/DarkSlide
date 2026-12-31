import '@testing-library/jest-dom/vitest';
import { readFileSync } from 'node:fs';
import { cleanup } from '@testing-library/react';
import { afterEach, beforeEach, vi } from 'vitest';
import { setImageModule } from './src/utils/imageKernels';

// There is no server to load it from.
setImageModule(new WebAssembly.Module(readFileSync(`${import.meta.dirname}/src/utils/wasm/darkslide_core.wasm`)));

class MockResizeObserver {
  observe() {}

  unobserve() {}

  disconnect() {}
}

class MockImageData {
  data: Uint8ClampedArray;

  width: number;

  height: number;

  constructor(data: Uint8ClampedArray, width: number, height: number) {
    this.data = data;
    this.width = width;
    this.height = height;
  }
}

if (!globalThis.ResizeObserver) {
  globalThis.ResizeObserver = MockResizeObserver as typeof ResizeObserver;
}

if (!globalThis.ImageData) {
  globalThis.ImageData = MockImageData as typeof ImageData;
}

beforeEach(() => {
  // Node-environment suites (the evaluation CLI tests) have no DOM storage.
  if (typeof localStorage === 'undefined') {
    return;
  }

  localStorage.clear();

  if (!navigator.clipboard) {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: vi.fn().mockResolvedValue(undefined),
      },
    });
  }

  if (!URL.createObjectURL) {
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      value: vi.fn(() => 'blob:mock'),
    });
  }

  if (!URL.revokeObjectURL) {
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      value: vi.fn(),
    });
  }
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});
