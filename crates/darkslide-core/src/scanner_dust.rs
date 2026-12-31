//! Dust on the scanner or camera instead of the film: on the light, the holder
//! glass, the lens or the sensor. It stays at the same place while the film moves
//! past, so it shows as soon as the fine detail of several frames is averaged:
//! the pictures cancel out and it remains. That also finds it where one frame
//! alone says nothing, over busy ground.
//!
//! Each frame leaves a small trace when it is read, which outlives its pixels.

use std::f64::consts::PI;

use crate::dust_search::Spot;
use crate::math::{hypot, round};
use crate::parallel::*;
use crate::pixels::{Pixels, Sample};

/// Blocks of about 1/1500 of the scan; the trace keeps every second one.
const GRID: f64 = 1500.0;
const STRIDE: usize = 2;
// The surroundings of a block: a square ring, in blocks.
const RING_INNER: usize = 7;
const RING_OUTER: usize = 12;
const DETAIL_UNIT: f64 = 0.002;
const SPREAD_UNIT: f64 = 0.001;

fn block_of(width: usize, height: usize) -> usize { round(width.max(height) as f64 / GRID).max(1.0) as usize }

/// Width and height of the trace of a scan.
pub fn trace_size(width: usize, height: usize) -> [usize; 2] {
    let block = block_of(width, height);
    [width / block / STRIDE, height / block / STRIDE]
}

/// Takes the scan in as many parts as the caller likes, so that it never has to
/// be held twice.
pub struct Tracer { columns: usize, rows: usize, block: usize, size: [usize; 2], done: usize, /** Per row, the running sum of the values and of their squares. */ sums: Vec<[f64; 2]> }

impl Tracer {
    pub fn new(width: usize, height: usize) -> Self {
        let block = block_of(width, height);
        let (columns, rows) = (width / block, height / block);
        Tracer { columns, rows, block, size: trace_size(width, height), done: 0, sums: vec![[0f64; 2]; (columns + 1) * (rows + 1)] }
    }

    /// Every part but the last must be a multiple of this high.
    pub fn row_step(&self) -> usize { self.block }

    /// The next rows of the scan, from the top.
    pub fn add<T: Sample>(&mut self, pixels: &Pixels<T>) {
        let table = &T::densities().dust;
        let (block, columns, line) = (self.block, self.columns.min(pixels.width() / self.block), self.columns + 1);
        let rows = (pixels.height() / block).min(self.rows - self.done);
        let share = 1.0 / (block * block * 3) as f64;
        self.sums[(self.done + 1) * line..][..rows * line].par_chunks_mut(line).enumerate().for_each(|(y, running)| {
            let mut sum = [0f64; 2];
            for x in 0..columns {
                let mut value = 0f64;
                for row in 0..block {
                    for pixel in pixels.run(x * block, y * block + row, block) {
                        let [r, g, b] = pixel.map(|code| table[code] as f64);
                        value += r + g + b;
                    }
                }
                value *= share;
                sum = [sum[0] + value, sum[1] + value * value];
                running[x + 1] = sum;
            }
        });
        self.done += rows;
    }

    /// Density above the surroundings, then how uneven these are.
    pub fn finish(mut self) -> (Vec<i8>, Vec<u8>) {
        let (columns, rows, line) = (self.columns, self.rows, self.columns + 1);
        // Down the columns too, so that any square costs four reads.
        for at in line * 2..self.sums.len() {
            let above = self.sums[at - line];
            for (value, above) in self.sums[at].iter_mut().zip(above) { *value += above; }
        }
        let sums = &self.sums;
        let area = |x: usize, y: usize, reach: usize, i: usize| {
            let at = |x: usize, y: usize| sums[y * line + x][i];
            at(x + reach + 1, y + reach + 1) - at(x + reach + 1, y - reach) - at(x - reach, y + reach + 1) + at(x - reach, y - reach)
        };

        let [width, height] = self.size;
        let mut detail = vec![0i8; width * height];
        // Out of reach near the rim: too uneven to say anything.
        let mut spread = vec![255u8; width * height];
        let count = ((RING_OUTER * 2 + 1).pow(2) - (RING_INNER * 2 + 1).pow(2)) as f64;
        detail.par_chunks_mut(width.max(1)).zip(spread.par_chunks_mut(width.max(1))).enumerate().for_each(|(y, (details, spreads))| {
            let row = y * STRIDE;
            if row < RING_OUTER || row + RING_OUTER >= rows { return; }
            for x in 0..width {
                let column = x * STRIDE;
                if column < RING_OUTER || column + RING_OUTER >= columns { continue; }
                let ring = |i| (area(column, row, RING_OUTER, i) - area(column, row, RING_INNER, i)) / count;
                let mean = ring(0);
                let variance = ring(1) - mean * mean;
                details[x] = round((area(column, row, 1, 0) / 9.0 - mean) / DETAIL_UNIT).clamp(-127.0, 127.0) as i8;
                spreads[x] = round(variance.max(0.0).sqrt() / SPREAD_UNIT).min(255.0) as u8;
            }
        });
        (detail, spread)
    }
}

