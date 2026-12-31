//! Finds clear film in a scan from evidence about the film itself, in optical
//! density. Clear film is smooth, nothing on the film is lighter, and it ends
//! in long straight edges against the denser picture or the holder. Bare light
//! (past the end of the strip, or through sprocket holes) has the same shape
//! but sits a distinct step lighter than the clear film beside it.
//!
//! What was found becomes an estimate in `Measure::estimate`, and for the app in
//! `src/utils/filmBaseFinder.ts`. Sums keep their order and rounding to `f32`
//! stays where it is, so that every computer gets the same numbers.

use crate::color::Transfer;
use crate::math::{pow, round};
use crate::parallel::*;
use crate::pixels::{Pixels, Sample};
use crate::recipe::{BaseEvidence, FilmBase};

/// Cells along the longer side.
const GRID_CELLS: usize = 250;
/// Per axis.
const SAMPLES_PER_CELL: usize = 8;
/// Most a density may vary inside a cell.
const SMOOTH: f64 = 0.06;
/// Density range that still counts as one tone.
const PLATEAU_TOLERANCE: f64 = 0.045;
/// A neighbour this much denser ends the strip.
const EDGE_STEP: f64 = 0.05;
/// Share of the film's length one straight edge must cover.
const MIN_EDGE: f64 = 0.65;
/// Stricter when bare light is involved.
const MIN_EDGE_BESIDE_LIGHT: f64 = 0.7;
/// Sideways drift per unit of length: 2 degrees.
const MAX_TILT: f64 = 0.035;
/// The film base absorbs at least this much.
const BARE_LIGHT_STEP: f64 = 0.12;
/// The blue of an orange film base reaches 0.95.
const BARE_LIGHT_MAX_STEP: f64 = 1.1;
/// Of the film area, lighter than clear film.
const MAX_LIGHTER_SHARE: f64 = 0.01;
const OPAQUE_ABOVE_LIGHTEST: f64 = 2.6;
/// The picture is at most this much denser than clear film.
const PICTURE_MAX_STEP: f64 = 1.8;
/// Of the scan, for a strip that is not the lightest tone.
const MAX_STRIP_WIDTH: f64 = 0.2;
/// Density of a channel at its clipping point.
const CLIPPED: f64 = 0.004;
/// No clear film in view: the lightest tone in the picture is the closest thing
/// to it, and always a little denser. Taken per channel, because the lightest
/// areas of the three layers need not coincide.
const LIGHTEST_SHARE: f64 = 0.002;

type Triple = [f64; 3];

/// `FilmBaseMeasure` in filmBaseFinder.ts. `edge` is the share of the film's
/// length covered by its best straight edge, `passed_over` the number of lighter
/// or equal strips that were rejected.
#[derive(Debug, PartialEq)]
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase", rename_all_fields = "camelCase", tag = "kind")]
pub enum Measure {
    ClearFilm { tone: Triple, edge: f64, touches_border: bool, passed_over: usize },
    Lightest { tone: Triple, trusted: bool },
}

impl Measure {
    /// The same as `toFilmBaseEstimate` in `filmBaseFinder.ts`.
    pub fn estimate(&self) -> FilmBase {
        let code = |density: f64| (round(Transfer::Srgb.encode(pow(10.0, -density)) * 25500.0) / 100.0).clamp(1.0, 255.0);
        match self {
            // From 0.7 at the weakest accepted edge to 1 for an unbroken one.
            Self::ClearFilm { tone, edge, touches_border, passed_over } => FilmBase {
                sample: tone.map(code).into(),
                source: if *touches_border { BaseEvidence::OuterBorder } else { BaseEvidence::FrameRebate },
                confidence: 0.7 + 0.3 * ((edge - MIN_EDGE) / (1.0 - MIN_EDGE)), rejected_candidates: *passed_over as f64, clamped: false,
            },
            Self::Lightest { tone, trusted } => FilmBase {
                sample: tone.map(code).into(),
                source: if *trusted { BaseEvidence::InFrame } else { BaseEvidence::LowConfidence },
                confidence: if *trusted { 0.5 } else { 0.0 }, rejected_candidates: 0.0, clamped: false,
            },
        }
    }
}

