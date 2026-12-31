//! Looks for dust, hairs and scratches on the scan itself, before any
//! conversion. Nothing here changes a pixel.
//!
//! `detect` proposes marks on a picture of the scan's density, so the answer
//! does not move with the look, the film base or the exposure. Each proposal is
//! then measured on the full-size scan. Dust lies on top of the film: it blocks
//! every colour alike, it is sharper than the lens-softened picture, and nothing
//! around it looks the same. Dust that is out of focus is looked for separately,
//! on even ground only (`find_soft_spots`), and dust on the scanner by comparing
//! frames (`scanner_dust.rs`). What to do with each is decided in
//! `dust_judge.rs`.
//!
//! Limits were chosen on the film bench and on marks labelled by hand; see
//! Docs/film-bench-findings.md. Sums keep their order and rounding to `f32`
//! stays where it is, so that every computer gets the same numbers. Work is
//! shared between cores by rows or by marks, never inside a sum.

use std::f64::consts::PI;
use std::sync::atomic::{AtomicUsize, Ordering};

use crate::math::{cos, hypot, pow, round, sin};
use crate::parallel::*;
use crate::pixels::{CoreError, Pixels, Sample};

type Triple = [f64; 3];

fn lerp(start: f64, end: f64, amount: f64) -> f64 { start + (end - start) * amount }
fn most(values: &Triple) -> f64 { values[0].max(values[1]).max(values[2]) }
fn least(values: &Triple) -> f64 { values[0].min(values[1]).min(values[2]) }
fn middle(values: &Triple) -> f64 { values[0] + values[1] + values[2] - most(values) - least(values) }

fn nth(values: &mut [f64], index: usize) -> f64 {
    if values.is_empty() { return 0.0; }
    *values.select_nth_unstable_by(index, f64::total_cmp).1
}
/// The value below which `amount` of the values lie.
fn quantile(values: &mut [f64], amount: f64) -> f64 {
    let index = (values.len().saturating_sub(1) as f64 * amount).floor() as usize;
    nth(values, index)
}
/// The same, one value later. `detect` was tuned with this one.
fn upper_quantile(values: &mut [f64], amount: f64) -> f64 {
    let index = ((values.len() as f64 * amount).floor() as usize).min(values.len().saturating_sub(1));
    nth(values, index)
}

/// A scan with the density of its codes and of clear film.
pub struct Source<'a, T> { pixels: Pixels<'a, T>, width: usize, height: usize, table: &'static [f32], base: Triple }

impl<'a, T: Sample> Source<'a, T> {
    pub fn new(pixels: Pixels<'a, T>, film_base: Option<Code>) -> Self {
        let table = &T::densities().dust;
        let mut source = Source { pixels, width: pixels.width(), height: pixels.height(), table, base: [0.0; 3] };
        source.base = match film_base {
            Some(Code { r, g, b }) => [r, g, b].map(|code| table[(round(code * (T::WHITE / 255.0)).max(0.0) as usize).min(table.len() - 1)] as f64),
            None => source.lightest(),
        };
        source
    }

    pub fn size(&self) -> [f64; 2] { [self.width as f64, self.height as f64] }

    /// Without a film base, the lightest tone stands in for it.
    fn lightest(&self) -> Triple {
        let step = (((self.width * self.height) as f64 / 20000.0).sqrt() as usize).max(1);
        [0, 1, 2].map(|c| {
            let mut values: Vec<f64> = (0..self.height).step_by(step).flat_map(|y| (0..self.width).step_by(step).map(move |x| (y, x)))
                .map(|(y, x)| self.table[self.pixels.at(x, y)[c]] as f64).collect();
            quantile(&mut values, 0.01)
        })
    }
    #[inline]
    fn densities(&self, x: usize, y: usize) -> Triple { self.pixels.at(x, y).map(|code| self.table[code] as f64) }
    #[inline]
    fn mean(&self, x: usize, y: usize) -> f64 { let d = self.densities(x, y); (d[0] + d[1] + d[2]) / 3.0 }
    fn diagonal(&self) -> f64 { hypot(self.width as f64, self.height as f64) }
}

#[derive(Clone, Copy)]
#[cfg_attr(feature = "serde", derive(serde::Deserialize))]
pub struct Bounds { pub x: usize, pub y: usize, pub width: usize, pub height: usize }

#[derive(Clone, Copy, PartialEq)]
#[cfg_attr(feature = "serde", derive(serde::Deserialize))]
#[cfg_attr(feature = "serde", serde(rename_all = "lowercase"))]
pub enum Mode { Spots, Scratches, Both }

/// Low repairs only the surest marks and suggests nothing. High repairs the same
/// marks as normal and suggests more.
#[derive(Clone, Copy, PartialEq, Debug)]
#[cfg_attr(feature = "serde", derive(serde::Deserialize), serde(rename_all = "lowercase"))]
pub enum Level { Low, Normal, High }

/// A colour from 0 to 255, at any depth.
#[derive(Clone, Copy)]
#[cfg_attr(feature = "serde", derive(serde::Deserialize))]
pub struct Code { pub r: f64, pub g: f64, pub b: f64 }

#[derive(Clone, Copy, Debug)]
#[cfg_attr(feature = "serde", derive(serde::Deserialize, serde::Serialize))]
pub struct Spot { pub cx: f64, pub cy: f64, pub radius: f64 }

/// The user's crop. The bounds of a rotated one reach past its corners.
#[derive(Clone, Copy)]
#[cfg_attr(feature = "serde", derive(serde::Deserialize), serde(rename_all = "camelCase"))]
pub struct View { pub cosine: f64, pub sine: f64, pub rotated_width: f64, pub rotated_height: f64, pub x: f64, pub y: f64, pub width: f64, pub height: f64 }

/// `DustRequest` in `src/utils/dustSearch.ts`.
#[derive(Clone)]
#[cfg_attr(feature = "serde", derive(serde::Deserialize), serde(rename_all = "camelCase"))]
pub struct Request {
    pub level: Level,
    pub mode: Mode,
    /// In pixels of a 2048 px picture.
    pub max_radius: f64,
    /// Colour of clear film, when known.
    pub film_base: Option<Code>,
    pub is_slide: bool,
    /// The part of the scan to look at.
    pub bounds: Bounds,
    /// Marks outside it are left out.
    pub view: Option<View>,
    /// Marks already known from the other frames, see `scanner_dust::find`.
    pub scanner_dust: Vec<Spot>,
}

impl Request {
    /// Whether to look for dust out of focus too.
    pub fn wants_soft(&self) -> bool { self.mode != Mode::Scratches && self.level != Level::Low }
}

#[derive(Clone, Copy, Debug)]
#[cfg_attr(feature = "serde", derive(serde::Serialize))]
pub struct Point { pub x: f64, pub y: f64 }

#[derive(Clone, Debug)]
#[cfg_attr(feature = "serde", derive(serde::Serialize))]
#[cfg_attr(feature = "serde", serde(rename_all = "camelCase", rename_all_fields = "camelCase", tag = "kind"))]
pub enum Mark {
    Spot { cx: f64, cy: f64, radius: f64 },
    Path { points: Vec<Point>, radius: f64, width_along_path: Vec<f64> },
}

#[derive(Clone, Copy, Debug)]
#[cfg_attr(feature = "serde", derive(serde::Serialize))]
pub struct SpotEvidence {
    /// Density added over the surroundings: middle channel.
    pub signal: f64,
    /// Difference between the channels. This and the rest are shares of the signal.
    pub colour: f64,
    /// Densest detail nearby.
    pub surroundings: f64,
    /// The same area without its brightest and darkest tenth, so that other dust
    /// nearby does not count.
    pub uneven: f64,
    /// Spread right around the spot.
    pub rough: f64,
    /// Spread of small block averages nearby. Grain averages out; foliage, water
    /// and edges do not.
    pub texture: f64,
    /// Steepest rise across two pixels.
    pub sharpness: f64,
}

