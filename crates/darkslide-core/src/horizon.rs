//! How far a picture leans, from a line right across it near horizontal or
//! vertical: a horizon, a roof, a wall. Answers nothing when there is none or
//! when two lines disagree: a wrong proposal is worse than none.

use std::f64::consts::PI;

use crate::math::{atan2, cos, sin};
use crate::Pixels;

/// The picture on the scan: its middle and half its size in pixels, and how far
/// it is turned clockwise, in degrees.
#[derive(Clone, Copy, Debug, serde::Deserialize)]
pub struct Area { pub centre: [f64; 2], pub half: [f64; 2], pub turn: f64 }

/// `tilt` is clockwise on the scan, in degrees. `strength` is the part of the
/// way across where the line shows, from 0 to 1.
#[derive(Clone, Copy, Debug, PartialEq, serde::Serialize)]
pub struct Horizon { pub tilt: f64, pub strength: f64 }

/// More than this is meant, or a slope.
const MOST_TILT: f64 = 6.0;
/// The outside belongs to the edge of the frame. Part of the short side.
const INSET: f64 = 0.05;
/// Grain hides a line at one size and haze at the other. Both must show it.
const SCALES: [usize; 2] = [2, 4];
/// Lines at most this far apart are the same.
const SAME: f64 = 0.5;
/// How much of the way a line must show. Set on 62 real scans, as is `RIVAL`:
/// streets and walls seen at an angle have several lines of about equal strength.
const ENOUGH: f64 = 0.47;
/// The next line may have this part of the strength of the best.
const RIVAL: f64 = 0.65;

/// Brightness, `scale` times smaller and softened a little against grain.
fn soften(picture: &Pixels<u8>, scale: usize) -> (Vec<f32>, usize, usize) {
    let (width, height) = (picture.width() / scale, picture.height() / scale);
    let mut grey = vec![0f32; width * height];
    for y in 0..height * scale { for (x, [r, g, b]) in picture.run(0, y, width * scale).enumerate() { grey[y / scale * width + x / scale] += (r + g + b) as f32; } }
    let count = (3 * scale * scale) as f32;
    grey.iter_mut().for_each(|sum| *sum /= count);
    let pass = |from: &[f32], step: usize, count: usize, at: &dyn Fn(usize) -> usize| -> Vec<f32> {
        (0..from.len()).map(|i| {
            let place = at(i);
            let base = i - place * step;
            let get = |d: isize| from[base + (place as isize + d).clamp(0, count as isize - 1) as usize * step];
            (get(-2) + get(2) + 4.0 * (get(-1) + get(1)) + 6.0 * get(0)) / 16.0
        }).collect()
    };
    let across = pass(&grey, 1, width, &|i| i % width);
    (pass(&across, width, height, &|i| i / width), width, height)
}

/// A line right across the picture where it gets lighter or darker, such as a
/// horizon: `covered` is the part of the way where it does.
#[derive(Clone, Copy, Debug)]
struct Line { tilt: f64, covered: f64, upright: bool }