pub fn trace<T: Sample>(pixels: &Pixels<T>) -> (Vec<i8>, Vec<u8>) {
    let mut tracer = Tracer::new(pixels.width(), pixels.height());
    tracer.add(pixels);
    tracer.finish()
}

/// The trace of a frame, as kept by the interface.
#[derive(Clone, Copy)]
pub struct Trace<'a> { width: usize, height: usize, detail: &'a [u8], spread: &'a [u8] }

impl<'a> Trace<'a> {
    /// `detail`, then `spread`, one byte each, as `Tracer::finish` gives them.
    pub fn new(scan_width: usize, scan_height: usize, bytes: &'a [u8]) -> Option<Self> {
        let [width, height] = trace_size(scan_width, scan_height);
        let (detail, spread) = (bytes.len() == width * height * 2).then(|| bytes.split_at(width * height))?;
        Some(Trace { width, height, detail, spread })
    }
    fn detail(&self, at: usize) -> f64 { self.detail[at] as i8 as f64 }
    fn spread(&self, at: usize) -> f64 { self.spread[at] as f64 }
}

/// Two pictures of the same scene, or one frame scanned twice, agree everywhere
/// and would make every detail look like dust. They count as one.
const SAME_SCENE: f64 = 0.25;

/// From 0 for unrelated pictures to 1 for the same one. Of the same size.
pub fn likeness(one: &Trace, other: &Trace) -> f64 {
    let (mut product, mut first, mut second) = (0.0, 0.0, 0.0);
    // Away from the rim, where the holder and the frame's edge are always alike.
    let inner = |size: usize| (round(size as f64 * 0.15) as usize..size).step_by(3).take_while(move |at| (*at as f64) < size as f64 * 0.85);
    let level = |trace: &Trace, at: usize| ((trace.detail(at) * 2.0) / (trace.spread(at) + 2.0)).clamp(-2.0, 2.0);
    for y in inner(one.height) {
        for x in inner(one.width) {
            let at = y * one.width + x;
            let (a, b) = (level(one, at), level(other, at));
            product += a * b;
            first += a * a;
            second += b * b;
        }
    }
    product / f64::max(1e-6, (first * second).sqrt())
}

const MIN_FRAMES: usize = 4;
/// Fainter dust cannot be seen in the picture.
const MIN_SIGNAL: f64 = 0.018;
/// In the average. Dust that is not in every frame is weaker there.
const MIN_AVERAGE: f64 = 0.006;
/// Smoother ground than this shows a speck of `MIN_SIGNAL` well enough to count.
const LEGIBLE_SPREAD: f64 = 0.03;
const MAX_REACH: usize = 5;