/// In pixels. Nothing inside it can be film base, but it still counts as the
/// surroundings of the film outside.
#[derive(Clone, Copy)]
pub struct PictureBox { pub x: f64, pub y: f64, pub width: f64, pub height: f64 }

struct Grid { width: usize, height: usize, density: Vec<[f32; 3]>, mean: Vec<f32>, smooth: Vec<bool>, usable: Vec<bool> }

fn mean_of(tone: &Triple) -> f64 { (tone[0] + tone[1] + tone[2]) / 3.0 }
fn median<T: Copy + PartialOrd>(values: &mut [T]) -> T {
    let middle = values.len() >> 1;
    *values.select_nth_unstable_by(middle, |a, b| a.partial_cmp(b).expect("no NaN")).1
}

/// Takes the scan in as many parts as the caller likes, so that it never has to
/// be held twice.
pub struct Search { columns: usize, rows: usize, size: usize, picture: Option<PictureBox>, small: bool, cells: Vec<([f32; 3], f32, bool)> }

impl Search {
    pub fn new(width: usize, height: usize, picture: Option<PictureBox>) -> Self {
        let size = width.max(height).div_ceil(GRID_CELLS).max(1);
        Search { columns: width / size, rows: height / size, size, picture, small: width < 8 || height < 8, cells: Vec::new() }
    }

    /// Every part but the last must be a multiple of this high.
    pub fn row_step(&self) -> usize { self.size }

    /// The next rows of the scan, from the top.
    pub fn add<T: Sample>(&mut self, pixels: &Pixels<T>) {
        let table = &T::densities().film;
        let (size, columns) = (self.size, self.columns.min(pixels.width() / self.size));
        let rows = (pixels.height() / size).min(self.rows - (self.cells.len() / self.columns.max(1)).min(self.rows));
        let step = (size / SAMPLES_PER_CELL).max(1);
        let cells: Vec<_> = (0..columns * rows).into_par_iter().with_min_len(columns.max(1)).map(|cell| {
            let (gx, gy) = (cell % columns, cell / columns);
            let (mut count, mut sum, mut squares) = (0.0, [0f64; 3], [0f64; 3]);
            for y in (gy * size..(gy + 1) * size).step_by(step) {
                for x in (gx * size..(gx + 1) * size).step_by(step) {
                    let pixel = pixels.at(x, y);
                    for c in 0..3 {
                        let value = table[pixel[c]] as f64;
                        sum[c] += value;
                        squares[c] += value * value;
                    }
                    count += 1.0;
                }
            }
            let mut deviation = 0f64;
            let density = [0, 1, 2].map(|c| {
                let average = sum[c] / count;
                deviation = deviation.max(squares[c] / count - average * average);
                average as f32
            });
            let mean = ((density[0] as f64 + density[1] as f64 + density[2] as f64) / 3.0) as f32;
            (density, mean, deviation <= SMOOTH * SMOOTH)
        }).collect();
        self.cells.extend(cells);
    }

    /// Nothing for a picture of less than 8 pixels a side.
    pub fn finish(self) -> Option<Measure> {
        if self.small || self.cells.len() != self.columns * self.rows { return None; }
        let usable: Vec<bool> = (0..self.cells.len()).map(|cell| {
            let [left, top] = [cell % self.columns, cell / self.columns].map(|at| (at * self.size) as f64);
            let size = self.size as f64;
            !self.picture.is_some_and(|p| left + size > p.x && left < p.x + p.width && top + size > p.y && top < p.y + p.height)
        }).collect();
        let grid = Grid {
            width: self.columns, height: self.rows,
            density: self.cells.iter().map(|cell| cell.0).collect(),
            mean: self.cells.iter().map(|cell| cell.1).collect(),
            smooth: self.cells.iter().zip(&usable).map(|(cell, usable)| cell.2 && *usable).collect(),
            usable,
        };
        find_clear_film(&grid).or_else(|| lightest_tone(&grid))
    }
}