#[derive(Clone, Copy, Debug)]
#[cfg_attr(feature = "serde", derive(serde::Serialize))]
pub struct LineEvidence {
    /// Typical density added along the line; negative where dye was scraped off.
    pub signal: f64,
    /// Share of the line that stands out, on both sides, from its surroundings.
    pub coverage: f64,
    pub colour: f64,
    /// Difference between the two sides of the line: large along an edge.
    pub imbalance: f64,
    /// Spread along the surroundings, as a share of the signal.
    pub rough: f64,
    /// Steepest rise across the line over two pixels, as a share of the signal.
    pub sharpness: f64,
    /// As a share of the scan's diagonal.
    pub length: f64,
    /// The largest distance from a straight line, as a share of the length.
    pub bend: f64,
}

#[derive(Clone, Copy, Debug)]
#[cfg_attr(feature = "serde", derive(serde::Serialize))]
#[cfg_attr(feature = "serde", serde(untagged))]
pub enum Evidence { Spot(SpotEvidence), Line(LineEvidence) }

#[cfg_attr(feature = "serde", derive(serde::Serialize))]
pub struct Proposal { pub mark: Mark, pub evidence: Evidence }

/// What the scan shows of dust, before anything is decided.
#[cfg_attr(feature = "serde", derive(serde::Serialize))]
pub struct Findings { pub proposals: Vec<Proposal>, pub soft: Vec<Spot> }

// ------------------------------------------------------------------- Proposals
//
// 1. Morphological top-hat on luminance. An opening (or closing) with a square a
//    little wider than the largest defect removes every bright (or dark)
//    structure that fits inside it and leaves edges, gradients and broad shapes
//    alone. What remains is small-scale contrast: dust, hairs, scratches, grain
//    and fine texture.
// 2. A local noise floor, measured per block as a robust percentile of that
//    residual, so grain and busy texture raise the bar where they live.
// 3. Hysteresis: strong pixels seed a component, weaker neighbours extend it, so
//    a defect is captured whole and faint stretches of a scratch stay connected.
// 4. Each component is measured along its own geodesic axis (length, width,
//    centreline) and then judged on shape, isolation from similar texture, and
//    colour. Dust and hairs are opaque, so they push the colour towards neutral;
//    a lit window or a coloured detail does not.
//
// Dust blocks light, so it is bright in a picture of density, on negatives and
// slides alike. Scratches can go either way (base scratches scatter, emulsion
// scratches remove dye), so lines are looked for in both.

const LUMA: Triple = [0.299, 0.587, 0.114];
/// How much looser than a final answer the proposals are.
const SLACK: f64 = 2.0;
const MAX_AUTO_SPOTS: usize = 320;
const MAX_AUTO_PATHS: usize = 40;
const MAX_PATH_POINTS: usize = 64;
const MAX_COMPONENT_AREA: usize = 40000;
const NOISE_BINS: usize = 96;
const NOISE_RANGE: f64 = 0.5;

/// RGB without the opacity the canvas picture has.
struct Picture { width: usize, height: usize, data: Vec<[u8; 3]> }

fn halve(picture: &Picture) -> Picture {
    let (width, height) = ((picture.width / 2).max(1), (picture.height / 2).max(1));
    let data = (0..width * height).into_par_iter().with_min_len(width).map(|index| {
        let (x, y) = (index % width, index / width);
        [0, 1, 2].map(|c| {
            let mut total = 0u32;
            for (dx, dy) in [(0, 0), (1, 0), (0, 1), (1, 1)] {
                let (sx, sy) = ((x * 2 + dx).min(picture.width - 1), (y * 2 + dy).min(picture.height - 1));
                total += picture.data[sy * picture.width + sx][c] as u32;
            }
            round(total as f64 / 4.0) as u8
        })
    }).collect();
    Picture { width, height, data }
}

#[inline]
fn extreme<const MAX: bool>(a: f32, b: f32) -> f32 { if MAX { if a > b { a } else { b } } else if a < b { a } else { b } }

/// Whether the last block starts early enough to hold the whole window, which
/// only its backward pass describes then.
fn in_one_block(low: usize, high: usize, window: usize) -> bool { high - high % window <= low }

/// Smallest or largest value in a square window, cut off at the borders. Per
/// block of window length it keeps a forward and a backward running value (van
/// Herk and Gil-Werman), so the cost does not depend on the radius.
fn square_filter<const MAX: bool>(source: &[f32], width: usize, height: usize, radius: usize) -> Vec<f32> {
    let window = radius * 2 + 1;
    let mut across = vec![0f32; source.len()];
    across.par_chunks_mut(width).zip(source.par_chunks(width)).for_each_init(|| (vec![0f32; width], vec![0f32; width]), |(forward, backward), (output, row)| {
        for start in (0..width).step_by(window) {
            let end = (start + window).min(width) - 1;
            forward[start] = row[start];
            for x in start + 1..=end { forward[x] = extreme::<MAX>(row[x], forward[x - 1]); }
            backward[end] = row[end];
            for x in (start..end).rev() { backward[x] = extreme::<MAX>(row[x], backward[x + 1]); }
        }
        for x in 0..width {
            let high = (x + radius).min(width - 1);
            output[x] = if x <= radius { forward[high] } else if in_one_block(x - radius, high, window) { backward[x - radius] }
                else { extreme::<MAX>(backward[x - radius], forward[high]) };
        }
    });
    let (mut forward, mut backward) = (across.clone(), across);
    let block = window * width;
    join(
        || forward.par_chunks_mut(block).for_each(|rows| for at in width..rows.len() { rows[at] = extreme::<MAX>(rows[at], rows[at - width]); }),
        || backward.par_chunks_mut(block).for_each(|rows| for at in (0..rows.len() - width).rev() { rows[at] = extreme::<MAX>(rows[at], rows[at + width]); }),
    );
    let mut result = vec![0f32; source.len()];
    result.par_chunks_mut(width).enumerate().for_each(|(y, output)| {
        let high = (y + radius).min(height - 1);
        let bottom = &forward[high * width..][..width];
        if y <= radius { output.copy_from_slice(bottom); return; }
        let top = &backward[(y - radius) * width..][..width];
        if in_one_block(y - radius, high, window) { output.copy_from_slice(top); return; }
        for x in 0..width { output[x] = extreme::<MAX>(top[x], bottom[x]); }
    });
    result
}

/// What an opening takes away from bright defects, or a closing from dark ones.
fn top_hat(luminance: &[f32], width: usize, height: usize, radius: usize, bright: bool) -> Vec<f32> {
    let mut reference = if bright {
        square_filter::<true>(&square_filter::<false>(luminance, width, height, radius), width, height, radius)
    } else {
        square_filter::<false>(&square_filter::<true>(luminance, width, height, radius), width, height, radius)
    };
    reference.par_iter_mut().zip(luminance).with_min_len(1 << 16).for_each(|(value, own)| {
        *value = if bright { own - *value } else { *value - own }.max(0.0);
    });
    reference
}

/// The local level of grain and texture: the 80th percentile of the top-hat in
/// each block, which the few pixels of a defect do not move. Blocks are smoothed
/// with their neighbours so that the level does not jump at their seams.
struct Noise { block: usize, columns: usize, rows: usize, values: Vec<f32> }

/// Position on the block grid: the two nearest blocks and how far between them.
#[inline]
fn between(position: f64, block: usize, count: usize) -> (usize, usize, f64) {
    let at = (position / block as f64 - 0.5).clamp(0.0, (count - 1) as f64);
    let first = at.floor();
    (first as usize, (first as usize + 1).min(count - 1), at - first)
}

