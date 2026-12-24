/// <reference lib="webworker" />
import { convertBand } from './conversionBands';
import type { BandRequest, BandReply } from './conversionPool';
import { loadImageKernels } from './imageKernels';

// Converts bands of an export for the image worker. See conversionPool.ts.
const reply = (message: BandReply, transfer: Transferable[] = []) => self.postMessage(message, transfer);

self.onmessage = (event: MessageEvent<BandRequest>) => {
  try {
    const data = convertBand(event.data);
    reply({ type: 'done', data }, [data.buffer as ArrayBuffer]);
  } catch (error) {
    reply({ type: 'failed', message: error instanceof Error ? error.message : String(error) });
  }
};

void loadImageKernels().then(() => reply({ type: 'ready' }));
