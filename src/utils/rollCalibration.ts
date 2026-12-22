import { FILM_BASE_CONFIDENCE } from '../constants';
import type { ConversionAnalysis, DensityBalance, FilmBaseEstimate, InputProfileSpec, StartupTone, ToneRange } from '../types';
import { decodeProfileChannel, encodeProfileChannel } from './colorProfiles';
import { clamp } from './math';
import { fitStartupTone, isFilmBaseClipped, THIN_CONTRAST } from './rawImport';

// Frames of one roll share film, development and usually the scanning setup.
// What single frames measure well is pooled, so every frame gets the same film
// base colour and channel balance, and a frame without clear film borrows it.
// Exposure and tone stay per frame.

export interface RollFrame {
  id: string;
  /** Frames are only compared with frames read the same way, e.g. "nef". */
  kind: string;
  inputProfileId: InputProfileSpec;
  analysis: ConversionAnalysis;
  startupTone: StartupTone | null;
  toneRange: ToneRange | null;
  /** Helps to measure the roll, but keeps what it has. */
  locked: boolean;
}

export interface RollFrameResult {
  analysis: ConversionAnalysis;
  startupTone: StartupTone | null;
  toneRange: ToneRange | null;
}

export interface RollCalibration {
  /** New measurements, only for frames that get them. */
  results: Map<string, RollFrameResult>;
  /** Frames whose own clear film was used. */
  measuredFrom: string[];
  /** The chosen frame, when the roll could follow it. */
  reference: string | null;
}

type Triple = [number, number, number];

// Three frames are the fewest where one bad measurement is outvoted.
const MIN_FRAMES = 3;
// Clear film of one roll, scanned alike, agrees within this density. The film
// base finder itself is good to 0.05 on most scans.
const SAME_FILM_COLOR = 0.06;
const SAME_LEVEL = 0.05;
// Share of frames at one level from which the scan exposure counts as fixed.
const STEADY_SHARE = 0.8;
// A picture cannot be lighter than clear film. Beyond this, the frame was
// scanned brighter than the roll or belongs to another film.
const LIGHTER_THAN_FILM = 0.05;
// One frame's balance also carries the colours of its scene. The roll counts
// more the more frames it has: with an own weight of 3 and typical frames,
// 3 frames weigh 50%, 27 frames 90%.
const OWN_BALANCE_WEIGHT = 3;
// How far the roll moves towards the frame the user chose as its reference. All
// the way would also copy what only suits that picture: its shadows and
// highlights tint the other frames.
const REFERENCE_WEIGHT = 0.5;

const median = (values: number[]) => {
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};

function toDensity({ analysis, inputProfileId }: RollFrame): Triple {
  const { r, g, b } = analysis.filmBase.sample;
  return [r, g, b].map((value) => (
    -Math.log10(clamp(decodeProfileChannel(inputProfileId, value / 255), 1e-6, 1))
  )) as Triple;
}

function toSample(density: Triple, inputProfileId: InputProfileSpec) {
  const [r, g, b] = density.map((value) => clamp(encodeProfileChannel(inputProfileId, 10 ** -value) * 255, 1, 255));
  return { r, g, b };
}

const colorOf = (density: Triple) => [density[0] - density[1], density[2] - density[1]];
const sameFilm = (left: Triple, right: Triple) => {
  const [a, b] = [colorOf(left), colorOf(right)];
  return Math.abs(a[0] - b[0]) <= SAME_FILM_COLOR && Math.abs(a[1] - b[1]) <= SAME_FILM_COLOR;
};

const showsClearFilm = ({ analysis: { filmBase, legacy } }: RollFrame) => (
  !legacy && !filmBase.clamped && !isFilmBaseClipped(filmBase) && filmBase.confidence >= FILM_BASE_CONFIDENCE.accept
  && (filmBase.source === 'frame-rebate' || filmBase.source === 'outer-border')
);
const isMeasuredBalance = (balance: DensityBalance | null): balance is DensityBalance => (
  balance?.source === 'camera-measured'
);

// The density offsets of a balance are relative to the base it was measured
// on, so they move with the base.
function onNewBase(balance: DensityBalance, from: Triple, to: Triple): DensityBalance {
  const green = to[1] - from[1];
  return {
    ...balance,
    ...(balance.offsetR === undefined ? {} : { offsetR: balance.offsetR + balance.scaleR * (from[0] - to[0]) + green }),
    ...(balance.offsetB === undefined ? {} : { offsetB: balance.offsetB + balance.scaleB * (from[2] - to[2]) + green }),
  };
}