impl Noise {
    fn measure(signal: &[f32], width: usize, height: usize, block: usize) -> Self {
        let (columns, rows) = (width.div_ceil(block).max(1), height.div_ceil(block).max(1));
        let raw: Vec<f32> = (0..columns * rows).into_par_iter().map(|cell| {
            let (left, top) = (cell % columns * block, cell / columns * block);
            let (right, bottom) = ((left + block).min(width), (top + block).min(height));
            let mut histogram = [0u32; NOISE_BINS];
            for y in top..bottom {
                for value in &signal[y * width + left..y * width + right] {
                    // By square root: more bins where grain lives.
                    let share = (*value as f64 / NOISE_RANGE).min(1.0);
                    histogram[((share.sqrt() * NOISE_BINS as f64).floor() as usize).min(NOISE_BINS - 1)] += 1;
                }
            }
            let target = ((right - left) * (bottom - top)) as f64 * 0.8;
            let mut cumulative = 0;
            let mut bin = 0;
            while bin < NOISE_BINS {
                cumulative += histogram[bin];
                if cumulative as f64 >= target { break; }
                bin += 1;
            }
            let upper = (bin + 1) as f64 / NOISE_BINS as f64;
            (upper * upper * NOISE_RANGE) as f32
        }).collect();
        let values = (0..columns * rows).map(|cell| {
            let (column, row) = (cell % columns, cell / columns);
            let (mut total, mut weight) = (0.0, 0.0);
            for y in row.saturating_sub(1)..(row + 2).min(rows) {
                for x in column.saturating_sub(1)..(column + 2).min(columns) {
                    let share = if (x, y) == (column, row) { 2.0 } else { 1.0 };
                    total += raw[y * columns + x] as f64 * share;
                    weight += share;
                }
            }
            // Never let smoothing pull a busy block below its own level by much.
            (total / weight).max(raw[cell] as f64 * 0.8) as f32
        }).collect();
        Noise { block, columns, rows, values }
    }

    fn at(&self, x: f64, y: f64) -> f64 {
        let (x0, x1, fx) = between(x, self.block, self.columns);
        let (y0, y1, fy) = between(y, self.block, self.rows);
        let value = |x: usize, y: usize| self.values[y * self.columns + x] as f64;
        let top = value(x0, y0) * (1.0 - fx) + value(x1, y0) * fx;
        let bottom = value(x0, y1) * (1.0 - fx) + value(x1, y1) * fx;
        top * (1.0 - fy) + bottom * fy
    }
}

/// 2 above the strong threshold, 1 above the weak one.
fn hysteresis_mask(signal: &[f32], noise: &Noise, width: usize, factors: [f64; 2], floors: [f64; 2]) -> Vec<u8> {
    let columns: Vec<(usize, usize, f64)> = (0..width).map(|x| between(x as f64, noise.block, noise.columns)).collect();
    let mut mask = vec![0u8; signal.len()];
    mask.par_chunks_mut(width).zip(signal.par_chunks(width)).enumerate().for_each(|(y, (output, values))| {
        let (y0, y1, fy) = between(y as f64, noise.block, noise.rows);
        let levels: Vec<f32> = (0..noise.columns).map(|column| {
            (noise.values[y0 * noise.columns + column] as f64 * (1.0 - fy) + noise.values[y1 * noise.columns + column] as f64 * fy) as f32
        }).collect();
        for (x, value) in values.iter().enumerate() {
            let value = *value as f64;
            if value <= floors[1] { continue; }
            let (x0, x1, fx) = columns[x];
            let level = levels[x0] as f64 * (1.0 - fx) + levels[x1] as f64 * fx;
            output[x] = if value > floors[0].max(level * factors[0]) { 2 } else { u8::from(value > floors[1].max(level * factors[1])) };
        }
    });
    mask
}

struct Component { pixels: Vec<u32>, peak: f64, total: f64 }

/// Joined pixels, nearest first. Clears the mask on its way.
fn collect_components(mut mask: Vec<u8>, signal: &[f32], width: usize, height: usize) -> Vec<Component> {
    let mut components = Vec::new();
    for start in 0..mask.len() {
        if mask[start] != 2 { continue; }
        mask[start] = 0;
        let mut pixels = vec![start as u32];
        let (mut head, mut peak, mut total) = (0, 0f64, 0f64);
        while head < pixels.len() {
            let current = pixels[head] as usize;
            head += 1;
            let value = signal[current] as f64;
            peak = peak.max(value);
            total += value;
            let (x, y) = (current % width, current / width);
            for next_y in y.saturating_sub(1)..(y + 2).min(height) {
                for next_x in x.saturating_sub(1)..(x + 2).min(width) {
                    let next = next_y * width + next_x;
                    if mask[next] == 0 { continue; }
                    mask[next] = 0;
                    pixels.push(next as u32);
                }
            }
        }
        // Any larger is texture or a part of the picture.
        if pixels.len() <= MAX_COMPONENT_AREA { components.push(Component { pixels, peak, total }); }
    }
    components
}

const NONE: u32 = u32::MAX;

/// Where each pixel of a component is in its list, in the box around it.
struct Lookup<'a> { cells: &'a [u32], left: usize, top: usize, columns: usize, rows: usize }

struct Distances { distances: Vec<u32>, parents: Vec<u32>, farthest: usize }

fn geodesic_distances(pixels: &[u32], lookup: &Lookup, width: usize, origin: usize) -> Distances {
    let mut distances = vec![NONE; pixels.len()];
    let mut parents = vec![NONE; pixels.len()];
    let mut queue = Vec::with_capacity(pixels.len());
    distances[origin] = 0;
    queue.push(origin);
    let (mut farthest, mut head) = (origin, 0);
    while head < queue.len() {
        let current = queue[head];
        head += 1;
        if distances[current] > distances[farthest] { farthest = current; }
        let (x, y) = (pixels[current] as usize % width - lookup.left, pixels[current] as usize / width - lookup.top);
        for next_y in y.saturating_sub(1)..(y + 2).min(lookup.rows) {
            for next_x in x.saturating_sub(1)..(x + 2).min(lookup.columns) {
                let next = lookup.cells[next_y * lookup.columns + next_x];
                if next == NONE || distances[next as usize] != NONE { continue; }
                distances[next as usize] = distances[current] + 1;
                parents[next as usize] = current as u32;
                queue.push(next as usize);
            }
        }
    }
    Distances { distances, parents, farthest }
}

struct ComponentShape { centerline: Vec<Point>, widths: Vec<f64>, length: f64, width: f64 }

/// Length, width and centreline of a component, measured along its longest
/// internal path, so curved hairs and diagonal scratches measure as well as
/// straight horizontal ones.
fn measure_shape(pixels: &[u32], width: usize, scratch: &mut Vec<u32>) -> ComponentShape {
    let place = |pixel: u32| (pixel as usize % width, pixel as usize / width);
    if pixels.len() == 1 {
        let (x, y) = place(pixels[0]);
        return ComponentShape { centerline: vec![Point { x: x as f64, y: y as f64 }], widths: vec![1.0], length: 1.0, width: 1.0 };
    }
    let (mut left, mut right, mut top, mut bottom) = (usize::MAX, 0, usize::MAX, 0);
    for &pixel in pixels {
        let (x, y) = place(pixel);
        (left, right, top, bottom) = (left.min(x), right.max(x), top.min(y), bottom.max(y));
    }
    let (columns, rows) = (right - left + 1, bottom - top + 1);
    scratch.clear();
    scratch.resize(columns * rows, NONE);
    for (index, &pixel) in pixels.iter().enumerate() {
        let (x, y) = place(pixel);
        scratch[(y - top) * columns + x - left] = index as u32;
    }
    let lookup = Lookup { cells: scratch, left, top, columns, rows };
    let first = geodesic_distances(pixels, &lookup, width, 0).farthest;
    let Distances { distances, parents, farthest } = geodesic_distances(pixels, &lookup, width, first);
    let max_distance = distances[farthest] as usize;

    let mut path_length = 0.0;
    let mut current = farthest;
    while parents[current] != NONE {
        let (from, to) = (place(pixels[current]), place(pixels[parents[current] as usize]));
        path_length += hypot(from.0 as f64 - to.0 as f64, from.1 as f64 - to.1 as f64);
        current = parents[current] as usize;
    }
    let length = (path_length + 1.0).max(1.0);
    let component_width = pixels.len() as f64 / length;
    let step_length = if max_distance > 0 { path_length / max_distance as f64 } else { 1.0 };

    let bin_size = round(component_width * 1.5).max(2.0) as usize;
    let bin_count = max_distance / bin_size + 1;
    let mut bins = vec![(0f64, 0f64, 0f64); bin_count];
    for (&pixel, &distance) in pixels.iter().zip(&distances) {
        if distance == NONE { continue; }
        let (x, y) = place(pixel);
        let bin = &mut bins[(distance as usize / bin_size).min(bin_count - 1)];
        *bin = (bin.0 + x as f64, bin.1 + y as f64, bin.2 + 1.0);
    }
    let (mut centerline, mut widths) = (Vec::with_capacity(bin_count), Vec::with_capacity(bin_count));
    for (index, &(x, y, count)) in bins.iter().enumerate() {
        if count == 0.0 { continue; }
        centerline.push(Point { x: x / count, y: y / count });
        let span = bin_size.min(max_distance + 1 - index * bin_size).max(1) as f64 * step_length;
        widths.push(count / span);
    }
    // From top left to bottom right, whichever end the search started from.
    let (first, last) = (centerline[0], centerline[centerline.len() - 1]);
    if first.x + first.y > last.x + last.y {
        centerline.reverse();
        widths.reverse();
    }
    ComponentShape { centerline, widths, length, width: component_width }
}