/// Lightest smooth areas first; each one grows from its lightest cell.
fn find_plateaus(grid: &Grid) -> Vec<Triple> {
    let Grid { width, height, density, mean, smooth, .. } = grid;
    let mut order: Vec<usize> = (0..mean.len()).filter(|&cell| smooth[cell]).collect();
    order.sort_by(|&a, &b| mean[a].partial_cmp(&mean[b]).expect("no NaN"));
    let mut taken = vec![false; mean.len()];
    let mut plateaus = Vec::new();
    let min_cells = round(mean.len() as f64 * 0.0004).max(6.0) as usize;
    let mut members = Vec::new();
    for seed in order {
        if taken[seed] { continue; }
        if plateaus.len() >= 40 { break; }
        taken[seed] = true;
        members.clear();
        members.push(seed);
        let mut head = 0;
        while head < members.len() {
            let cell = members[head];
            head += 1;
            let (x, y) = (cell % width, cell / width);
            let mut visit = |next: usize| {
                if taken[next] || !smooth[next] { return; }
                if (0..3).any(|c| (density[next][c] as f64 - density[seed][c] as f64).abs() > PLATEAU_TOLERANCE) { return; }
                taken[next] = true;
                members.push(next);
            };
            if x > 0 { visit(cell - 1); }
            if x + 1 < *width { visit(cell + 1); }
            if y > 0 { visit(cell - width); }
            if y + 1 < *height { visit(cell + width); }
        }
        if members.len() < min_cells { continue; }
        plateaus.push([0, 1, 2].map(|c| median(&mut members.iter().map(|&cell| density[cell][c]).collect::<Vec<_>>()) as f64));
    }
    plateaus
}

/// The longest straight edge, near vertical or horizontal, where a tone meets
/// something denser, as a share of the film's length in that direction.
struct Edge { edge: f64, strip_width: f64, touches_border: bool }