// Adding red or blue at the thin end would tint a thin negative.
function fadeOffsets({ offsetR = 0, offsetB = 0 }: Pick<DensityBalance, 'offsetR' | 'offsetB'>, thinness: number) {
  const fade = (offset: number) => (offset > 0 ? offset * (1 - thinness) : offset);
  return { offsetR: fade(offsetR), offsetB: fade(offsetB) };
}

/** A balance measured by one frame, and how much its picture says about the film. */
interface PooledBalance { balance: DensityBalance; weight: number }

// The balance is a slope over the picture's densities. A flat picture, such as
// one that is mostly sky, measures it poorly and mistakes the sky for the film.
const balanceWeight = ({ toneRange }: RollFrame) => (toneRange ? Math.max(0.05, toneRange.high - toneRange.low) ** 3 : 0.05 ** 3);

function weightedMedian(entries: Array<{ value: number; weight: number }>) {
  const sorted = [...entries].sort((left, right) => left.value - right.value);
  const half = sorted.reduce((sum, { weight }) => sum + weight, 0) / 2;
  let before = 0;
  for (const [index, { value, weight }] of sorted.entries()) {
    before += weight;
    // Exactly half on each side: the middle of the two, as in a plain median.
    if (Math.abs(before - half) < half * 1e-9) return (value + sorted[index + 1].value) / 2;
    if (before > half) return value;
  }
  return sorted[sorted.length - 1].value;
}

function blendBalance(own: PooledBalance | null, pool: PooledBalance[], thinness: number, fixedShare?: number): DensityBalance | null {
  if (pool.length < MIN_FRAMES) return own?.balance ?? null;
  const total = pool.reduce((sum, { weight }) => sum + weight, 0);
  const ownWeight = own && isMeasuredBalance(own.balance) ? OWN_BALANCE_WEIGHT * own.weight : 0;
  const share = own && isMeasuredBalance(own.balance) ? fixedShare ?? ownWeight / (total + ownWeight) : 0;
  const mix = (key: 'scaleR' | 'scaleB' | 'offsetR' | 'offsetB') => (
    (own?.balance[key] ?? 0) * share
    + weightedMedian(pool.map(({ balance, weight }) => ({ value: balance[key] ?? 0, weight }))) * (1 - share)
  );
  const offsets = { offsetR: mix('offsetR'), offsetB: mix('offsetB') };
  return { scaleR: mix('scaleR'), scaleG: 1, scaleB: mix('scaleB'), ...fadeOffsets(offsets, thinness), source: 'camera-measured' };
}

/** Splits the frames that show clear film by its colour: a folder may hold several rolls. */
function groupByFilm(frames: Array<{ frame: RollFrame; density: Triple }>) {
  const groups: Array<typeof frames> = [];
  let left = frames;
  while (left.length >= MIN_FRAMES) {
    const neighbours = left.map((seed) => left.filter((other) => sameFilm(seed.density, other.density)));
    const largest = neighbours.reduce((best, group) => (group.length > best.length ? group : best));
    if (largest.length < MIN_FRAMES) break;
    groups.push(largest);
    left = left.filter((entry) => !largest.includes(entry));
  }
  return groups;
}