fn distance_to_segment(point: Point, start: Point, end: Point) -> f64 {
    let (dx, dy) = (end.x - start.x, end.y - start.y);
    if dx == 0.0 && dy == 0.0 { return hypot(point.x - start.x, point.y - start.y); }
    let t = (((point.x - start.x) * dx + (point.y - start.y) * dy) / (dx * dx + dy * dy)).clamp(0.0, 1.0);
    hypot(point.x - (start.x + dx * t), point.y - (start.y + dy * t))
}

fn color(value: [u8; 3]) -> Triple { value.map(|v| v as f64 / 255.0) }
fn chroma(color: &Triple) -> f64 { most(color) - least(color) }

/// Just outside a component: the median colour is the background it sits on. The
/// share of pixels that stand out themselves tells one grain of a busy texture.
/// `spread` is the range of the middle half of the luminance.
struct Surroundings { background: Triple, busy: f64, spread: f64 }

struct Detection<'a> { picture: &'a Picture, activity: &'a [u8], scale: f64, max_radius: f64, sensitivity: f64, mode: Mode }

struct Scored { mark: Mark, score: f64 }

impl Detection<'_> {
    fn surroundings(&self, points: impl Iterator<Item = Point>) -> Surroundings {
        let (width, height) = (self.picture.width as f64, self.picture.height as f64);
        let mut channels = [Vec::new(), Vec::new(), Vec::new()];
        let (mut lumas, mut busy) = (Vec::new(), 0.0);
        for point in points {
            let (x, y) = (round(point.x), round(point.y));
            if x < 0.0 || y < 0.0 || x >= width || y >= height { continue; }
            let pixel = y as usize * self.picture.width + x as usize;
            let [red, green, blue] = color(self.picture.data[pixel]);
            channels[0].push(red);
            channels[1].push(green);
            channels[2].push(blue);
            lumas.push(red * LUMA[0] + green * LUMA[1] + blue * LUMA[2]);
            if self.activity[pixel] != 0 { busy += 1.0; }
        }
        let count = lumas.len();
        Surroundings {
            background: channels.map(|mut values| upper_quantile(&mut values, 0.5)),
            busy: if count > 0 { busy / count as f64 } else { 1.0 },
            spread: upper_quantile(&mut lumas, 0.75) - upper_quantile(&mut lumas, 0.25),
        }
    }

    fn mean_color(&self, component: &Component, signal: &[f32]) -> Triple {
        let (mut total, mut count) = ([0f64; 3], 0.0);
        for &pixel in &component.pixels {
            // Its faint rim is mostly background.
            if (signal[pixel as usize] as f64) < component.peak * 0.5 { continue; }
            let color = color(self.picture.data[pixel as usize]);
            for c in 0..3 { total[c] += color[c]; }
            count += 1.0;
        }
        total.map(|value| value / f64::max(1.0, count))
    }

    fn classify(&self, component: &Component, signal: &[f32], noise: &Noise, allow_spots: bool, scratch: &mut Vec<u32>) -> Option<Scored> {
        let (width, height) = (self.picture.width as f64, self.picture.height as f64);
        let Detection { scale, max_radius, sensitivity, .. } = *self;
        let Component { pixels, peak, total } = component;
        let peak = *peak;
        let area = pixels.len() as f64;
        let shape = measure_shape(pixels, self.picture.width, scratch);
        let elongation = shape.length / shape.width.max(1.0);
        let diagonal = hypot(width * scale, height * scale);

        let (mut weighted_x, mut weighted_y) = (0.0, 0.0);
        for &pixel in pixels {
            let value = signal[pixel as usize] as f64;
            weighted_x += (pixel as usize % self.picture.width) as f64 * value;
            weighted_y += (pixel as usize / self.picture.width) as f64 * value;
        }
        let (cx, cy) = (weighted_x / total, weighted_y / total);
        let level = noise.at(cx, cy).max(1e-4);
        let contrast = total / area;
        let core = self.mean_color(component, signal);

        if shape.length <= max_radius * 2.5 + 2.0 && (elongation < 4.5 || shape.length < max_radius * 1.5) {
            if !allow_spots || self.mode == Mode::Scratches { return None; }
            let above = |share: f64| pixels.iter().filter(|pixel| signal[**pixel as usize] as f64 >= peak * share).count() as f64;
            let core_count = above(0.5);
            // A lone pixel needs to stand far above the grain; a broad plateau of
            // many pixels is convincing at a lower contrast.
            let size_factor = pow(4.0 / core_count, 0.25).clamp(0.65, 1.6);
            if peak / level < lerp(4.0, 2.6, sensitivity) * size_factor { return None; }
            // Dust is opaque or close to it, so its profile has a flat top. A
            // lens-soft highlight peaks and falls away like a bell.
            if core_count >= 7.0 && above(0.8) / core_count < lerp(0.45, 0.3, sensitivity) / SLACK { return None; }
            let radius = (above(0.25) / PI).sqrt().max(0.5).max(shape.length * 0.375);
            let ring = [radius + 2.0, radius + 3.5, radius * 2.0 + 5.0].into_iter().flat_map(|ring| {
                let count = round(ring * 4.0).max(12.0) as usize;
                (0..count).map(move |index| {
                    let angle = (index as f64 / count as f64) * PI * 2.0;
                    Point { x: cx + cos(angle) * ring, y: cy + sin(angle) * ring }
                })
            });
            let around = self.surroundings(ring);
            if around.busy > lerp(0.12, 0.3, sensitivity) * SLACK { return None; }
            if around.spread > peak * lerp(0.3, 0.45, sensitivity) * SLACK { return None; }
            if chroma(&core) > chroma(&around.background) + lerp(0.05, 0.12, sensitivity) { return None; }
            let radius = (radius * 1.6 + 1.0).min(max_radius * 1.6).max(1.5) * scale;
            return Some(Scored {
                mark: Mark::Spot { cx: ((cx + 0.5) / width).clamp(0.0, 1.0), cy: ((cy + 0.5) / height).clamp(0.0, 1.0), radius: (radius / diagonal).clamp(0.0, 1.0) },
                score: (contrast / level) * area.sqrt(),
            });
        }

        if self.mode == Mode::Spots { return None; }
        let centerline = &shape.centerline;
        if elongation < 4.5 || shape.length < f64::max(12.0, max_radius * 2.5) || shape.width > f64::max(2.6, max_radius * 0.9) || centerline.len() < 2 { return None; }
        // Scratches are judged on their mean, not their peak: a run of grain touching
        // end to end has the odd strong pixel but a weak average.
        let relief = (24.0 / shape.length).sqrt().clamp(0.6, 1.0);
        if contrast / level < lerp(3.6, 2.2, sensitivity) * relief { return None; }
        let offset = shape.width / 2.0 + 3.0;
        let sides = (0..centerline.len()).flat_map(|index| {
            let (own, previous, next) = (centerline[index], centerline[index.saturating_sub(1)], centerline[(index + 1).min(centerline.len() - 1)]);
            let (dx, dy) = (next.x - previous.x, next.y - previous.y);
            let length = hypot(dx, dy);
            let length = if length == 0.0 { 1.0 } else { length };
            let (nx, ny) = (-dy / length, dx / length);
            [offset, offset + 2.0].into_iter().flat_map(move |offset| [
                Point { x: own.x + nx * offset, y: own.y + ny * offset },
                Point { x: own.x - nx * offset, y: own.y - ny * offset },
            ])
        });
        let around = self.surroundings(sides);
        if around.busy > lerp(0.3, 0.45, sensitivity) { return None; }
        // Scratches in the emulsion can take on colour, so lines get more slack.
        if chroma(&core) > chroma(&around.background) + lerp(0.12, 0.22, sensitivity) { return None; }
        let ends = (centerline[0], centerline[centerline.len() - 1]);
        let bend = || centerline.iter().fold(0f64, |bend, point| bend.max(distance_to_segment(*point, ends.0, ends.1)));
        // A dark line is only taken when it is straight, as transport scratches
        // are; that keeps branches and wires in the picture.
        if !allow_spots && bend() > f64::max(1.5, shape.length * 0.02) { return None; }
        // Along the frame's edge it is usually the holder or the rebate.
        let margin = f64::max(3.0, width.min(height) * 0.012);
        let near_border = centerline.iter().filter(|p| p.x < margin || p.y < margin || p.x > width - 1.0 - margin || p.y > height - 1.0 - margin).count();
        if near_border as f64 / centerline.len() as f64 > 0.5 { return None; }

        let kept: Vec<usize> = if centerline.len() <= MAX_PATH_POINTS { (0..centerline.len()).collect() } else {
            let step = (centerline.len() - 1) as f64 / (MAX_PATH_POINTS - 1) as f64;
            (0..MAX_PATH_POINTS).map(|index| round(index as f64 * step) as usize).collect()
        };
        let radius = (shape.width * 0.75 + 0.75).min(max_radius).max(1.2) * scale;
        Some(Scored {
            mark: Mark::Path {
                points: kept.iter().map(|&index| Point {
                    x: ((centerline[index].x + 0.5) / width).clamp(0.0, 1.0),
                    y: ((centerline[index].y + 0.5) / height).clamp(0.0, 1.0),
                }).collect(),
                radius: (radius / diagonal).clamp(0.0, 1.0),
                width_along_path: kept.iter().map(|&index| (shape.widths[index] * scale) / diagonal).collect(),
            },
            score: (contrast / level) * area.sqrt() * 1.5,
        })
    }
}

