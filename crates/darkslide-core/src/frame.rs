//! Where the picture lies on the scan. Clear film surrounds it, and the scan's
//! film base says what that looks like, so an edge is where clear film ends
//! along a straight line. What the picture shows plays no part.

use std::f64::consts::PI;

use crate::math::{atan2, log10};
use crate::recipe::Rgb;
use crate::{InputProfile, Pixels};

/// Edges as parts of the scan's width and height, and how far the frame is
/// turned, in degrees. `weakest` is the part of its least visible edge that shows.
#[derive(Clone, Copy, Debug, PartialEq, serde::Serialize)]
pub struct Frame { pub top: f64, pub left: f64, pub bottom: f64, pub right: f64, pub angle: f64, pub weakest: f64, pub worth: f64 }

/// Clear film is at most this much denser or thinner than the film base.
const CLEAR: f64 = 0.1;
/// Denser than most pictures in every colour: the holder and its soft edge.
const DENSE: f64 = 0.9;
/// Next to the holder the picture is thinner than this.
const PICTURE: f64 = 0.8;
/// An edge can be this deep in the scan.
const DEEPEST: f64 = 0.36;
/// The ends of a side are left out: corners are round.
const ENDS: f64 = 0.08;
const STEEPEST: f64 = 0.03;
/// Rows between the two that are compared: an edge is not sharp.
const SOFT: usize = 4;
/// How much of the line outside an edge must be clear film or holder.
const OUTSIDE: f64 = 0.75;
/// Less than this part of an edge is not looked at.
const FAINT: f64 = 0.12;
const CANDIDATES: usize = 6;
/// Long side to short: 6x6, 6x7, 645, and 35mm, whole or as two halves.
const FORMATS: [f64; 4] = [1.0, 1.24, 1.35, 1.5];
const FORMAT_ERROR: f64 = 0.025;
/// What a known format is worth, next to edges that show from 0 to 1.
const FORMAT: f64 = 0.6;
/// An edge that shadows hide, put where the format wants it.
const HIDDEN: f64 = 0.1;
const ACCEPTED: f64 = 1.9;

const CLEAR_FILM: u8 = 1;
const HOLDER: u8 = 2;
const THIN: u8 = 4;

/// The scan seen from one side: depth from that side, and place along it.
struct Side<'a> { kinds: &'a [u8], width: usize, height: usize, side: usize }
impl Side<'_> {
    fn depth(&self) -> usize { if self.side < 2 { self.height } else { self.width } }
    fn along(&self) -> usize { if self.side < 2 { self.width } else { self.height } }
    /// 0 top, 1 bottom, 2 left, 3 right.
    fn kind(&self, depth: usize, along: usize) -> u8 {
        let (x, y) = match self.side { 0 => (along, depth), 1 => (along, self.height - 1 - depth), 2 => (depth, along), _ => (self.width - 1 - depth, along) };
        self.kinds[y * self.width + x]
    }
    /// The part of a line where a picture begins, and the part outside it that can be outside.
    fn look(&self, depth: f64, slope: f64, step: usize) -> (f64, f64) {
        let along = self.along();
        let ends = (along as f64 * ENDS) as usize;
        let last = (self.depth() - 1 - 3 * SOFT) as f64;
        let (mut count, mut border, mut begins) = (0u32, 0u32, 0i32);
        for i in (ends..along - ends).step_by(step) {
            let at = (depth + slope * (i as f64 - along as f64 / 2.0)).round().clamp(0.0, last) as usize;
            let (outside, inside) = (self.kind(at, i), self.kind(at + SOFT, i));
            count += 1;
            border += u32::from(outside & (CLEAR_FILM | HOLDER) != 0);
            // Clear film ends, or the holder does and shows the picture at once, without clear film in between.
            let at_once = outside & HOLDER != 0 && inside & THIN != 0 && self.kind(at + 3 * SOFT, i) & CLEAR_FILM == 0;
            if outside & CLEAR_FILM != 0 && inside & CLEAR_FILM == 0 || at_once { begins += 1; }
            // The other way round it is not an edge but grain or a scene.
            if outside & CLEAR_FILM == 0 && inside & CLEAR_FILM != 0 { begins -= 1; }
        }
        (f64::from(begins) / f64::from(count.max(1)), f64::from(border) / f64::from(count.max(1)))
    }
}

/// `depth` is that of the first line of the picture.
#[derive(Clone, Copy, Debug)]
struct Edge { depth: f64, slope: f64, shows: f64 }