function calibrateKind(frames: RollFrame[], calibration: RollCalibration, referenceId: string | null) {
  const entries = frames.map((frame) => ({ frame, density: toDensity(frame) }));
  const clear = entries.filter(({ frame }) => showsClearFilm(frame));
  const groups = groupByFilm(clear);

  for (const group of groups) {
    const color = [0, 1].map((index) => median(group.map(({ density }) => colorOf(density)[index])));
    const level = median(group.map(({ density }) => density[1]));
    const steady = group.filter(({ density }) => Math.abs(density[1] - level) <= SAME_LEVEL).length >= group.length * STEADY_SHARE;
    const filmAt = (green: number): Triple => [green + color[0], green, green + color[1]];

    const members = group.map(({ frame, density }) => ({
      frame,
      density,
      // A frame scanned lighter or darker than the others keeps its own level.
      target: filmAt(steady && Math.abs(density[1] - level) <= SAME_LEVEL ? level : density[1]),
      borrowed: false,
    }));
    // A borrower must be able to come from this film: with several films in
    // the folder there is no telling which.
    if (groups.length === 1 && steady) {
      const film = filmAt(level);
      entries.forEach(({ frame, density }) => {
        if (showsClearFilm(frame) || frame.analysis.legacy) return;
        const isLighter = isFilmBaseClipped(frame.analysis.filmBase)
          // Bare light or an overexposed scan: only the picture itself can tell.
          ? !frame.toneRange || frame.toneRange.low + density[1] < level - LIGHTER_THAN_FILM
          : density.some((value, channel) => value < film[channel] - LIGHTER_THAN_FILM);
        if (isLighter) return;
        members.push({ frame, density, target: film, borrowed: true });
      });
    }

    const balances = members.flatMap(({ frame, density, target }) => {
      const balance = frame.analysis.densityBalance;
      // A thin negative says little about the balance, but it does get the roll's.
      return isMeasuredBalance(balance) && frame.startupTone?.contrast === undefined 
        ? [{ balance: onNewBase(balance, density, target), weight: balanceWeight(frame) }] : [];
    });
    // The colours of a frame the user chose count for all of them.
    const reference = members.find(({ frame }) => frame.id === referenceId);
    const chosen = reference?.frame.analysis.densityBalance
      ? onNewBase(reference.frame.analysis.densityBalance, reference.density, reference.target)
      : null;
    if (chosen) calibration.reference = referenceId;
    const confidence = median(group.map(({ frame }) => frame.analysis.filmBase.confidence));
    const flares = group.map(({ frame }) => frame.analysis.flare).filter((flare) => flare.some((value) => value > 0));
    const sharedFlare = steady && flares.length >= MIN_FRAMES
      ? [0, 1, 2].map((channel) => median(flares.map((flare) => flare[channel]))) as Triple
      : null;

    calibration.measuredFrom.push(...group.map(({ frame }) => frame.id));
    for (const { frame, density, target, borrowed } of members) {
      if (frame.locked) continue;
      const own = frame.analysis.densityBalance && onNewBase(frame.analysis.densityBalance, density, target);
      const range = frame.toneRange && {
        low: frame.toneRange.low + density[1] - target[1],
        high: frame.toneRange.high + density[1] - target[1],
      };
      const startupTone = range ? fitStartupTone(range) : frame.startupTone;
      const thinness = clamp((startupTone?.contrast ?? 0) / THIN_CONTRAST, 0, 1);
      const filmBase: FilmBaseEstimate = {
        ...frame.analysis.filmBase,
        sample: toSample(target, frame.inputProfileId),
        ...(borrowed ? { source: 'roll' as const, confidence: confidence * 0.9, clamped: false } : {}),
      };
      calibration.results.set(frame.id, {
        analysis: {
          filmBase,
          densityBalance: chosen && frame.id === referenceId ? chosen : 
            chosen ? blendBalance({ balance: chosen, weight: 1 }, balances, thinness, REFERENCE_WEIGHT)
              : blendBalance(own && { balance: own, weight: balanceWeight(frame) }, balances, thinness),
          // Without the holder in view a frame cannot tell its flare.
          flare: borrowed && sharedFlare && frame.analysis.flare.every((value) => value === 0) ? sharedFlare : frame.analysis.flare,
        },
        startupTone,
        toneRange: range,
      });
    }
  }
}

/** Whether two measurements of a frame lead to visibly different pictures. */
export function isNoticeable(before: RollFrameResult, after: RollFrameResult) {
  const differs = (left = 0, right = 0, limit: number) => Math.abs(left - right) > limit;
  const [from, to] = [before.analysis, after.analysis];
  return (['r', 'g', 'b'] as const).some((channel) => differs(from.filmBase.sample[channel], to.filmBase.sample[channel], 1.5))
    || (['scaleR', 'scaleB'] as const).some((key) => differs(from.densityBalance?.[key], to.densityBalance?.[key], 0.03))
    || (['offsetR', 'offsetB'] as const).some((key) => differs(from.densityBalance?.[key], to.densityBalance?.[key], 0.015))
    || differs(before.startupTone?.exposure, after.startupTone?.exposure, 2)
    || differs(before.startupTone?.blackPoint, after.startupTone?.blackPoint, 3);
}

/** `referenceId` names the frame whose colour balance all others should follow. */
export function calibrateRoll(frames: RollFrame[], referenceId: string | null = null): RollCalibration {
  const calibration: RollCalibration = { results: new Map(), measuredFrom: [], reference: null };
  const kinds = new Map<string, RollFrame[]>();
  frames.forEach((frame) => kinds.set(frame.kind, [...(kinds.get(frame.kind) ?? []), frame]));
  kinds.forEach((group) => calibrateKind(group, calibration, referenceId));
  return calibration;
}
