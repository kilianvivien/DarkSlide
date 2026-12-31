import { describe, expect, it } from 'vitest';
import type { DensityBalance, FilmBaseEstimate } from '../types';
import { calibrateRoll, type RollFrame } from './rollCalibration';
import { fitStartupTone } from './rawImport';

type Triple = [number, number, number];
const encode = (linear: number) => (linear <= 0.0031308 ? linear * 12.92 : 1.055 * linear ** (1 / 2.4) - 0.055);
const decode = (value: number) => (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
const sampleAt = ([r, g, b]: Triple) => ({ r: encode(10 ** -r) * 255, g: encode(10 ** -g) * 255, b: encode(10 ** -b) * 255 });
const densityOf = ({ r, g, b }: { r: number; g: number; b: number }) => [r, g, b].map((value) => -Math.log10(decode(value / 255)));

const FILM: Triple = [0.856, 0.807, 0.931];
const measured = (scaleR: number, scaleB: number, offsetR = 0, offsetB = 0): DensityBalance => ({ scaleR, scaleG: 1, scaleB, offsetR, offsetB, source: 'camera-measured' });

function frame(id: string, base: Triple = FILM, changes: Partial<RollFrame> & { source?: FilmBaseEstimate['source']; balance?: DensityBalance | null; flare?: Triple } = {}): RollFrame {
  const { source = 'outer-border', balance = measured(1.4, 0.74), flare = [0, 0, 0], ...rest } = changes;
  const toneRange = { low: 0.2, high: 1.3 };
  return {
    id,
    kind: 'nef',
    inputProfileId: 'srgb',
    locked: false,
    toneRange,
    startupTone: fitStartupTone(toneRange!),
    analysis: {
      filmBase: { sample: sampleAt(base), source, confidence: source === 'in-frame' ? 0.5 : 0.95, rejectedCandidates: 0, clamped: false },
      densityBalance: balance,
      flare,
    },
    ...rest,
  };
}
const shifted = (by: Triple | number, base = FILM) => base.map((value, channel) => value + (typeof by === 'number' ? by : by[channel])) as Triple;
const roll = () => [frame('a'), frame('b', shifted(0.01)), frame('c', shifted(-0.01)), frame('d')];

function expectBase(result: ReturnType<typeof calibrateRoll>, id: string, base: Triple) {
  densityOf(result.results.get(id)!.analysis.filmBase.sample).forEach((value, channel) => expect(value).toBeCloseTo(base[channel], 3));
}

describe('calibrateRoll', () => {
  it('gives every frame the film base most of them agree on', () => {
    const result = calibrateRoll(roll());
    expect(result.measuredFrom).toEqual(['a', 'b', 'c', 'd']);
    ['a', 'b', 'c', 'd'].forEach((id) => expectBase(result, id, FILM));
  });

  it('lends the film base to a frame without clear film, and fits its tone again', () => {
    const result = calibrateRoll([...roll(), frame('bare', shifted(0.2), { source: 'in-frame' })]);
    expectBase(result, 'bare', FILM);
    const { analysis, toneRange, startupTone } = result.results.get('bare')!;
    expect(analysis.filmBase.source).toBe('roll');
    expect(analysis.filmBase.confidence).toBeGreaterThan(0.6);
    // The picture is 0.2 denser above the true film base than it seemed.
    expect(toneRange!.low).toBeCloseTo(0.4, 3);
    expect(startupTone).toEqual(fitStartupTone(toneRange!));
    expect(result.measuredFrom).not.toContain('bare');
  });

  it('does not lend it to a frame that is lighter than the film', () => {
    const result = calibrateRoll([...roll(), frame('brighter', shifted(-0.2), { source: 'in-frame' })]);
    expect(result.results.has('brighter')).toBe(false);
  });

  it('keeps the level of a frame scanned with another exposure', () => {
    const result = calibrateRoll([...roll(), frame('stop', shifted(-0.3))]);
    expectBase(result, 'stop', shifted(-0.3));
    // It is still the same film, so it shares the balance.
    expect(result.results.get('stop')!.analysis.densityBalance!.scaleR).toBeCloseTo(1.4, 2);
  });

  it('lends nothing when the scan exposure changes from frame to frame', () => {
    const uneven = [0, 0.1, 0.2, 0.3].map((by, index) => frame(`f${index}`, shifted(by)));
    const result = calibrateRoll([...uneven, frame('bare', shifted(0.5), { source: 'in-frame' })]);
    expect(result.results.has('bare')).toBe(false);
    expectBase(result, 'f3', shifted(0.3));
  });

  it('evens out the balance, which one scene alone can skew', () => {
    const scales = [1.4, 1.45, 1.38, 1.42, 1.02, 1.76];
    const result = calibrateRoll(scales.map((scale, index) => frame(`f${index}`, FILM, { balance: measured(scale, 0.74) })));
    const after = scales.map((_, index) => result.results.get(`f${index}`)!.analysis.densityBalance!.scaleR);
    expect(Math.max(...after) - Math.min(...after)).toBeLessThan((1.76 - 1.02) / 2.5);
  });

  it('trusts frames with a full range of tones over flat ones', () => {
    const flat = { toneRange: { low: 0.1, high: 0.5 }, startupTone: fitStartupTone({ low: 0.1, high: 1.3 }) };
    const frames = [
      ...['f1', 'f2', 'f3', 'f4'].map((id) => frame(id, FILM, { ...flat, balance: measured(1.65, 0.57) })),
      ...['r1', 'r2', 'r3'].map((id) => frame(id, FILM, { balance: measured(1.3, 0.82) })),
    ];
    const balance = calibrateRoll(frames).results.get('f1')!.analysis.densityBalance!;
    expect(balance.scaleR).toBeLessThan(1.35);
    expect(balance.scaleB).toBeGreaterThan(0.8);
  });

  it('gives a thin frame the balance of the roll without adding red or blue', () => {
    const thin = { low: 0.05, high: 0.35 };
    const result = calibrateRoll([
      ...roll().map((entry) => ({ ...entry, analysis: { ...entry.analysis, densityBalance: measured(1.4, 0.74, 0.04, 0.04) } })),
      frame('thin', FILM, { toneRange: thin, startupTone: fitStartupTone(thin), balance: measured(1.7, 0.55) }),
    ]);
    const { densityBalance } = result.results.get('thin')!.analysis;
    expect(densityBalance!.scaleR).toBeLessThan(1.52);
    expect(densityBalance!.offsetB).toBeCloseTo(0, 5);
  });

  it('keeps two films in one folder apart', () => {
    const other: Triple = [0.5, 0.9, 1.2];
    const result = calibrateRoll([...roll(), frame('x', other), frame('y', other), frame('z', shifted(0.01, other)), frame('bare', shifted(0.6), { source: 'in-frame' })]);
    expectBase(result, 'a', FILM);
    expectBase(result, 'x', other);
    expect(result.results.has('bare')).toBe(false);
  });

  it('moves the roll towards a chosen frame, which keeps its own colours', () => {
    const frames = [...roll(), frame('e'), frame('cool', FILM, { balance: measured(1, 0.9, 0.1, 0.05) })];
    const automatic = calibrateRoll(frames);
    const chosen = calibrateRoll(frames, 'cool');
    const scaleR = (result: typeof chosen, id: string) => result.results.get(id)!.analysis.densityBalance!.scaleR;
    expect(automatic.reference).toBeNull();
    expect(chosen.reference).toBe('cool');
    expect(scaleR(chosen, 'cool')).toBeCloseTo(1, 5);
    expect(scaleR(chosen, 'a')).toBeCloseTo(1.2, 2);
    expect(scaleR(automatic, 'a')).toBeCloseTo(1.4, 2);
    // A frame that is no longer open changes nothing.
    expect(calibrateRoll(frames, 'closed')).toEqual(automatic);
  });

  it('needs three frames, never compares file types, and leaves single outliers alone', () => {
    expect(calibrateRoll(roll().slice(0, 2)).results.size).toBe(0);
    expect(calibrateRoll([frame('a'), frame('b'), frame('c', FILM, { kind: 'jpg' })]).results.size).toBe(0);
    expect(calibrateRoll([...roll(), frame('odd', [0.3, 0.9, 1.1])]).results.has('odd')).toBe(false);
  });

  it('does not take bare light for film', () => {
    const light = [0, 1, 2, 3].map((index) => frame(`light${index}`, [0.36, 0, 0], { toneRange: { low: 1.0, high: 2.1 } }));
    const result = calibrateRoll([...roll(), ...light]);
    expectBase(result, 'light0', FILM);
    expect(result.measuredFrom).toEqual(['a', 'b', 'c', 'd']);
  });

  it('learns from a locked frame without changing it', () => {
    const [first, ...others] = roll().slice(0, 3);
    const result = calibrateRoll([{ ...first, locked: true }, ...others]);
    expect(result.measuredFrom).toContain('a');
    expect(Array.from(result.results.keys())).toEqual(['b', 'c']);
  });

  it('lends the flare only to frames that cannot see the holder', () => {
    const lit = roll().map((entry) => ({ ...entry, analysis: { ...entry.analysis, flare: [2, 2, 1] as Triple } }));
    const result = calibrateRoll([...lit, frame('bare', shifted(0.1), { source: 'in-frame' }), frame('dark', FILM)]);
    expect(result.results.get('bare')!.analysis.flare).toEqual([2, 2, 1]);
    expect(result.results.get('dark')!.analysis.flare).toEqual([0, 0, 0]);
  });
});