/// The lines where a picture can begin, the clearest first.
fn candidates(side: &Side) -> Vec<Edge> {
    let mut found: Vec<Edge> = Vec::new();
    let deepest = (side.depth() as f64 * DEEPEST) as usize;
    for slope in (-6..=6).map(|i| f64::from(i) * STEEPEST / 6.0) {
        for depth in 0..deepest {
            let (shows, border) = side.look(depth as f64, slope, 5);
            if shows >= FAINT && border >= OUTSIDE { found.push(Edge { depth: depth as f64, slope, shows }); }
        }
    }
    found.sort_by(|a, b| b.shows.total_cmp(&a.shows).then(a.depth.total_cmp(&b.depth)));
    let mut kept: Vec<Edge> = Vec::new();
    for edge in found {
        if kept.len() == CANDIDATES { break; }
        if kept.iter().all(|other| (other.depth - edge.depth).abs() > 12.0) { kept.push(edge); }
    }
    for edge in &mut kept {
        let rough = *edge;
        for slope in (-6..=6).map(|i| rough.slope + f64::from(i) * STEEPEST / 36.0) {
            for depth in (-6..=6).map(|i| rough.depth + f64::from(i)).filter(|d| *d >= 0.0) {
                let (shows, border) = side.look(depth, slope, 2);
                // Of equals the deepest: no border may stay.
                if border >= OUTSIDE && (shows > edge.shows + 0.005 || shows >= edge.shows - 0.005 && depth > edge.depth) { *edge = Edge { depth, slope, shows: shows.max(edge.shows) }; }
            }
        }
        edge.depth += SOFT as f64;
    }
    kept
}

/// How far a size is from the nearest format, as a part of the allowed error.
fn off_format(width: f64, height: f64) -> f64 {
    let shape = (width / height).max(height / width);
    FORMATS.iter().map(|format| (shape / format - 1.0).abs() / FORMAT_ERROR).fold(f64::MAX, f64::min)
}