/// Strongest first, once per place. Compared in a square space, where sizes and
/// positions have the same unit.
fn dedupe(mut marks: Vec<Scored>, aspect: Point) -> Vec<Mark> {
    marks.sort_by(|a, b| b.score.partial_cmp(&a.score).expect("no NaN"));
    let square = |x: f64, y: f64| Point { x: x * aspect.x, y: y * aspect.y };
    let near_path = |points: &[Point], center: Point| {
        let points: Vec<Point> = points.iter().map(|point| square(point.x, point.y)).collect();
        points.windows(2).fold(f64::INFINITY, |best, pair| best.min(distance_to_segment(center, pair[0], pair[1])))
    };
    let mut kept: Vec<Mark> = Vec::new();
    let (mut spots, mut paths) = (0, 0);
    for Scored { mark, .. } in marks {
        let is_path = matches!(mark, Mark::Path { .. });
        if if is_path { paths >= MAX_AUTO_PATHS } else { spots >= MAX_AUTO_SPOTS } { continue; }
        let duplicate = kept.iter().any(|existing| match (&mark, existing) {
            (Mark::Spot { cx, cy, radius }, Mark::Spot { cx: x, cy: y, radius: other }) => {
                let (a, b) = (square(*cx, *cy), square(*x, *y));
                hypot(a.x - b.x, a.y - b.y) < other.max(*radius) * 0.8
            }
            (Mark::Spot { cx, cy, radius }, Mark::Path { points, radius: other, .. })
            | (Mark::Path { points, radius: other, .. }, Mark::Spot { cx, cy, radius }) => near_path(points, square(*cx, *cy)) < other.max(*radius) * 0.9,
            _ => false,
        });
        if duplicate { continue; }
        if is_path { paths += 1; } else { spots += 1; }
        kept.push(mark);
    }
    kept
}

/// Proposes marks. Generous about their surroundings, which are measured on the
/// full-size scan afterwards.
fn detect(picture: Picture, sensitivity: f64, max_radius: f64, mode: Mode) -> Vec<Mark> {
    let halved = (picture.width * picture.height) as f64 / 1_000_000.0 > 10.0 && picture.width >= 2 && picture.height >= 2;
    let (picture, max_radius, scale) = if halved { (halve(&picture), f64::max(1.0, max_radius / 2.0), 2.0) } else { (picture, max_radius, 1.0) };
    let (width, height) = (picture.width, picture.height);
    let sensitivity = sensitivity.clamp(0.0, 100.0) / 100.0;
    let luminance: Vec<f32> = picture.data.par_iter().with_min_len(1 << 16)
        .map(|[r, g, b]| ((*r as f64 * LUMA[0] + *g as f64 * LUMA[1] + *b as f64 * LUMA[2]) / 255.0) as f32).collect();
    let radius = max_radius.ceil() as usize + 1;
    let high = lerp(3.2, 2.6, sensitivity);
    let stage = |bright: bool| {
        let signal = top_hat(&luminance, width, height, radius, bright);
        let noise = Noise::measure(&signal, width, height, (radius * 4).max(16));
        let mask = hysteresis_mask(&signal, &noise, width, [high, high * 0.5], [lerp(0.05, 0.025, sensitivity), lerp(0.025, 0.012, sensitivity)]);
        (signal, noise, mask)
    };
    let (bright, dark) = join(|| stage(true), || stage(false));
    // Small structure of either kind counts as texture: the dark gaps between lit
    // windows sit in a field of bright ones.
    let activity: Vec<u8> = bright.2.par_iter().zip(&dark.2).with_min_len(1 << 16).map(|(a, b)| a | b).collect();
    let detection = Detection { picture: &picture, activity: &activity, scale, max_radius, sensitivity, mode };
    let classify = |(signal, noise, mask): (Vec<f32>, Noise, Vec<u8>), allow_spots: bool| -> Vec<Scored> {
        collect_components(mask, &signal, width, height).par_iter()
            .map_init(Vec::new, |scratch, component| detection.classify(component, &signal, &noise, allow_spots, scratch))
            .collect::<Vec<_>>().into_iter().flatten().collect()
    };
    // Dark lines are looked for too, but never dark spots.
    let (mut marks, lines) = join(|| classify(bright, true), || if mode == Mode::Spots { Vec::new() } else { classify(dark, false) });
    marks.extend(lines);
    let diagonal = hypot(width as f64, height as f64);
    dedupe(marks, Point { x: width as f64 / diagonal, y: height as f64 / diagonal })
}

// -------------------------------------------------------------------- Evidence

const DETECTION_MAX_DIMENSION: f64 = 3072.0;
/// `max_radius` is in pixels of a picture this large.
const RADIUS_REFERENCE_DIMENSION: f64 = 2048.0;
const NEGATIVE_DENSITY_RANGE: f64 = 1.8;
const SLIDE_DENSITY_RANGE: f64 = 3.0;
/// The same at every level, so that high repairs exactly what normal repairs.
const PROPOSAL_SENSITIVITY: f64 = 75.0;
const TEXTURE_BLOCK: usize = 6;

/// Density above the film base as an 8-bit picture, averaged over `reduction`
/// pixels.
fn density_picture<T: Sample>(source: &Source<T>, options: &Request, reduction: usize) -> Picture {
    let bounds = options.bounds;
    let (base, range) = if options.is_slide { ([0.0; 3], SLIDE_DENSITY_RANGE) } else { (source.base, NEGATIVE_DENSITY_RANGE) };
    let (width, height) = ((bounds.width / reduction).max(1), (bounds.height / reduction).max(1));
    let count = (reduction * reduction) as f64;
    let mut data = vec![[0u8; 3]; width * height];
    data.par_chunks_mut(width).enumerate().for_each(|(y, row)| {
        for (x, output) in row.iter_mut().enumerate() {
            let mut sum = [0f64; 3];
            for dy in 0..reduction {
                for dx in 0..reduction {
                    let density = source.densities(bounds.x + x * reduction + dx, bounds.y + y * reduction + dy);
                    for c in 0..3 { sum[c] += density[c]; }
                }
            }
            // A little room below the base keeps its grain from being cut off.
            *output = [0, 1, 2].map(|c| ((255.0 * (sum[c] / count - base[c] + 0.15)) / range).clamp(0.0, 255.0).round_ties_even() as u8);
        }
    });
    Picture { width, height, data }
}