/// The clearest lines across, one per tilt, best first.
fn lines(picture: &Pixels<u8>, area: &Area, scale: usize) -> Vec<Line> {
    let (soft, width, height) = soften(picture, scale);
    if width < 32 || height < 32 { return Vec::new(); }
    let smaller = |v: f64| (v + 0.5) / scale as f64 - 0.5;
    let centre = area.centre.map(smaller);
    let half = area.half.map(|v| v / scale as f64);
    let margin = INSET * 2.0 * half[0].min(half[1]);
    let (cosine, sine) = (cos(area.turn * PI / 180.0), sin(area.turn * PI / 180.0));
    let mut found = Vec::new();
    for upright in [false, true] {
        // `u` runs along the line, `v` across it, from the middle of the picture.
        let [long, wide] = if upright { [half[1], half[0]] } else { half }.map(|v| (v - margin).max(0.0) as isize);
        let at = |u: isize, v: isize| {
            let (dx, dy) = if upright { (v as f64, u as f64) } else { (u as f64, v as f64) };
            let x = (centre[0] + dx * cosine - dy * sine).round().clamp(0.0, width as f64 - 1.0) as usize;
            let y = (centre[1] + dx * sine + dy * cosine).round().clamp(0.0, height as f64 - 1.0) as usize;
            soft[y * width + x]
        };
        let rows = (2 * wide + 1) as usize;
        let mut steps = Vec::new();
        for u in -long..=long {
            let column: Vec<f32> = (-wide..=wide).map(|v| (at(u - 1, v) + at(u, v) + at(u + 1, v)) / 3.0).collect();
            let step: Vec<f32> = (0..rows).map(|v| if v < 3 || v + 3 >= rows { 0.0 } else { (column[v - 3] + column[v - 2] + column[v - 1] - column[v + 1] - column[v + 2] - column[v + 3]) / 3.0 }).collect();
            steps.push(step);
        }
        let mut sizes: Vec<f32> = steps.iter().flatten().map(|v| v.abs()).collect();
        if sizes.is_empty() { continue; }
        let middle = sizes.len() / 2;
        let least = (*sizes.select_nth_unstable_by(middle, f32::total_cmp).1 * 2.0).max(1.0);
        for lighter in [false, true] {
            let points: Vec<(f64, f64)> = steps.iter().enumerate().flat_map(|(u, step)| {
                let size = move |v: usize| if lighter { step[v] } else { -step[v] };
                (3..rows.saturating_sub(3)).filter(move |&v| size(v) >= least && (v - 3..=v + 3).all(|other| size(other) <= size(v))).map(move |v| (u as f64 - long as f64, v as f64))
            }).collect();
            for i in -32..=32 {
                let tilt = f64::from(i) * 0.25;
                let slope = sin(tilt * PI / 180.0) / cos(tilt * PI / 180.0);
                let mut votes = vec![0u32; rows + 2];
                for (u, v) in &points {
                    let bin = (v - u * slope).round();
                    if bin >= 0.0 && bin < rows as f64 { for near in 0..3 { votes[bin as usize + near] += 1; } }
                }
                // Texture makes lines everywhere: only what stands out from its surroundings counts.
                let mut sums = vec![0f64; votes.len() + 1];
                for (row, count) in votes.iter().enumerate() { sums[row + 1] = sums[row] + f64::from(*count); }
                let mean = |row: usize, reach: usize| { let (a, b) = (row.saturating_sub(reach), (row + reach + 1).min(votes.len())); (sums[b] - sums[a]) / (b - a) as f64 };
                let (row, count) = (0..votes.len()).map(|row| (row, f64::from(votes[row]) - mean(row, 20))).fold((0, 0.0), |best, now| if now.1 > best.1 { now } else { best });
                // The line through the points themselves is more exact than the search.
                let (mut offset, mut slope) = (row as f64 - 1.0, slope);
                for _ in 0..3 {
                    let near: Vec<&(f64, f64)> = points.iter().filter(|(u, v)| (v - u * slope - offset).abs() <= 2.0).collect();
                    if near.len() < 8 { break; }
                    let n = near.len() as f64;
                    let (mu, mv) = (near.iter().map(|p| p.0).sum::<f64>() / n, near.iter().map(|p| p.1).sum::<f64>() / n);
                    let spread = near.iter().map(|p| (p.0 - mu) * (p.0 - mu)).sum::<f64>();
                    if spread <= 0.0 { break; }
                    slope = near.iter().map(|p| (p.0 - mu) * (p.1 - mv)).sum::<f64>() / spread;
                    offset = mv - slope * mu;
                }
                let tilt = atan2(slope, 1.0) * 180.0 / PI;
                // A vertical line that leans clockwise goes the other way.
                found.push(Line { tilt: if upright { -tilt } else { tilt } + area.turn, covered: count / (2 * long + 1) as f64, upright });
            }
        }
    }
    found.sort_by(|a, b| b.covered.total_cmp(&a.covered));
    let mut kept: Vec<Line> = Vec::new();
    for line in found { if kept.iter().all(|other| (other.tilt - line.tilt).abs() > 1.0) { kept.push(line); } }
    kept
}