/// `film_base` in the codes of the picture, 0 to 255.
pub fn find(picture: &Pixels<u8>, film_base: Rgb, profile: &InputProfile) -> Option<Frame> {
    let (width, height) = (picture.width(), picture.height());
    if width < 64 || height < 64 { return None; }
    let transfer = profile.transfer();
    let linear = |code: f64| transfer.decode(code / 255.0).max(1e-4);
    let base = film_base.codes();
    let density: [[f64; 256]; 3] = std::array::from_fn(|c| std::array::from_fn(|code| log10(linear(base[c]) / linear(code as f64))));
    let kinds: Vec<u8> = (0..width * height).map(|i| {
        let codes = picture.at(i % width, i / width);
        let d: [f64; 3] = std::array::from_fn(|c| density[c][codes[c]]);
        let (least, most) = (d[0].min(d[1]).min(d[2]), d[0].max(d[1]).max(d[2]));
        // Bare light is outside as well.
        let clear = most <= CLEAR && least >= -CLEAR;
        u8::from(clear) * CLEAR_FILM | u8::from(least >= DENSE || most < -CLEAR) * HOLDER | u8::from(!clear && least < PICTURE && most >= -CLEAR) * THIN
    }).collect();
    let sides: [Side; 4] = std::array::from_fn(|side| Side { kinds: &kinds, width, height, side });
    let found: [Vec<Edge>; 4] = std::array::from_fn(|side| candidates(&sides[side]));

    // Edges that agree on a format beat a clearer edge that does not.
    let mut best: Option<(f64, [Edge; 4])> = None;
    let mut consider = |edges: [Edge; 4], worth: f64| if best.as_ref().is_none_or(|(most, _)| worth > *most) { best = Some((worth, edges)); };
    let worth_of = |edges: &[Edge; 4]| {
        let (w, h) = (width as f64 - edges[2].depth - edges[3].depth, height as f64 - edges[0].depth - edges[1].depth);
        if w < 0.25 * width as f64 || h < 0.25 * height as f64 { return None; }
        let lean = [edges[0].slope, -edges[1].slope, -edges[2].slope, edges[3].slope];
        let apart = lean.iter().fold(f64::MIN, |a, b| a.max(*b)) - lean.iter().fold(f64::MAX, |a, b| a.min(*b));
        Some(edges.iter().map(|edge| edge.shows).sum::<f64>() + FORMAT * (1.0 - off_format(w, h)).max(-0.5) - 10.0 * apart)
    };
    for top in &found[0] { for bottom in &found[1] { for left in &found[2] { for right in &found[3] {
        let edges = [*top, *bottom, *left, *right];
        if let Some(worth) = worth_of(&edges) { consider(edges, worth); }
    } } } }
    for hidden in 0..4 {
        let [a, b] = if hidden < 2 { [2, 3] } else { [0, 1] };
        let whole = sides[hidden].depth() as f64;
        for opposite in &found[hidden ^ 1] { for first in &found[a] { for second in &found[b] {
            let across = sides[a].depth() as f64 - first.depth - second.depth;
            for length in FORMATS.iter().flat_map(|format| [across * format, across / format]) {
                let depth = whole - opposite.depth - length;
                // The picture may reach the end of the scan, not go beyond.
                if depth < -0.01 * whole || depth > DEEPEST * whole { continue; }
                let depth = depth.max(0.0);
                let slope = -opposite.slope;
                if depth > 2.0 * SOFT as f64 && sides[hidden].look(depth - 2.0 * SOFT as f64, slope, 5).1 < OUTSIDE { continue; }
                let mut edges = [*opposite; 4];
                edges[hidden] = Edge { depth, slope, shows: HIDDEN };
                edges[a] = *first;
                edges[b] = *second;
                // Cutting into the picture is worse than leaving some border.
                if let Some(worth) = worth_of(&edges) { consider(edges, worth - depth / whole); }
            }
        } } }
    }
    let (worth, edges) = best?;
    if worth < ACCEPTED { return None; }
    let [top, bottom, left, right] = edges;
    let (w, h) = (width as f64 - left.depth - right.depth, height as f64 - top.depth - bottom.depth);
    // The edges lean a little. Nothing of the border may stay.
    let reach = |edge: &Edge, across: f64| edge.depth + edge.slope.abs() * across / 2.0;
    let slope = ((top.slope - bottom.slope) * w + (right.slope - left.slope) * h) / (2.0 * (w + h));
    Some(Frame {
        top: reach(&top, w) / height as f64,
        bottom: 1.0 - reach(&bottom, w) / height as f64,
        left: reach(&left, h) / width as f64,
        right: 1.0 - reach(&right, h) / width as f64,
        angle: -atan2(slope, 1.0) * 180.0 / PI,
        weakest: edges.iter().map(|edge| edge.shows).fold(1.0, f64::min),
        worth,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::math::{cos, sin};
    use crate::Channels;

    const W: usize = 1024;
    const H: usize = 683;
    const BASE: [f64; 3] = [220.0, 140.0, 100.0];

    /// A strip: holder on the outside, clear film, and a picture of `size` in the middle that leans by `tilt`.
    fn scan(size: [f64; 2], tilt: f64, picture: impl Fn(f64, f64) -> f64) -> Vec<u8> {
        let mut seed = 3u32;
        (0..W * H).flat_map(|i| {
            seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            let grain = f64::from(seed >> 16) / 65_535.0 * 4.0 - 2.0;
            let (x, y) = ((i % W) as f64 - 511.5, (i / W) as f64 - 341.0);
            let (c, s) = (cos(tilt * PI / 180.0), sin(tilt * PI / 180.0));
            let (u, v) = (x * c + y * s, y * c - x * s);
            let share = if v.abs() > 325.0 { 0.02 } else if u.abs() < size[0] / 2.0 && v.abs() < size[1] / 2.0 { picture(u, v) } else { 1.0 };
            BASE.map(|code| (code * share + grain).round().clamp(0.0, 255.0) as u8)
        }).collect()
    }
    fn found(data: &[u8]) -> Option<Frame> {
        let base = Rgb { r: BASE[0], g: BASE[1], b: BASE[2] };
        find(&Pixels::new(data, W, H, Channels::Rgb).unwrap(), base, &InputProfile::default())
    }
    /// The frame may cut a little, never leave border.
    fn check(frame: &Frame, size: [f64; 2], most: f64) {
        for (inset, half) in [(frame.left, size[0] / 2.0 / W as f64), (1.0 - frame.right, size[0] / 2.0 / W as f64), (frame.top, size[1] / 2.0 / H as f64), (1.0 - frame.bottom, size[1] / 2.0 / H as f64)] {
            let cut = inset - (0.5 - half);
            assert!((-0.002..most).contains(&cut), "{cut} {frame:?}");
        }
    }
    fn scene(x: f64, y: f64) -> f64 { 0.45 + 0.2 * sin(x / 60.0) * cos(y / 45.0) }

    #[test]
    fn a_35mm_picture_is_found_without_its_border() { check(&found(&scan([930.0, 620.0], 0.0, scene)).unwrap(), [930.0, 620.0], 0.01); }

    #[test]
    fn a_leaning_square_picture_is_found() {
        let frame = found(&scan([600.0, 600.0], 0.6, scene)).unwrap();
        check(&frame, [600.0, 600.0], 0.02);
        assert!((frame.angle.abs() - 0.6).abs() < 0.2, "{frame:?}");
    }

    #[test]
    fn a_side_lost_in_shadow_is_placed_by_the_format() {
        // A ragged shadow on the right is as clear as the film around it.
        let frame = found(&scan([900.0, 600.0], 0.0, |x, y| if x > 250.0 + 60.0 * sin(y / 40.0) { 1.0 } else { scene(x, y) })).unwrap();
        check(&frame, [900.0, 600.0], 0.02);
    }

    #[test]
    fn a_scan_without_clear_film_says_nothing() { assert!(found(&scan([4000.0, 4000.0], 0.0, scene).iter().map(|v| v / 2).collect::<Vec<_>>()).is_none()); }
}