fn propose<T: Sample>(source: &Source<T>, options: &Request) -> Vec<Mark> {
    let bounds = options.bounds;
    let source_max = source.width.max(source.height) as f64;
    let reduction = round(source_max / DETECTION_MAX_DIMENSION).max(1.0);
    let picture = density_picture(source, options, reduction as usize);
    let radius = options.max_radius * (source_max / reduction / RADIUS_REFERENCE_DIMENSION.min(source_max));
    let (span_x, span_y) = (picture.width as f64 * reduction, picture.height as f64 * reduction);
    let scale = hypot(span_x, span_y) / source.diagonal();
    let place = |x: f64, y: f64| Point { x: (bounds.x as f64 + x * span_x) / source.width as f64, y: (bounds.y as f64 + y * span_y) / source.height as f64 };
    detect(picture, PROPOSAL_SENSITIVITY, radius, options.mode).into_iter().map(|mark| match mark {
        Mark::Spot { cx, cy, radius } => { let at = place(cx, cy); Mark::Spot { cx: at.x, cy: at.y, radius: radius * scale } }
        Mark::Path { points, radius, width_along_path } => Mark::Path {
            points: points.iter().map(|point| place(point.x, point.y)).collect(),
            radius: radius * scale,
            width_along_path: width_along_path.iter().map(|value| value * scale).collect(),
        },
    }).collect()
}

fn measure_spot<T: Sample>(source: &Source<T>, cx: f64, cy: f64, radius: f64) -> SpotEvidence {
    let (width, height) = (source.width as f64, source.height as f64);
    let radius = radius * source.diagonal();
    let (cx, cy) = (cx * width, cy * height);
    let reach = (radius * 3.0 + 24.0).ceil();
    let mut inside = [Vec::new(), Vec::new(), Vec::new()];
    let mut ring = [Vec::new(), Vec::new(), Vec::new()];
    let (mut ring_mean, mut wide, mut slope) = (Vec::new(), Vec::new(), 0f64);
    let from = |centre: f64, limit: f64| (centre - reach).floor().max(limit) as usize;
    let upto = |start: usize, limit: f64| (start..).take_while(move |v| (*v as f64) < limit);
    for y in upto(from(cy, 1.0), (height - 1.0).min(cy + reach)) {
        for x in upto(from(cx, 1.0), (width - 1.0).min(cx + reach)) {
            let distance = hypot(x as f64 - cx, y as f64 - cy);
            if distance > reach { continue; }
            if distance <= radius {
                let densities = source.densities(x, y);
                for c in 0..3 { inside[c].push(densities[c]); }
                slope = slope.max((source.mean(x + 1, y) - source.mean(x - 1, y)).abs()).max((source.mean(x, y + 1) - source.mean(x, y - 1)).abs());
            } else if distance <= radius * 1.5 + 6.0 {
                let densities = source.densities(x, y);
                for c in 0..3 { ring[c].push(densities[c]); }
                ring_mean.push(source.mean(x, y));
            }
            if distance > radius * 1.3 + 2.0 { wide.push(source.mean(x, y)); }
        }
    }
    let mut blocks = Vec::new();
    let half = TEXTURE_BLOCK as f64 / 2.0;
    for y in (from(cy, 0.0)..).step_by(TEXTURE_BLOCK).take_while(|y| (y + TEXTURE_BLOCK) as f64 <= height.min(cy + reach)) {
        for x in (from(cx, 0.0)..).step_by(TEXTURE_BLOCK).take_while(|x| (x + TEXTURE_BLOCK) as f64 <= width.min(cx + reach)) {
            let distance = hypot(x as f64 + half - cx, y as f64 + half - cy);
            if distance > reach || distance < radius * 1.3 + 2.0 + half * 1.5 { continue; }
            let mut sum = 0.0;
            for row in 0..TEXTURE_BLOCK { for column in 0..TEXTURE_BLOCK { sum += source.mean(x + column, y + row); } }
            blocks.push(sum / (TEXTURE_BLOCK * TEXTURE_BLOCK) as f64);
        }
    }
    let added = [0, 1, 2].map(|c| quantile(&mut inside[c], 0.97) - quantile(&mut ring[c], 0.5));
    let signal = middle(&added);
    let share = 1.0 / signal.max(1e-3);
    let span = |values: &mut Vec<f64>, high: f64, low: f64| (quantile(values, high) - quantile(values, low)) * share;
    SpotEvidence {
        signal,
        colour: (most(&added) - least(&added)) * share,
        surroundings: span(&mut wide, 0.99, 0.5),
        uneven: span(&mut wide, 0.9, 0.1),
        rough: span(&mut ring_mean, 0.9, 0.1),
        texture: span(&mut blocks, 0.95, 0.05),
        sharpness: slope * share,
    }
}

fn mean_of(samples: &[Option<Triple>]) -> Triple {
    let count = samples.iter().flatten().count().max(1) as f64;
    [0, 1, 2].map(|c| samples.iter().flatten().fold(0.0, |sum, sample| sum + sample[c]) / count)
}

fn measure_line<T: Sample>(source: &Source<T>, points: &[Point], radius: f64) -> LineEvidence {
    let (width, height) = (source.width as f64, source.height as f64);
    let diagonal = source.diagonal();
    let points: Vec<Point> = points.iter().map(|point| Point { x: point.x * width, y: point.y * height }).collect();
    let read = |x: f64, y: f64| {
        let (x, y) = (round(x), round(y));
        (x >= 0.0 && y >= 0.0 && x < width && y < height).then(|| source.densities(x as usize, y as usize))
    };
    let side = (radius * diagonal * 1.6).max(4.0);
    struct Row { added: Triple, left: f64, right: f64, slope: f64 }
    let mut rows: Vec<Row> = Vec::new();
    let mut length = 0.0;
    for pair in points.windows(2) {
        let (from, to) = (pair[0], pair[1]);
        let part = hypot(to.x - from.x, to.y - from.y);
        length += part;
        if part == 0.0 { continue; }
        let (nx, ny) = (-(to.y - from.y) / part, (to.x - from.x) / part);
        let mut step = 0.0;
        while step < part {
            let (x, y) = (from.x + ((to.x - from.x) * step) / part, from.y + ((to.y - from.y) * step) / part);
            let strip = |offset: f64| mean_of(&[-1.0, 0.0, 1.0].map(|along| read(x + nx * offset + ny * along, y + ny * offset - nx * along)));
            let left = mean_of(&[Some(strip(-side)), Some(strip(-side - 2.0))]);
            let right = mean_of(&[Some(strip(side)), Some(strip(side + 2.0))]);
            let around = [0, 1, 2].map(|c| (left[c] + right[c]) / 2.0);
            // The centreline is only good to a pixel or two.
            let reach = (side / 1.6).ceil().max(3.0) as i64;
            let across: Vec<Triple> = (-reach..=reach).map(|offset| { let strip = strip(offset as f64); [0, 1, 2].map(|c| strip[c] - around[c]) }).collect();
            let strongest = across.iter().copied().reduce(|best, next| if middle(&next).abs() > middle(&best).abs() { next } else { best }).expect("never empty");
            let profile: Vec<f64> = across.iter().map(middle).collect();
            let slope = profile.windows(3).fold(0f64, |steepest, part| steepest.max((part[2] - part[0]).abs()));
            rows.push(Row { added: strongest, left: middle(&left), right: middle(&right), slope });
            step += 3.0;
        }
    }
    let (start, end) = (points[0], points[points.len() - 1]);
    let chord = hypot(end.x - start.x, end.y - start.y);
    let bend = points.iter().map(|point| if chord < 1.0 { hypot(point.x - start.x, point.y - start.y) } else {
        ((end.x - start.x) * (point.y - start.y) - (end.y - start.y) * (point.x - start.x)).abs() / chord
    }).fold(f64::NEG_INFINITY, f64::max);
    let middle_of = |value: &dyn Fn(&Row) -> f64| quantile(&mut rows.iter().map(value).collect::<Vec<_>>(), 0.5);
    let signal = middle_of(&|row| middle(&row.added));
    let size = signal.abs().max(1e-3);
    let sign = if signal == 0.0 { 0.0 } else { signal.signum() };
    let mut surroundings: Vec<f64> = rows.iter().flat_map(|row| [row.left, row.right]).collect();
    LineEvidence {
        signal,
        coverage: rows.iter().filter(|row| middle(&row.added) * sign > size * 0.5).count() as f64 / rows.len().max(1) as f64,
        colour: middle_of(&|row| (most(&row.added) - least(&row.added)) / size),
        imbalance: middle_of(&|row| (row.left - row.right).abs() / size),
        rough: (quantile(&mut surroundings, 0.9) - quantile(&mut surroundings, 0.1)) / size,
        sharpness: middle_of(&|row| row.slope / size),
        length: length / diagonal,
        bend: bend / f64::max(length, 1.0),
    }
}