fn straight_edge(grid: &Grid, tone: &Triple, borders_picture: bool) -> Edge {
    let Grid { width, height, density, mean, usable, .. } = grid;
    let tone_mean = mean_of(tone);
    let in_tone: Vec<bool> = density.iter().zip(usable).map(|(cell, usable)| *usable && (0..3).all(|c| (cell[c] as f64 - tone[c]).abs() <= PLATEAU_TOLERANCE)).collect();
    let (mut best, mut strip_width) = (0f64, 0f64);
    for vertical in [true, false] {
        let (across, along) = if vertical { (*width, *height) } else { (*height, *width) };
        let at = |a: usize, l: usize| if vertical { l * width + a } else { a * width + l };
        let film_length = (0..along).filter(|&l| {
            let film = (0..across).filter(|&a| (mean[at(a, l)] as f64) < tone_mean + OPAQUE_ABOVE_LIGHTEST).count();
            film as f64 >= across as f64 * 0.1
        }).count() as f64;
        if film_length < 8.0 { continue; }
        let max_drift = round(along as f64 * MAX_TILT).max(1.0) as isize;
        for side in [1isize, -1] {
            let inside = |a: isize| a >= 0 && a < across as isize;
            let mut edges: Vec<(usize, usize, usize)> = Vec::new();
            for l in 0..along {
                for a in 0..across {
                    if !in_tone[at(a, l)] { continue; }
                    let (next, beyond) = (a as isize + side, a as isize + side * 2);
                    if !inside(next) || in_tone[at(next as usize, l)] { continue; }
                    let outside = mean[at(if inside(beyond) { beyond } else { next } as usize, l)] as f64;
                    if outside <= tone_mean + EDGE_STEP { continue; }
                    if borders_picture {
                        // Look past the holder's soft lip before deciding what is there.
                        let far = a as isize + side * 6;
                        if !inside(far) || mean[at(far as usize, l)] as f64 > tone_mean + PICTURE_MAX_STEP { continue; }
                    }
                    let mut run = 1;
                    while inside(a as isize - run * side) && in_tone[at((a as isize - run * side) as usize, l)] { run += 1; }
                    edges.push((a, l, run as usize));
                }
            }
            if (edges.len() as f64) < film_length * MIN_EDGE { continue; }
            // Lines run from -max_drift to across + max_drift.
            let slots = across + 2 * max_drift as usize + 2;
            let mut hits = vec![false; slots * along];
            let mut known = vec![false; slots];
            for drift in -max_drift..=max_drift {
                hits.fill(false);
                known.fill(false);
                let slot_of = |a: usize, l: usize| (round(a as f64 - (drift as f64 * l as f64) / along as f64) as isize + max_drift) as usize;
                // Of equally long edges the first one found counts.
                let mut lines = Vec::new();
                for &(a, l, _) in &edges {
                    let slot = slot_of(a, l);
                    if !known[slot] { known[slot] = true; lines.push(slot); }
                    hits[slot * along + l] = true;
                }
                for slot in lines {
                    let (own, neighbour) = hits[slot * along..(slot + 2) * along].split_at(along);
                    let covered = own.iter().zip(neighbour).filter(|(a, b)| **a || **b).count() as f64;
                    if covered / film_length > best {
                        best = covered / film_length;
                        let mut widths: Vec<usize> = edges.iter().filter(|(a, l, _)| slot_of(*a, *l) == slot).map(|edge| edge.2).collect();
                        strip_width = median(&mut widths) as f64 / across as f64;
                    }
                }
            }
        }
    }
    let (mut border, mut border_tone) = (0.0, 0.0);
    for (cell, &tone) in in_tone.iter().enumerate() {
        let x = cell % width;
        if x > 0 && x < width - 1 && cell >= *width && cell < mean.len() - width { continue; }
        border += 1.0;
        if tone { border_tone += 1.0; }
    }
    Edge { edge: best.min(1.0), strip_width, touches_border: border_tone > border * 0.05 }
}

fn find_clear_film(grid: &Grid) -> Option<Measure> {
    let strips: Vec<(Triple, Edge)> = find_plateaus(grid).into_par_iter()
        .map(|tone| (tone, straight_edge(grid, &tone, false)))
        .filter(|(_, edge)| edge.edge >= MIN_EDGE).collect();
    for (passed_over, (tone, strip)) in strips.iter().enumerate() {
        let level = mean_of(tone);
        // Fully clipped in every channel: bare light by definition.
        if tone.iter().all(|value| *value < CLIPPED) { continue; }
        // Bare light: a second strip one film base darker, with nearly nothing on
        // the film between the two. The holder's lip has the same shape, but
        // borders the opaque holder.
        let below = strips.iter().find(|(other, _)| {
            other.iter().zip(tone).all(|(value, own)| (BARE_LIGHT_STEP..=BARE_LIGHT_MAX_STEP).contains(&(value - own)))
                && straight_edge(grid, other, true).edge >= MIN_EDGE_BESIDE_LIGHT
        }).map(|(other, _)| mean_of(other));
        let (mut film, mut lighter, mut between, mut gradual, mut lighter_min) = (0.0, 0.0, 0.0, 0.0, f64::INFINITY);
        for ((&value, &smooth), &usable) in grid.mean.iter().zip(&grid.smooth).zip(&grid.usable) {
            let value = value as f64;
            if value < level + OPAQUE_ABOVE_LIGHTEST { film += 1.0; }
            if usable && value < level - EDGE_STEP - 0.02 {
                lighter += 1.0;
                lighter_min = lighter_min.min(value);
                if smooth && value > level - BARE_LIGHT_STEP { gradual += 1.0; }
            }
            if smooth && value > level + EDGE_STEP && below.is_some_and(|below| value < below - EDGE_STEP) { between += 1.0; }
        }
        let few = film * MAX_LIGHTER_SHARE;
        if below.is_some() && between < few { continue; }
        // Something lighter than this strip is fine only when it is bare light:
        // a separate tone a full step away, not a gradual run into the picture.
        if lighter > few && gradual > few { continue; }
        let bare_light = lighter > film * 0.001 && lighter_min < level - BARE_LIGHT_STEP;
        if bare_light && (strip.edge < MIN_EDGE_BESIDE_LIGHT || strip.strip_width > MAX_STRIP_WIDTH) { continue; }
        return Some(Measure::ClearFilm { tone: *tone, edge: strip.edge, touches_border: strip.touches_border, passed_over });
    }
    None
}