/// Dust that lies at the same place in several scans of one size, where it shows
/// in the first of `frames`.
pub fn find(frames: &[Trace], scan_width: usize, scan_height: usize, max_radius: f64) -> Vec<Spot> {
    let Some(target) = frames.first() else { return Vec::new() };
    let Trace { width, height, .. } = *target;
    let step = (block_of(scan_width, scan_height) * STRIDE) as f64;
    let mut traces = vec![*target];
    for other in &frames[1..] {
        if other.detail.len() == target.detail.len() && traces.iter().all(|kept| likeness(kept, other) < SAME_SCENE) { traces.push(*other); }
    }
    if traces.len() < MIN_FRAMES { return Vec::new(); }

    // Calm ground says most about what lies on it.
    let mut average = vec![0f32; width * height];
    let mut weights = vec![0f32; width * height];
    let weight_of: Vec<f32> = (0..256).map(|spread| if spread == 255 { 0.0 } else { (1.0 / (spread * spread + 20) as f64) as f32 }).collect();
    for trace in &traces {
        for at in 0..average.len() {
            let weight = weight_of[trace.spread[at] as usize] as f64;
            // One very strong mark on a single frame must not carry the average.
            average[at] = (average[at] as f64 + trace.detail(at).clamp(-75.0, 75.0) * weight) as f32;
            weights[at] = (weights[at] as f64 + weight) as f32;
        }
    }
    for (value, weight) in average.iter_mut().zip(&weights) {
        *value = (*value as f64 * if *weight > 0.0 { DETAIL_UNIT / *weight as f64 } else { 0.0 }) as f32;
    }
    let value = |at: usize| average[at] as f64;

    let mut found = Vec::new();
    let diagonal = hypot(scan_width as f64, scan_height as f64);
    let edge = MAX_REACH + 1;
    for y in edge..height.saturating_sub(edge) {
        for x in edge..width.saturating_sub(edge) {
            let at = y * width + x;
            let top = value(at);
            if top < MIN_AVERAGE { continue; }
            // Of equally high places the first one counts.
            let is_top = (y - 3..=y + 3).all(|row| (x - 3..=x + 3).all(|column| {
                let other = row * width + column;
                value(other) < top || (value(other) == top && other >= at)
            }));
            if !is_top { continue; }

            let mut readings: Vec<f64> = traces.iter().filter(|trace| trace.spread(at) * SPREAD_UNIT <= LEGIBLE_SPREAD)
                .map(|trace| trace.detail(at) * DETAIL_UNIT).collect();
            if readings.len() < MIN_FRAMES { continue; }
            readings.sort_by(f64::total_cmp);
            // Dust blocks the same share of the light in every frame it is in. It
            // may have settled halfway through the roll, so not all need to show it.
            let signal = readings[((readings.len() - 1) as f64 * 0.75).floor() as usize];
            if signal < MIN_SIGNAL { continue; }
            let agreeing = readings.iter().filter(|value| (**value - signal).abs() <= signal * 0.25 + 0.004).count();
            if agreeing < MIN_FRAMES || (agreeing as f64) < readings.len() as f64 * 0.3 { continue; }

            // It must show in this frame: not lost in detail, and really there.
            let own = target.detail(at) * DETAIL_UNIT;
            let spread = target.spread(at) * SPREAD_UNIT;
            if spread > signal * 0.6 || (own - signal).abs() > signal * 0.3 + spread + 0.004 { continue; }

            // Round and small. Long shapes are the holder's edge or a hair.
            let mut joined = vec![at];
            let (mut farthest, mut head) = (0f64, 0);
            while head < joined.len() {
                let cell = joined[head];
                head += 1;
                farthest = farthest.max(hypot((cell % width) as f64 - x as f64, (cell / width) as f64 - y as f64));
                if farthest > MAX_REACH as f64 { break; }
                for next in [cell - 1, cell + 1, cell - width, cell + width] {
                    if value(next) > top / 2.0 && !joined.contains(&next) { joined.push(next); }
                }
            }
            let diameter = 2.0 * (joined.len() as f64 / PI).sqrt();
            if farthest > MAX_REACH as f64 || farthest > diameter * 0.95 || (diameter * step) / 2.0 > max_radius { continue; }

            // Between the values of the trace, by the slope on either side.
            let shift = |before: f64, after: f64| ((after - before) / (2.0 * f64::max(1e-6, 2.0 * top - before - after))).clamp(-0.5, 0.5);
            let half = step / STRIDE as f64 / 2.0;
            let cx = (x as f64 + shift(value(at - 1), value(at + 1))) * step + half;
            let cy = (y as f64 + shift(value(at - width), value(at + width))) * step + half;
            found.push(Spot {
                cx: cx / scan_width as f64,
                cy: cy / scan_height as f64,
                // Out to where the soft edge has faded.
                radius: (f64::max(farthest, diameter / 2.0) * 1.5 * step + step / 2.0) / diagonal,
            });
        }
    }
    found
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Channels;

    #[test]
    fn a_dense_speck_stands_out_and_the_rim_says_nothing() {
        let mut data = vec![20000u16; 200 * 120 * 3];
        for y in 59..62 { for x in 99..102 { data[(y * 200 + x) * 3..][..3].fill(15000); } }
        let (detail, spread) = trace(&Pixels::new(&data, 200, 120, Channels::Rgb).unwrap());
        assert_eq!(detail.len(), 100 * 60);
        assert!(detail[30 * 100 + 50] > 100);
        assert_eq!(spread[30 * 100 + 50], 0);
        assert_eq!((detail[30 * 100 + 25], spread[0]), (0, 255));

        // The same scan in parts.
        let mut tracer = Tracer::new(200, 120);
        for part in data.chunks(200 * 3 * 17) { tracer.add(&Pixels::new(part, 200, part.len() / 600, Channels::Rgb).unwrap()); }
        assert_eq!(tracer.finish(), (detail, spread));
    }

    #[test]
    fn tiny_scans_are_safe() {
        for (width, height) in [(1, 1), (2, 1), (1, 7)] {
            let data = vec![0u16; width * height * 3];
            let (detail, spread) = trace(&Pixels::new(&data, width, height, Channels::Rgb).unwrap());
            assert!(detail.is_empty() && spread.is_empty());
            assert!(find(&[Trace::new(width, height, &[]).unwrap(); 5], width, height, 9.0).is_empty());
        }
    }
}