// Dust away from the plane of focus, often on the sensor or the light, is larger
// and soft. Its edge says nothing then, so it counts only as a lone, neutral
// spot on even ground such as a sky, where nothing else looks like it. Sizes are
// in blocks of about 1/1500 of the scan, which average the grain away.
const SOFT_GRID: f64 = 1500.0;
const SOFT_MAX_DIAMETER: f64 = 8.0;
const SOFT_MIN_SIGNAL: f64 = 0.035;
/// Denser than this it would be a light, the moon or a detail of the picture.
const SOFT_MAX_SIGNAL: f64 = 0.2;
/// Times the spread of the averaged grain.
const SOFT_MIN_CONTRAST: f64 = 5.0;
const SOFT_MAX_GRAIN: f64 = 0.013;
/// Density from the middle to the rim. A sky changes slowly; more is an edge.
const SOFT_MAX_SLOPE: f64 = 0.03;
const SOFT_REACH: usize = 25;
const SOFT_CLEARANCE: f64 = 9.0;
/// Lamps shine in dark places, which are nearly clear on a negative.
const SOFT_MIN_GROUND: f64 = 0.15;

struct SoftSearch<'a, T> {
    source: &'a Source<'a, T>, options: &'a Request, block: usize, width: usize, height: usize,
    layers: Vec<[f32; 3]>, grey: Vec<f32>, base: f64, max_diameter: f64,
    /// Offsets within reach, row by row, with their distance.
    around: Vec<(f64, f64, f64)>,
}

impl<T: Sample> SoftSearch<'_, T> {
    fn smooth(layers: &[[f32; 3]], width: usize, x: usize, y: usize, channel: usize) -> f64 {
        let mut sum = 0.0;
        for row in y - 1..=y + 1 { for column in x - 1..=x + 1 { sum += layers[row * width + column][channel] as f64; } }
        sum / 9.0
    }

    /// Everything joined to a cell above a height: diameter and farthest cell.
    fn shape_above(&self, x: usize, y: usize, level: f64, limit: f64) -> (f64, f64) {
        let mut joined = vec![y * self.width + x];
        let (mut farthest, mut head) = (0f64, 0);
        while head < joined.len() {
            let cell = joined[head];
            head += 1;
            farthest = farthest.max(hypot((cell % self.width) as f64 - x as f64, (cell / self.width) as f64 - y as f64));
            if farthest > SOFT_CLEARANCE { break; }
            for next in [cell - 1, cell + 1, cell - self.width, cell + self.width] {
                if self.grey[next] as f64 - level > limit && !joined.contains(&next) { joined.push(next); }
            }
        }
        (2.0 * (joined.len() as f64 / PI).sqrt(), farthest)
    }

    fn look(&self, x: usize, y: usize) -> Option<Spot> {
        let SoftSearch { width, grey, .. } = self;
        let at = y * width + x;
        let value = |cell: usize| grey[cell] as f64;
        let top = value(at);
        // Cheap first look: lighter on all four sides, and the densest nearby.
        let floor = top - SOFT_MIN_SIGNAL * 0.6;
        if value(at - 12) > floor || value(at + 12) > floor || value(at - 12 * width) > floor || value(at + 12 * width) > floor { return None; }
        for row in y - 4..=y + 4 { if grey[row * width + x - 4..=row * width + x + 4].iter().any(|other| *other as f64 > top) { return None; } }

        let values: Vec<f64> = self.around.iter().map(|(row, column, _)| value((y as f64 + row) as usize * width + (x as f64 + column) as usize)).collect();
        // A sky gets lighter towards the horizon. Take that slope out first, or it
        // passes for uneven ground.
        let (mut slope_x, mut slope_y, mut weight) = (0.0, 0.0, 0.0);
        for ((row, column, distance), value) in self.around.iter().zip(&values) {
            if *distance <= SOFT_CLEARANCE { continue; }
            slope_x += value * column;
            slope_y += value * row;
            weight += column * column;
        }
        if (hypot(slope_x, slope_y) / weight) * SOFT_REACH as f64 > SOFT_MAX_SLOPE { return None; }
        let mut ground = Vec::with_capacity(values.len());
        let mut lightest = f64::INFINITY;
        for ((row, column, distance), value) in self.around.iter().zip(&values) {
            let flat = value - (slope_x * column + slope_y * row) / weight;
            if *distance > SOFT_CLEARANCE { ground.push(flat); } else { lightest = lightest.min(flat); }
        }
        let level = quantile(&mut ground, 0.5);
        let signal = top - level;
        if !(SOFT_MIN_SIGNAL..=SOFT_MAX_SIGNAL).contains(&signal) { return None; }
        if !self.options.is_slide && level - self.base < SOFT_MIN_GROUND { return None; }
        let grain = (quantile(&mut ground, 0.84) - quantile(&mut ground, 0.16)) / 2.0;
        // Even ground is grain and nothing else: little of it, and no more outliers
        // than chance gives. A few blocks may be other dust.
        if grain > SOFT_MAX_GRAIN || signal < grain * SOFT_MIN_CONTRAST
            || quantile(&mut ground, 0.98) - level > grain * 2.9 || level - quantile(&mut ground, 0.01) > grain * 2.8
            || level - quantile(&mut ground, 0.003) > grain * 3.5 { return None; }
        // Dust only adds density. Something lighter right beside it is a crack or
        // an edge in the picture.
        if level - lightest > grain * 3.8 { return None; }

        let (diameter, farthest) = self.shape_above(x, y, level, signal / 2.0);
        // Long shapes are hairs or details, which `measure_line` looks at. A hair can
        // be brighter in one place, so its fainter rest counts too.
        let whole = self.shape_above(x, y, level, (signal * 0.3).max(grain * 2.5));
        if diameter > self.max_diameter || farthest > diameter * 0.85 || whole.1 > whole.0 * 0.95 { return None; }

        let added = [0, 1, 2].map(|channel| {
            let mut around = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15].map(|index| {
                let angle = (index as f64 * PI) / 8.0;
                let (x, y) = (round(x as f64 + cos(angle) * SOFT_CLEARANCE), round(y as f64 + sin(angle) * SOFT_CLEARANCE));
                Self::smooth(&self.layers, *width, x as usize, y as usize, channel)
            });
            Self::smooth(&self.layers, *width, x, y, channel) - quantile(&mut around, 0.5)
        });
        if most(&added) - least(&added) > middle(&added) * 0.5 + grain * 2.0 { return None; }
        let block = self.block as f64;
        Some(Spot {
            cx: (self.options.bounds.x as f64 + (x as f64 + 0.5) * block) / self.source.width as f64,
            cy: (self.options.bounds.y as f64 + (y as f64 + 0.5) * block) / self.source.height as f64,
            // Out to where the soft edge has faded into the grain.
            radius: ((farthest.max(diameter / 2.0) * 1.6 + 1.0) * block) / self.source.diagonal(),
        })
    }
}

