//! Rust copy of `measureFilmBase` in `src/utils/filmBaseFinder.ts`: change both
//! together, then run `npm run bench:analysis`. The reasons behind each rule are
//! explained there. Both must return the same numbers to the last digit, so
//! sums keep their order and rounding to `f32` happens in the same places.

use crate::parallel::*;
use crate::pixels::{check_table, CoreError, Pixels, Sample};

const GRID_CELLS: usize = 250;
const SAMPLES_PER_CELL: usize = 8;
const SMOOTH: f64 = 0.06;
const PLATEAU_TOLERANCE: f64 = 0.045;
const EDGE_STEP: f64 = 0.05;
const MIN_EDGE: f64 = 0.65;
const MIN_EDGE_BESIDE_LIGHT: f64 = 0.7;
const MAX_TILT: f64 = 0.035;
const BARE_LIGHT_STEP: f64 = 0.12;
const BARE_LIGHT_MAX_STEP: f64 = 1.1;
const MAX_LIGHTER_SHARE: f64 = 0.01;
const OPAQUE_ABOVE_LIGHTEST: f64 = 2.6;
const PICTURE_MAX_STEP: f64 = 1.8;
const MAX_STRIP_WIDTH: f64 = 0.2;
const CLIPPED: f64 = 0.004;
const LIGHTEST_SHARE: f64 = 0.002;

type Triple = [f64; 3];

/// `FilmBaseMeasure` in filmBaseFinder.ts, which turns it into an estimate.
#[derive(Debug, PartialEq)]
#[cfg_attr(feature = "serde", derive(serde::Serialize))]
#[cfg_attr(feature = "serde", serde(rename_all = "camelCase", rename_all_fields = "camelCase", tag = "kind"))]
pub enum Measure {
    ClearFilm { tone: Triple, edge: f64, touches_border: bool, passed_over: usize },
    Lightest { tone: Triple, trusted: bool },
}

struct Grid { width: usize, height: usize, density: Vec<[f32; 3]>, mean: Vec<f32>, smooth: Vec<bool> }

fn mean_of(tone: &Triple) -> f64 { (tone[0] + tone[1] + tone[2]) / 3.0 }
fn round(value: f64) -> f64 { (value + 0.5).floor() }
fn median<T: Copy + PartialOrd>(values: &mut [T]) -> T {
    let middle = values.len() >> 1;
    *values.select_nth_unstable_by(middle, |a, b| a.partial_cmp(b).expect("no NaN")).1
}

fn build_grid<T: Sample>(pixels: &Pixels<T>, table: &[f32]) -> Grid {
    let (width, height) = (pixels.width(), pixels.height());
    let size = width.max(height).div_ceil(GRID_CELLS).max(1);
    let (columns, rows) = (width / size, height / size);
    let step = (size / SAMPLES_PER_CELL).max(1);
    let cells: Vec<([f32; 3], f32, bool)> = (0..columns * rows).into_par_iter().with_min_len(columns.max(1)).map(|cell| {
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
    Grid {
        width: columns, height: rows,
        density: cells.iter().map(|cell| cell.0).collect(),
        mean: cells.iter().map(|cell| cell.1).collect(),
        smooth: cells.iter().map(|cell| cell.2).collect(),
    }
}

fn find_plateaus(grid: &Grid) -> Vec<Triple> {
    let Grid { width, height, density, mean, smooth } = grid;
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

struct Edge { edge: f64, strip_width: f64, touches_border: bool }

fn straight_edge(grid: &Grid, tone: &Triple, borders_picture: bool) -> Edge {
    let Grid { width, height, density, mean, .. } = grid;
    let tone_mean = mean_of(tone);
    let in_tone: Vec<bool> = density.iter().map(|cell| (0..3).all(|c| (cell[c] as f64 - tone[c]).abs() <= PLATEAU_TOLERANCE)).collect();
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
        if tone.iter().all(|value| *value < CLIPPED) { continue; }
        let below = strips.iter().find(|(other, _)| {
            other.iter().zip(tone).all(|(value, own)| (BARE_LIGHT_STEP..=BARE_LIGHT_MAX_STEP).contains(&(value - own)))
                && straight_edge(grid, other, true).edge >= MIN_EDGE_BESIDE_LIGHT
        }).map(|(other, _)| mean_of(other));
        let (mut film, mut lighter, mut between, mut gradual, mut lighter_min) = (0.0, 0.0, 0.0, 0.0, f64::INFINITY);
        for (&value, &smooth) in grid.mean.iter().zip(&grid.smooth) {
            let value = value as f64;
            if value < level + OPAQUE_ABOVE_LIGHTEST { film += 1.0; }
            if value < level - EDGE_STEP - 0.02 {
                lighter += 1.0;
                lighter_min = lighter_min.min(value);
                if smooth && value > level - BARE_LIGHT_STEP { gradual += 1.0; }
            }
            if smooth && value > level + EDGE_STEP && below.is_some_and(|below| value < below - EDGE_STEP) { between += 1.0; }
        }
        let few = film * MAX_LIGHTER_SHARE;
        if below.is_some() && between < few { continue; }
        if lighter > few && gradual > few { continue; }
        let bare_light = lighter > film * 0.001 && lighter_min < level - BARE_LIGHT_STEP;
        if bare_light && (strip.edge < MIN_EDGE_BESIDE_LIGHT || strip.strip_width > MAX_STRIP_WIDTH) { continue; }
        return Some(Measure::ClearFilm { tone: *tone, edge: strip.edge, touches_border: strip.touches_border, passed_over });
    }
    None
}

fn lightest_tone(grid: &Grid) -> Option<Measure> {
    let Grid { density, mean, smooth, .. } = grid;
    let collect = |accept: &dyn Fn(usize) -> bool| [0, 1, 2].map(|c| {
        let mut values: Vec<f64> = (0..mean.len()).filter(|&cell| accept(cell)).map(|cell| density[cell][c] as f64).collect();
        values.sort_by(|a, b| a.partial_cmp(b).expect("no NaN"));
        values
    });
    let mut channels = collect(&|cell| smooth[cell] && mean[cell] as f64 > CLIPPED);
    if channels[0].len() < 8 { channels = collect(&|_| true); }
    if channels[0].is_empty() { return None; }
    let pick = |share: f64| [0, 1, 2].map(|c| channels[c][(channels[c].len() as f64 * share).floor() as usize]);
    let tone = pick(LIGHTEST_SHARE);
    let level = mean_of(&tone);
    let (mut film, mut lighter) = (0.0, 0.0);
    for &value in mean {
        if value as f64 > level + OPAQUE_ABOVE_LIGHTEST { continue; }
        film += 1.0;
        if (value as f64) < level - 2.0 * EDGE_STEP { lighter += 1.0; }
    }
    let spread = pick(0.95).iter().zip(&tone).fold(0f64, |widest, (value, own)| widest.max(value - own));
    Some(Measure::Lightest { tone, trusted: spread > 2.0 * EDGE_STEP && lighter <= film * MAX_LIGHTER_SHARE })
}

/// `table` holds the density of each code. Finds nothing in a picture of less
/// than 8 pixels a side.
pub fn measure<T: Sample>(pixels: &Pixels<T>, table: &[f32]) -> Result<Option<Measure>, CoreError> {
    check_table::<T>(table)?;
    if pixels.width() < 8 || pixels.height() < 8 { return Ok(None); }
    let grid = build_grid(pixels, table);
    Ok(find_clear_film(&grid).or_else(|| lightest_tone(&grid)))
}