/// The lean of what is inside `area`. Meant for the 2048 px preview.
pub fn find(picture: &Pixels<u8>, area: &Area) -> Option<Horizon> {
    let [fine, coarse] = SCALES.map(|scale| lines(picture, area, scale));
    let mut both: Vec<Line> = fine.iter().flat_map(|a| {
        coarse.iter().filter(|b| a.upright == b.upright && (a.tilt - b.tilt).abs() <= SAME)
            .map(|b| Line { tilt: (a.tilt + b.tilt) / 2.0, covered: (a.covered + b.covered) / 2.0, upright: a.upright })
    }).collect();
    both.sort_by(|a, b| b.covered.total_cmp(&a.covered));
    let best = *both.first()?;
    let rival = both.iter().find(|line| (line.tilt - best.tilt).abs() > 2.0 * SAME).map_or(0.0, |line| line.covered);
    let certain = best.covered >= ENOUGH && rival <= RIVAL * best.covered && (best.tilt - area.turn).abs() <= MOST_TILT;
    // A picture on its side leans as much as one that is not.
    let tilt = best.tilt - (best.tilt / 90.0 + 0.5).floor() * 90.0;
    certain.then_some(Horizon { tilt, strength: best.covered.min(1.0) })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Channels;

    const W: usize = 1024;
    const H: usize = 684;

    /// `paint` gives the brightness at a place, from the middle; noise comes on top.
    fn scene(noise: f64, paint: impl Fn(f64, f64) -> f64) -> Vec<u8> {
        let mut seed = 7u32;
        (0..W * H).flat_map(|i| {
            seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            let grain = (f64::from(seed >> 16) / 65_535.0 - 0.5) * noise;
            let value = paint((i % W) as f64 - 511.5, (i / W) as f64 - 341.5) + grain;
            [value.round().clamp(0.0, 255.0) as u8; 3]
        }).collect()
    }
    fn lean(data: &[u8], turn: f64) -> Option<Horizon> {
        find(&Pixels::new(data, W, H, Channels::Rgb).unwrap(), &Area { centre: [511.5, 341.5], half: [480.0, 310.0], turn })
    }
    /// How far below a line that leans clockwise.
    fn below(x: f64, y: f64, tilt: f64) -> f64 { y * cos(tilt * PI / 180.0) - x * sin(tilt * PI / 180.0) }

    #[test]
    fn a_clear_horizon_is_found_within_a_quarter_degree() {
        for tilt in [-5.0, -2.3, -0.4, 0.0, 0.7, 1.5, 4.2] {
            let flat = scene(30.0, |x, y| 150.0 - 60.0 * (below(x, y, tilt) / 3.0).clamp(-1.0, 1.0));
            let found = lean(&flat, 0.0).unwrap();
            assert!((found.tilt - tilt).abs() < 0.25, "{tilt}: {found:?}");
            // A picture on its side.
            let upright = scene(30.0, |x, y| 150.0 - 60.0 * (below(y, -x, tilt) / 3.0).clamp(-1.0, 1.0));
            let found = lean(&upright, 0.0).unwrap();
            assert!((found.tilt - tilt).abs() < 0.25, "upright {tilt}: {found:?}");
        }
    }

    #[test]
    fn a_picture_that_is_turned_already_gives_the_same_lean() {
        let data = scene(30.0, |x, y| 150.0 - 60.0 * (below(x, y, 2.0) / 3.0).clamp(-1.0, 1.0));
        assert!((lean(&data, 2.0).unwrap().tilt - 2.0).abs() < 0.25);
        for turn in [-90.0, -178.0, -272.0] {
            let area = Area { centre: [511.5, 341.5], half: [300.0, 300.0], turn };
            let found = find(&Pixels::new(&data, W, H, Channels::Rgb).unwrap(), &area).unwrap();
            assert!((found.tilt - 2.0).abs() < 0.3, "{turn}: {found:?}");
        }
    }

    #[test]
    fn a_blank_sky_says_nothing() {
        assert_eq!(lean(&scene(30.0, |_, y| 150.0 + y * 0.1), 0.0), None);
        assert_eq!(lean(&scene(0.0, |_, _| 150.0), 0.0), None);
    }

    #[test]
    fn a_hillside_says_nothing() {
        let hill = scene(30.0, |x, y| 150.0 - 60.0 * ((y - 60.0 * sin(x / 170.0) - x * 0.12) / 3.0).clamp(-1.0, 1.0));
        assert_eq!(lean(&hill, 0.0), None);
        let steep = scene(30.0, |x, y| 150.0 - 60.0 * (below(x, y, 14.0) / 3.0).clamp(-1.0, 1.0));
        assert_eq!(lean(&steep, 0.0), None);
    }

    #[test]
    fn a_building_seen_at_an_angle_says_nothing() {
        // Roof, floors and street run to a point on the right.
        let front = scene(30.0, |x, y| {
            let floor = (y / (1400.0 - x) * 1400.0 / 110.0).floor() as i64;
            if floor.rem_euclid(2) == 0 { 190.0 } else { 90.0 }
        });
        assert_eq!(lean(&front, 0.0), None);
    }
}