fn find_soft_spots<T: Sample>(source: &Source<T>, options: &Request) -> Vec<Spot> {
    let bounds = options.bounds;
    let source_max = source.width.max(source.height) as f64;
    let block = round(source_max / SOFT_GRID).max(1.0) as usize;
    let (width, height) = (bounds.width / block, bounds.height / block);
    if width <= SOFT_REACH * 2 || height <= SOFT_REACH * 2 { return Vec::new(); }
    let count = (block * block) as f64;
    let layers: Vec<[f32; 3]> = (0..width * height).into_par_iter().with_min_len(width).map(|cell| {
        let (left, top) = (bounds.x + cell % width * block, bounds.y + cell / width * block);
        let mut sum = [0f64; 3];
        for y in top..top + block { for x in left..left + block {
            let density = source.densities(x, y);
            for c in 0..3 { sum[c] += density[c]; }
        } }
        sum.map(|sum| (sum / count) as f32)
    }).collect();
    let mut grey = vec![0f32; width * height];
    grey.par_chunks_mut(width).enumerate().for_each(|(y, row)| {
        if y == 0 || y == height - 1 { return; }
        for (x, value) in row.iter_mut().enumerate().take(width - 1).skip(1) {
            let [r, g, b] = [0, 1, 2].map(|c| SoftSearch::<T>::smooth(&layers, width, x, y, c));
            *value = ((r + g + b) / 3.0) as f32;
        }
    });
    let reach = SOFT_REACH as i64;
    let around = (-reach..=reach).flat_map(|row| (-reach..=reach).map(move |column| (row as f64, column as f64, hypot(row as f64, column as f64))))
        .filter(|(_, _, distance)| *distance <= SOFT_REACH as f64).collect();
    let search = SoftSearch {
        source, options, block, width, height, layers, grey, around, base: middle(&source.base),
        max_diameter: SOFT_MAX_DIAMETER.min((2.0 * options.max_radius * source_max) / RADIUS_REFERENCE_DIMENSION.min(source_max) / block as f64),
    };
    let edge = SOFT_REACH + 1;
    (edge..search.height.saturating_sub(edge)).into_par_iter()
        .flat_map_iter(|y| { let search = &search; (edge..search.width.saturating_sub(edge)).filter_map(move |x| search.look(x, y)) }).collect()
}

/// `report` gets the current step and how far it all is.
pub fn find<T: Sample>(source: &Source<T>, options: &Request, report: &(dyn Fn(&str, f64) + Sync)) -> Result<Findings, CoreError> {
    let Bounds { x, y, width, height } = options.bounds;
    let fits = |start: usize, size: usize, limit: usize| size >= 16 && start.checked_add(size).is_some_and(|end| end <= limit);
    if !fits(x, width, source.width) || !fits(y, height, source.height) || !options.max_radius.is_finite()
        || !(0.0..=1000.0).contains(&options.max_radius) {
        return Err(CoreError::BadDustRequest);
    }
    report("Searching the scan", 0.0);
    let (marks, soft) = join(|| propose(source, options), || if options.wants_soft() { find_soft_spots(source, options) } else { Vec::new() });
    let (total, step, done) = (marks.len(), marks.len().div_ceil(20).max(1), AtomicUsize::new(0));
    let proposals = marks.into_par_iter().map(|mark| {
        let index = done.fetch_add(1, Ordering::Relaxed);
        if index % step == 0 { report(&format!("Checking mark {} of {total}", index + 1), 0.5 + index as f64 / total as f64 * 0.5); }
        let evidence = match &mark {
            Mark::Spot { cx, cy, radius } => Evidence::Spot(measure_spot(source, *cx, *cy, *radius)),
            Mark::Path { points, radius, .. } => Evidence::Line(measure_line(source, points, *radius)),
        };
        Proposal { mark, evidence }
    }).collect();
    Ok(Findings { proposals, soft })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Channels;

    fn noise(count: usize) -> Vec<f32> {
        let mut state = 7u32;
        (0..count).map(|_| { state = state.wrapping_mul(1664525).wrapping_add(1013904223); (state >> 8) as f32 / 16777216.0 }).collect()
    }

    #[test]
    fn windows_hold_the_smallest_and_largest_values_up_to_the_borders() {
        for (width, height, radius) in [(37, 23, 3), (40, 30, 9), (11, 8, 9), (7, 50, 1)] {
            let source = noise(width * height);
            let (low, high) = (square_filter::<false>(&source, width, height, radius), square_filter::<true>(&source, width, height, radius));
            for y in 0..height { for x in 0..width {
                let window = || (y.saturating_sub(radius)..=(y + radius).min(height - 1))
                    .flat_map(|row| source[row * width + x.saturating_sub(radius)..=row * width + (x + radius).min(width - 1)].iter().copied());
                assert_eq!(low[y * width + x], window().fold(f32::INFINITY, f32::min));
                assert_eq!(high[y * width + x], window().fold(f32::NEG_INFINITY, f32::max));
            } }
        }
    }

    /// Even film with one dense speck.
    fn scan() -> Vec<u16> {
        let grain = noise(400 * 400);
        (0..400 * 400).flat_map(|at| {
            let speck = hypot((at % 400) as f64 - 200.0, (at / 400) as f64 - 150.0) < 4.0;
            [if speck { 12000 } else { 30000 + (grain[at] * 600.0) as u16 }; 3]
        }).collect()
    }
    fn request(bounds: Bounds) -> Request {
        Request { level: Level::Normal, film_base: None, is_slide: false, max_radius: 8.0, mode: Mode::Both, bounds, view: None, scanner_dust: Vec::new() }
    }

    #[test]
    fn a_speck_is_proposed_where_it_is_at_both_depths() {
        fn check<T: Sample>(data: &[T], channels: Channels) {
            let source = Source::new(Pixels::new(data, 400, 400, channels).unwrap(), Some(Code { r: 230.0, g: 230.0, b: 230.0 }));
            let found = find(&source, &request(Bounds { x: 40, y: 20, width: 300, height: 340 }), &|_, _| {}).unwrap();
            assert!(found.proposals.iter().any(|item| matches!(item.mark, Mark::Spot { cx, cy, .. } if hypot(cx * 400.0 - 200.0, cy * 400.0 - 150.0) < 2.0)));
        }
        let data = scan();
        check(&data, Channels::Rgb);
        check(&data.chunks(3).flat_map(|p| [(p[0] / 257) as u8, (p[1] / 257) as u8, (p[2] / 257) as u8, 255]).collect::<Vec<u8>>(), Channels::Rgba);
    }

    #[test]
    fn small_and_odd_pictures_are_safe() {
        for (width, height) in [(1, 1), (1, 9), (17, 17), (33, 21)] {
            let data = vec![100u8; width * height * 4];
            let source = Source::new(Pixels::new(&data, width, height, Channels::Rgba).unwrap(), None);
            let found = find(&source, &request(Bounds { x: 0, y: 0, width, height }), &|_, _| {});
            if width < 16 || height < 16 { assert_eq!(found.err(), Some(CoreError::BadDustRequest)); }
            else { assert!(found.unwrap().proposals.is_empty()); }
        }
    }

    #[test]
    fn impossible_requests_are_refused() {
        let data = scan();
        let source = Source::new(Pixels::new(&data, 400, 400, Channels::Rgb).unwrap(), None);
        let refused = |request: Request| find(&source, &request, &|_, _| {}).is_err();
        assert!(refused(request(Bounds { x: 200, y: 0, width: 300, height: 400 })));
        assert!(refused(request(Bounds { x: usize::MAX, y: 0, width: 300, height: 400 })));
        assert!(refused(request(Bounds { x: 0, y: 0, width: 0, height: 400 })));
        assert!(refused(Request { max_radius: 1e9, ..request(Bounds { x: 0, y: 0, width: 400, height: 400 }) }));
    }
}
