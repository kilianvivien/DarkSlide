import { beforeEach, describe, expect, it, vi } from 'vitest';
import { rawIpcPayload } from '../test/rawIpcPayload';
import { decodeDesktopRawForWorker } from './desktopRaw';
import { createWorkerDecodeRequestFromRaw, estimateFilmBase16 } from './rawImport';

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke }));

const options = { documentId: 'a', fileName: 'scan.nef', path: '/scan.nef', size: 1 };
const answers = (measure: () => unknown) => invoke.mockImplementation(async (command: string) => (
  command === 'decode_raw_binary' ? rawIpcPayload({ width: 2, height: 1, data: [1, 2, 3, 4, 5, 6] }) : measure()));

describe('decodeDesktopRawForWorker', () => {
  beforeEach(() => { invoke.mockReset(); });

  it('passes on the film base the desktop engine measured, also when there is none', async () => {
    const measure = { kind: 'clearFilm', tone: [0.2, 0.4, 0.6], edge: 1, touchesBorder: true, passedOver: 0 };
    answers(() => measure);
    expect((await decodeDesktopRawForWorker(options)).decodeRequest.rawFilmBase).toEqual(measure);
    expect(invoke.mock.calls.map(([command]) => command)).toEqual(['decode_raw_binary', 'measure_film_base']);
    answers(() => null);
    expect((await decodeDesktopRawForWorker(options)).decodeRequest.rawFilmBase).toBeNull();
  });

  it('leaves the film base to the worker when the engine cannot measure it', async () => {
    answers(() => { throw new Error('Another scan has been opened since.'); });
    expect((await decodeDesktopRawForWorker(options)).decodeRequest.rawFilmBase).toBeUndefined();
  });
});

describe('createWorkerDecodeRequestFromRaw', () => {
  const [width, height] = [120, 80];
  // A clear strip above a denser picture.
  const data = Uint16Array.from({ length: width * height * 3 }, (_, i) => (i < width * 12 * 3 ? 40000 : 20000) - (i % 3) * 3000);
  const raw = { width, height, data, color_space: 'sRGB', bitDepth: 16 as const };

  it('uses a given film base, and measures one only when it is missing', () => {
    const request = (...filmBase: [null?]) => createWorkerDecodeRequestFromRaw('a', 'scan.nef', 1, raw, false, ...filmBase).precomputedFilmBase;
    const own = estimateFilmBase16(data, width, height);
    expect(own).not.toBeNull();
    expect(request()).toEqual(own);
    expect(request(null)).toBeNull();
  });
});