fn lightest_tone(grid: &Grid) -> Option<Measure> {
    let Grid { density, mean, smooth, usable, .. } = grid;
    let collect = |accept: &dyn Fn(usize) -> bool| [0, 1, 2].map(|c| {
        let mut values: Vec<f64> = (0..mean.len()).filter(|&cell| accept(cell)).map(|cell| density[cell][c] as f64).collect();
        values.sort_by(|a, b| a.partial_cmp(b).expect("no NaN"));
        values
    });
    let mut channels = collect(&|cell| smooth[cell] && mean[cell] as f64 > CLIPPED);
    if channels[0].len() < 8 { channels = collect(&|cell| usable[cell]); }
    if channels[0].is_empty() { return None; }
    let pick = |share: f64| [0, 1, 2].map(|c| channels[c][(channels[c].len() as f64 * share).floor() as usize]);
    let tone = pick(LIGHTEST_SHARE);
    let level = mean_of(&tone);
    let (mut film, mut lighter) = (0.0, 0.0);
    // Not a base to build on when the scan has no range, or when much of it is
    // lighter than this tone and was left out as textured or blown.
    for (&value, &usable) in mean.iter().zip(usable) {
        if !usable || value as f64 > level + OPAQUE_ABOVE_LIGHTEST { continue; }
        film += 1.0;
        if (value as f64) < level - 2.0 * EDGE_STEP { lighter += 1.0; }
    }
    let spread = pick(0.95).iter().zip(&tone).fold(0f64, |widest, (value, own)| widest.max(value - own));
    Some(Measure::Lightest { tone, trusted: spread > 2.0 * EDGE_STEP && lighter <= film * MAX_LIGHTER_SHARE })
}

pub fn measure<T: Sample>(pixels: &Pixels<T>) -> Option<Measure> {
    let mut search = Search::new(pixels.width(), pixels.height(), None);
    search.add(pixels);
    search.finish()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Channels;

    #[test]
    fn parts_give_the_same_answer_as_the_whole() {
        let (width, height) = (700, 520);
        let data: Vec<u16> = (0..width * height).flat_map(|at| {
            let (x, y) = (at % width, at / width);
            let value = if x > 640 { 900 } else if x > 590 { 40000 } else { 9000 + (x * 31 + y * 17) % 14000 };
            [value as u16, (value * 9 / 10) as u16, (value * 8 / 10) as u16]
        }).collect();
        let whole = measure(&Pixels::new(&data, width, height, Channels::Rgb).unwrap());
        assert!(matches!(whole, Some(Measure::ClearFilm { .. })));
        let mut search = Search::new(width, height, None);
        for part in data.chunks(width * 3 * search.row_step() * 7) {
            search.add(&Pixels::new(part, width, part.len() / width / 3, Channels::Rgb).unwrap());
        }
        assert_eq!(search.finish(), whole);
    }

    #[test]
    fn tiny_and_incomplete_scans_say_nothing() {
        assert_eq!(measure(&Pixels::new(&[9u8; 7 * 7 * 4], 7, 7, Channels::Rgba).unwrap()), None);
        assert_eq!(Search::new(400, 300, None).finish(), None);
    }
}
