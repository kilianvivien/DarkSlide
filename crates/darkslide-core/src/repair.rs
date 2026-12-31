//! Dust and hair repair, in 8 and 16 bits. Samples are read on a 0-255 scale at
//! either depth, so an export repairs exactly what the preview shows.

use crate::math::{cos, exp, hypot, round, sin};
use crate::pixels::{CoreError, Pixels, Sample};

const TAU: f64 = std::f64::consts::PI * 2.0;
/// Measured widths slightly underestimate what can be seen of a hair: its edges
/// are blended with the picture.
const PATH_WIDTH_SAFETY: f64 = 1.6;
/// How many times its own size the soft rim of a path reaches out.
const FEATHER_CUTOFF: f64 = 2.5;

type Color = [f64; 3];
type Point = (f64, f64);

#[derive(Clone, Debug)]
pub enum Shape {
    Spot { center: Point },
    /// Points, and the measured width at each when there is one.
    Path { points: Vec<Point>, widths: Vec<f64> },
}

/// Positions and sizes are fractions of the image, as the interface stores them.
#[derive(Clone, Debug)]
#[derive(serde::Deserialize)]
#[serde(from = "stored::StoredMark")]
pub struct Mark {
    pub shape: Shape,
    pub radius: f64,
    pub manual: bool,
    /// Found by the detector, so centred and measured.
    pub detected: bool,
}

/// `DustMark` in `src/types.ts`.
mod stored {
    use super::{Mark, Shape};
    use serde::Deserialize;

    #[derive(Deserialize)]
    pub struct StoredPoint { x: f64, y: f64 }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", rename_all_fields = "camelCase", tag = "kind")]
    pub(super) enum StoredMark {
        Spot { cx: f64, cy: f64, radius: f64, source: String, #[serde(default)] suggested: bool },
        Path { points: Vec<StoredPoint>, radius: f64, source: String, #[serde(default)] suggested: bool, #[serde(default)] width_along_path: Vec<f64> },
    }

    impl From<StoredMark> for Mark {
        fn from(mark: StoredMark) -> Self {
            let (shape, radius, source, suggested) = match mark {
                StoredMark::Spot { cx, cy, radius, source, suggested } => (Shape::Spot { center: (cx, cy) }, radius, source, suggested),
                StoredMark::Path { points, radius, source, suggested, width_along_path } => (
                    Shape::Path { points: points.iter().map(|p| (p.x, p.y)).collect(), widths: width_along_path }, radius, source, suggested),
            };
            Mark { shape, radius, manual: source == "manual", detected: source == "auto" || suggested }
        }
    }
}

impl From<&crate::dust_search::Mark> for Mark {
    fn from(mark: &crate::dust_search::Mark) -> Self {
        use crate::dust_search::Mark as Found;
        let (shape, radius) = match mark {
            Found::Spot { cx, cy, radius } => (Shape::Spot { center: (*cx, *cy) }, *radius),
            Found::Path { points, radius, width_along_path } => (Shape::Path { points: points.iter().map(|p| (p.x, p.y)).collect(), widths: width_along_path.clone() }, *radius),
        };
        Mark { shape, radius, manual: false, detected: true }
    }
}

/// A rectangle of the image, in pixels.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Area { pub x: usize, pub y: usize, pub width: usize, pub height: usize }

impl Mark {
    fn radius_px(&self, width: usize, height: usize) -> f64 { (self.radius * hypot(width as f64, height as f64)).max(1.0) }

    /// Half the width to repair at each point of a path. Never less than the
    /// mark's radius: where the hair is faint, the measured width is too small.
    fn half_widths(&self, width: usize, height: usize) -> Vec<f64> {
        let Shape::Path { points, widths } = &self.shape else { return Vec::new() };
        let (radius, diagonal) = (self.radius_px(width, height), hypot(width as f64, height as f64));
        (0..points.len()).map(|i| widths.get(i).map_or(radius, |w| radius.max((w * diagonal) / 2.0 * PATH_WIDTH_SAFETY))).collect()
    }

    /// Everything a repair in an image of this size reads or writes.
    pub fn area(&self, width: usize, height: usize) -> Area {
        let radius = self.radius_px(width, height);
        let (points, margin) = match &self.shape {
            // Texture comes from up to 3.9 radii away, for pixels up to 1.12 out.
            Shape::Spot { center } => (std::slice::from_ref(center), radius * 6.0 + 6.0),
            // It comes from up to 5.1 half widths away, for pixels up to 2.5 out.
            Shape::Path { points, .. } => (points.as_slice(), self.half_widths(width, height).into_iter().fold(radius, f64::max) * 8.0 + 8.0),
        };
        if points.is_empty() { return Area { x: 0, y: 0, width: 1, height: 1 }; }
        let range = |of: fn(&Point) -> f64, size: usize| {
            let last = size as f64 - 1.0;
            let (low, high) = points.iter().map(|p| clamp(of(p) * size as f64, 0.0, last)).fold((last, 0.0), |(low, high), at| (at.min(low), at.max(high)));
            let start = (low - margin).floor().max(0.0) as usize;
            (start, ((high + margin).ceil().min(last)) as usize + 1 - start)
        };
        let ((x, columns), (y, rows)) = (range(|p| p.0, width), range(|p| p.1, height));
        Area { x, y, width: columns, height: rows }
    }
}

// Unlike `f64::clamp`, accepts an empty range.
fn clamp(v: f64, low: f64, high: f64) -> f64 { v.min(high).max(low) }
fn luma(c: Color) -> f64 { (c[0] * 0.299 + c[1] * 0.587 + c[2] * 0.114) / 255.0 }

/// Part of an image, or all of it. Positions are always those in the image.
struct Scan<'a, T> { pixels: Pixels<'a, T>, area: Area, width: usize, height: usize }

impl<T: Sample> Scan<'_, T> {
    #[inline(always)]
    fn at(&self, x: usize, y: usize) -> Color {
        self.pixels.at(x - self.area.x, y - self.area.y).map(|code| code as f64 / (T::WHITE / 255.0))
    }
    fn inside(&self, x: f64, y: f64) -> bool { x >= 0.0 && y >= 0.0 && x < self.width as f64 && y < self.height as f64 }
    fn limit(&self, x: f64, y: f64) -> Point {
        (clamp(x, 0.0, self.width as f64 - 1.0), clamp(y, 0.0, self.height as f64 - 1.0))
    }
    fn gradient(&self, x: usize, y: usize) -> f64 {
        let (left, right) = (x.saturating_sub(1), (x + 1).min(self.width - 1));
        let (top, bottom) = (y.saturating_sub(1), (y + 1).min(self.height - 1));
        hypot(luma(self.at(right, y)) - luma(self.at(left, y)), luma(self.at(x, bottom)) - luma(self.at(x, top)))
    }
    fn sample(&self, x: f64, y: f64) -> Option<Color> {
        if !self.inside(x, y) { return None; }
        let (x0, y0) = (x.floor(), y.floor());
        let (tx, ty) = (x - x0, y - y0);
        let (x0, y0) = (x0 as usize, y0 as usize);
        let (x1, y1) = ((x0 + 1).min(self.width - 1), (y0 + 1).min(self.height - 1));
        let (a, b, c, d) = (self.at(x0, y0), self.at(x1, y0), self.at(x0, y1), self.at(x1, y1));
        Some(std::array::from_fn(|i| {
            let top = a[i] * (1.0 - tx) + b[i] * tx;
            let bottom = c[i] * (1.0 - tx) + d[i] * tx;
            top * (1.0 - ty) + bottom * ty
        }))
    }
    fn patch(&self, cx: f64, cy: f64, radius_px: f64) -> Option<Stats> {
        let radius = radius_px.ceil() as i64;
        let limit = radius_px * radius_px;
        let (mut color, mut gradient, mut count) = ([0.0; 3], 0.0, 0.0);
        for dy in (-radius..=radius).step_by(2) {
            for dx in (-radius..=radius).step_by(2) {
                if (dx * dx + dy * dy) as f64 > limit { continue; }
                let (x, y) = (round(cx + dx as f64), round(cy + dy as f64));
                if !self.inside(x, y) { continue; }
                let (x, y) = (x as usize, y as usize);
                let c = self.at(x, y);
                for i in 0..3 { color[i] += c[i]; }
                gradient += self.gradient(x, y);
                count += 1.0;
            }
        }
        (count > 0.0).then(|| Stats { color: color.map(|v| v / count), gradient: gradient / count })
    }
}

#[derive(Clone, Copy)]
struct Stats { color: Color, gradient: f64 }
impl Stats {
    fn difference(&self, other: &Stats) -> f64 {
        (self.color[0] - other.color[0]).abs() + (self.color[1] - other.color[1]).abs()
            + (self.color[2] - other.color[2]).abs() + (self.gradient - other.gradient).abs() * 120.0
    }
}

struct Boundary { x: f64, y: f64, color: Color, luma: f64, gradient: f64, weight: f64 }

fn boundary_samples(scan: &Scan<impl Sample>, cx: f64, cy: f64, radius: f64) -> Vec<Boundary> {
    let inner = (radius * 0.82).max(1.0);
    let outer = (radius * 1.26).max(inner + 1.0);
    let perimeter = round(TAU * outer).max(16.0);
    let mut samples = Vec::new();
    for index in 0..perimeter as usize {
        let angle = (index as f64 / perimeter) * TAU;
        for r in [inner, (inner + outer) * 0.5, outer] {
            let (x, y) = (round(cx + cos(angle) * r), round(cy + sin(angle) * r));
            if !scan.inside(x, y) { continue; }
            let color = scan.at(x as usize, y as usize);
            let distance = (r - inner) / (outer - inner).max(1.0);
            samples.push(Boundary { x, y, color, luma: luma(color), gradient: scan.gradient(x as usize, y as usize), weight: 1.0 - (distance - 0.5).abs() });
        }
    }
    if samples.len() < 8 { return samples; }
    let mut lumas: Vec<f64> = samples.iter().map(|s| s.luma).collect();
    lumas.sort_by(f64::total_cmp);
    let last = (lumas.len() - 1) as f64;
    let (low, high) = (lumas[(last * 0.15).floor() as usize], lumas[(last * 0.85).ceil() as usize]);
    let kept = |s: &Boundary| s.luma >= low && s.luma <= high;
    let enough = ((samples.len() as f64 * 0.4).floor() as usize).max(6);
    if samples.iter().filter(|s| kept(s)).count() >= enough { samples.retain(kept); }
    samples
}

fn boundary_stats(samples: &[Boundary]) -> Option<Stats> {
    let (mut total, mut color, mut gradient) = (0.0, [0.0; 3], 0.0);
    for s in samples {
        total += s.weight;
        for i in 0..3 { color[i] += s.color[i] * s.weight; }
        gradient += s.gradient * s.weight;
    }
    (total > 0.0).then(|| Stats { color: color.map(|v| v / total), gradient: gradient / total })
}

fn interpolate(samples: &[Boundary], x: f64, y: f64) -> Option<Color> {
    let (mut total, mut color) = (0.0, [0.0; 3]);
    for s in samples {
        let (dx, dy) = (s.x - x, s.y - y);
        let weight = s.weight / (dx * dx + dy * dy).max(1.0);
        total += weight;
        for i in 0..3 { color[i] += s.color[i] * weight; }
    }
    (total > 0.0).then(|| color.map(|v| v / total))
}

fn best_patch(scan: &Scan<impl Sample>, cx: f64, cy: f64, radius: f64, target: &Stats) -> Point {
    let (mut best, mut best_score) = ((0.0, 0.0), f64::INFINITY);
    for reach in [radius * 2.1, radius * 2.9, radius * 3.9] {
        for index in 0..16 {
            let angle = (index as f64 / 16.0) * TAU;
            let (dx, dy) = (round(cos(angle) * reach), round(sin(angle) * reach));
            if !scan.inside(cx + dx, cy + dy) { continue; }
            let Some(stats) = scan.patch(cx + dx, cy + dy, radius) else { continue };
            let score = stats.difference(target);
            if score < best_score { best_score = score; best = (dx, dy); }
        }
    }
    best
}

struct Segment { distance: f64, foot: Point, tangent: Point, index: usize, t: f64 }

fn project(path: &[Point], index: usize, x: f64, y: f64) -> Option<(Point, Point, f64, f64)> {
    let (start, end) = (path[index - 1], path[index]);
    let along = (end.0 - start.0, end.1 - start.1);
    let squared = along.0 * along.0 + along.1 * along.1;
    if squared <= 0.0 { return None; }
    let t = clamp(((x - start.0) * along.0 + (y - start.1) * along.1) / squared, 0.0, 1.0);
    Some(((start.0 + along.0 * t, start.1 + along.1 * t), along, squared, t))
}

fn nearest_segment(path: &[Point], x: f64, y: f64) -> Option<Segment> {
    let mut best: Option<Segment> = None;
    for index in 1..path.len() {
        let Some((foot, along, squared, t)) = project(path, index, x, y) else { continue };
        let distance = hypot(x - foot.0, y - foot.1);
        if best.as_ref().is_some_and(|b| distance >= b.distance) { continue; }
        let length = squared.sqrt();
        best = Some(Segment { distance, foot, tangent: (along.0 / length, along.1 / length), index, t });
    }
    best
}

fn is_near(path: &[Point], x: f64, y: f64, limit: f64) -> bool {
    (1..path.len()).any(|index| project(path, index, x, y).is_some_and(|(foot, ..)| {
        let (dx, dy) = (x - foot.0, y - foot.1);
        dx * dx + dy * dy < limit * limit
    }))
}

/// The columns of one row that can lie within `reach` of the path.
fn row_spans(path: &[Point], y: f64, reach: f64, left: f64, right: f64) -> Vec<(f64, f64)> {
    let mut spans = Vec::new();
    for pair in path.windows(2) {
        let (a, b) = (pair[0], pair[1]);
        if a.1.min(b.1) > y + reach || a.1.max(b.1) < y - reach { continue; }
        let (mut x0, mut x1) = (a.0, b.0);
        if a.1 != b.1 {
            let at = |row: f64| a.0 + (b.0 - a.0) * clamp((row - a.1) / (b.1 - a.1), 0.0, 1.0);
            x0 = at(y - reach);
            x1 = at(y + reach);
        }
        let first = (x0.min(x1) - reach).floor().max(left);
        let last = (x0.max(x1) + reach).ceil().min(right);
        if first <= last { spans.push((first, last)); }
    }
    spans.sort_by(|a, b| a.0.total_cmp(&b.0));
    let mut merged: Vec<(f64, f64)> = Vec::new();
    for span in spans {
        match merged.last_mut() {
            Some(previous) if span.0 <= previous.1 + 1.0 => previous.1 = previous.1.max(span.1),
            _ => merged.push(span),
        }
    }
    merged
}

/// A strip beside a hair to copy grain from: where it is, and its mean colour,
/// which is taken off so that only the grain remains.
struct Donor { offset: Point, mean: Color }

fn find_donor(scan: &Scan<impl Sample>, center: Point, normal: Point, tangent: Point, half_width: f64) -> Option<Donor> {
    let (mut color, mut gradient, mut count) = ([0.0; 3], 0.0, 0.0);
    for offset in [half_width * 1.6, half_width * 2.2] {
        for sign in [-1.0, 1.0] {
            let (x, y) = (center.0 + normal.0 * offset * sign, center.1 + normal.1 * offset * sign);
            let Some(sample) = scan.sample(x, y) else { continue };
            for i in 0..3 { color[i] += sample[i]; }
            // Rounding can step just outside the scan.
            let (gx, gy) = scan.limit(round(x), round(y));
            gradient += scan.gradient(gx as usize, gy as usize);
            count += 1.0;
        }
    }
    if count == 0.0 { return None; }
    let target = Stats { color: color.map(|v| v / count), gradient: gradient / count };
    let patch_radius = half_width.max(1.5);
    let (mut best, mut best_score) = (None, f64::INFINITY);
    for distance in [half_width * 2.4, half_width * 3.4, half_width * 4.6] {
        for shift in [0.0, half_width * 2.0, -half_width * 2.0] {
            for sign in [-1.0, 1.0] {
                let offset = (normal.0 * distance * sign + tangent.0 * shift, normal.1 * distance * sign + tangent.1 * shift);
                let (x, y) = (center.0 + offset.0, center.1 + offset.1);
                if !scan.inside(x, y) { continue; }
                let Some(stats) = scan.patch(x, y, patch_radius) else { continue };
                let score = stats.difference(&target);
                if score < best_score { best_score = score; best = Some(Donor { offset, mean: stats.color }); }
            }
        }
    }
    best
}

fn average(colors: &[Color]) -> Option<Color> {
    if colors.is_empty() { return None; }
    let mut total = [0.0; 3];
    for c in colors { for i in 0..3 { total[i] += c[i]; } }
    Some(total.map(|v| v / colors.len() as f64))
}

fn blend<T: Sample>(pixel: &mut [T], color: Color, mask: f64) {
    let scale = T::WHITE / 255.0;
    for (sample, color) in pixel.iter_mut().zip(color) {
        let value = sample.code() as f64 / scale * (1.0 - mask) + color * mask;
        *sample = T::from_value(clamp(value, 0.0, 255.0) * scale);
    }
}

enum Plan {
    Spot { center: Point, radius: f64, reach: f64, sigma_squared: f64, detected: bool, samples: Vec<Boundary>, patch: Point, mean: Option<Color> },
    Path { path: Vec<Point>, half_widths: Vec<f64>, fallback: f64, donors: Vec<Option<Donor>>, reach: f64 },
}

/// One mark, measured on the untouched scan. Its rows can then be repaired in
/// any order, or at the same time.
pub struct Repair<'a, T> { scan: Scan<'a, T>, plan: Plan, left: f64, right: f64, pub top: usize, pub bottom: usize }

impl<'a, T: Sample> Repair<'a, T> {
    /// Nothing when there is nothing around the mark to repair it with.
    pub fn new(pixels: Pixels<'a, T>, mark: &Mark) -> Option<Self> {
        let (width, height) = (pixels.width(), pixels.height());
        Self::plan(Scan { pixels, area: Area { x: 0, y: 0, width, height }, width, height }, mark)
    }

    /// The same on a part of an image, `mark.area` or more.
    pub fn within(pixels: Pixels<'a, T>, area: Area, width: usize, height: usize, mark: &Mark) -> Result<Option<Self>, CoreError> {
        let needed = mark.area(width, height);
        let covers = |start: usize, size: usize, from: usize, count: usize, limit: usize| start <= from && start + size >= from + count && start + size <= limit;
        if (pixels.width(), pixels.height()) != (area.width, area.height)
            || !covers(area.x, area.width, needed.x, needed.width, width) || !covers(area.y, area.height, needed.y, needed.height, height) {
            return Err(CoreError::BadDustRequest);
        }
        Ok(Self::plan(Scan { pixels, area, width, height }, mark))
    }

    fn plan(scan: Scan<'a, T>, mark: &Mark) -> Option<Self> {
        let (width, height) = (scan.width, scan.height);
        let radius = mark.radius_px(width, height);
        let (plan, xs, ys, padding) = match &mark.shape {
            Shape::Spot { center } => {
                let center = scan.limit(center.0 * width as f64, center.1 * height as f64);
                let samples = boundary_samples(&scan, center.0, center.1, radius);
                let stats = boundary_stats(&samples)?;
                let patch = best_patch(&scan, center.0, center.1, radius, &stats);
                let mean = scan.patch(center.0 + patch.0, center.1 + patch.1, radius).map(|s| s.color);
                let (feather, reach, padding) = if mark.manual { (0.4, 1.02, 1.12) } else { (0.48, 1.12, 1.35) };
                let sigma = (radius * feather).max(0.5);
                (Plan::Spot { center, radius, reach: radius * reach, sigma_squared: sigma * sigma, detected: mark.detected, samples, patch, mean },
                    (center.0, center.0), (center.1, center.1), (radius * padding).ceil())
            }
            Shape::Path { points, .. } => {
                let path: Vec<Point> = points.iter().map(|p| scan.limit(p.0 * width as f64, p.1 * height as f64)).collect();
                if path.len() < 2 { return None; }
                let half_widths = mark.half_widths(width, height);
                let widest = half_widths.iter().copied().fold(radius, f64::max);
                let donors = path.iter().enumerate().map(|(i, point)| {
                    let (previous, next) = (path[i.saturating_sub(1)], path[(i + 1).min(path.len() - 1)]);
                    let along = (next.0 - previous.0, next.1 - previous.1);
                    let length = hypot(along.0, along.1);
                    let tangent = if length > 0.0 { (along.0 / length, along.1 / length) } else { (1.0, 0.0) };
                    find_donor(&scan, *point, (-tangent.1, tangent.0), tangent, half_widths[i])
                }).collect();
                let range = |of: fn(&Point) -> f64| (path.iter().map(of).fold(f64::INFINITY, f64::min), path.iter().map(of).fold(f64::NEG_INFINITY, f64::max));
                let (xs, ys) = (range(|p| p.0), range(|p| p.1));
                let reach = widest + (widest * 0.6).max(0.75) * FEATHER_CUTOFF;
                (Plan::Path { path, half_widths, fallback: radius, donors, reach }, xs, ys, (widest * (1.0 + FEATHER_CUTOFF * 0.6) + 2.0).ceil())
            }
        };
        let (left, top) = scan.limit((xs.0 - padding).floor(), (ys.0 - padding).floor());
        let (right, bottom) = scan.limit((xs.1 + padding).ceil(), (ys.1 + padding).ceil());
        Some(Repair { scan, plan, left, right, top: top as usize, bottom: bottom as usize })
    }

    /// Repairs one row between `top` and `bottom`; `row` is as wide as the pixels
    /// given above.
    pub fn row(&self, y: usize, row: &mut [T]) {
        let fy = y as f64;
        match &self.plan {
            Plan::Spot { .. } => for x in self.left as usize..=self.right as usize { self.spot_pixel(x, fy, row); },
            Plan::Path { path, reach, .. } => for (first, last) in row_spans(path, fy, *reach, self.left, self.right) {
                for x in first as usize..=last as usize { self.path_pixel(x, fy, row); }
            },
        }
    }

    fn textured(&self, smooth: Color, x: f64, y: f64, mean: Color) -> Color {
        let source = self.scan.at(x as usize, y as usize);
        std::array::from_fn(|i| smooth[i] + (source[i] - mean[i]))
    }

    fn spot_pixel(&self, column: usize, y: f64, row: &mut [T]) {
        let Plan::Spot { center, radius, reach, sigma_squared, detected, samples, patch, mean } = &self.plan else { return };
        let x = column as f64;
        let distance = hypot(x - center.0, y - center.1);
        if distance > *reach { return; }
        // Detected marks are centred and measured, so the whole defect is replaced
        // and only the rim fades. A plain bell would leave a faint ring of dust.
        // Marks set by hand keep it: they are rarely centred.
        let mask = if *detected {
            let beyond = (distance - radius * 0.62).max(0.0);
            let rim = (radius * 0.22).max(0.5);
            exp(-(beyond * beyond) / (2.0 * rim * rim))
        } else {
            exp(-(distance * distance) / (2.0 * sigma_squared))
        };
        let Some(smooth) = interpolate(samples, x, y) else { return };
        let (sx, sy) = (round(x + patch.0), round(y + patch.1));
        let color = match mean {
            Some(mean) if self.scan.inside(sx, sy) => self.textured(smooth, sx, sy, *mean),
            _ => smooth,
        };
        let at = (column - self.scan.area.x) * self.scan.pixels.stride();
        blend(&mut row[at..at + 3], color, mask);
    }

    fn path_pixel(&self, column: usize, y: f64, row: &mut [T]) {
        let Plan::Path { path, half_widths, fallback, donors, .. } = &self.plan else { return };
        let x = column as f64;
        let Some(segment) = nearest_segment(path, x, y) else { return };
        let half_width = (half_widths[segment.index - 1] * (1.0 - segment.t) + half_widths[segment.index] * segment.t).max(*fallback);
        let feather = (half_width * 0.6).max(0.75);
        if segment.distance > half_width + feather * FEATHER_CUTOFF { return; }
        let (foot, tangent) = (segment.foot, segment.tangent);
        let normal = (-tangent.1, tangent.0);
        let mut sides: [Vec<Color>; 2] = [Vec::with_capacity(9), Vec::with_capacity(9)];
        // Several samples along the hair, so that single grains do not turn into
        // streaks where the sides of a bend converge.
        for offset in [half_width * 1.4, half_width * 1.9, half_width * 2.35] {
            for shift in [-0.7, 0.0, 0.7] {
                for (side, sign) in sides.iter_mut().zip([-1.0, 1.0]) {
                    let sx = foot.0 + normal.0 * offset * sign + tangent.0 * half_width * shift;
                    let sy = foot.1 + normal.1 * offset * sign + tangent.1 * half_width * shift;
                    if is_near(path, sx, sy, half_width * 1.2) { continue; }
                    if let Some(sample) = self.scan.sample(sx, sy) { side.push(sample); }
                }
            }
        }
        let means: Vec<Color> = sides.iter().filter_map(|side| average(side)).collect();
        let Some(smooth) = average(&means) else { return };
        let mut color = smooth;
        if let Some(donor) = &donors[if segment.t < 0.5 { segment.index - 1 } else { segment.index }] {
            // On a curved hair the donor can fall on the hair itself, which would
            // paste a faint copy of it beside the repair.
            let (sx, sy) = (round(x + donor.offset.0), round(y + donor.offset.1));
            if !is_near(path, sx, sy, half_width * 1.3) && self.scan.inside(sx, sy) { color = self.textured(smooth, sx, sy, donor.mean); }
        }
        let mask = if segment.distance <= half_width { 1.0 } else {
            let beyond = segment.distance - half_width;
            exp(-(beyond * beyond) / (2.0 * feather * feather))
        };
        let at = (column - self.scan.area.x) * self.scan.pixels.stride();
        blend(&mut row[at..at + 3], color, mask);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Channels;

    const SPOT: Shape = Shape::Spot { center: (0.5, 0.5) };

    fn apply<T: Sample>(data: &[T], width: usize, height: usize, channels: Channels, mark: &Mark) -> Vec<T> {
        let mut result = data.to_vec();
        let stride = width * channels as usize;
        if let Some(repair) = Repair::new(Pixels::new(data, width, height, channels).unwrap(), mark) {
            for y in repair.top..=repair.bottom { repair.row(y, &mut result[y * stride..][..stride]); }
        }
        result
    }

    fn repaired(mark: Mark) -> (Vec<u16>, Vec<u16>) {
        let (width, height) = (80, 60);
        let mut scan = vec![30000u16; width * height * 3];
        for y in 27..33 { for x in 37..43 { scan[(y * width + x) * 3..][..3].fill(2000); } }
        let result = apply(&scan, width, height, Channels::Rgb, &mark);
        (scan, result)
    }

    #[test]
    fn a_detected_speck_disappears_and_the_rest_stays() {
        let (scan, result) = repaired(Mark { shape: SPOT, radius: 0.08, manual: false, detected: true });
        assert!(result[(30 * 80 + 40) * 3].abs_diff(30000) < 300);
        assert_eq!(scan[..80 * 3 * 10], result[..80 * 3 * 10]);
    }

    #[test]
    fn a_path_covers_its_whole_length() {
        let (_, result) = repaired(Mark { shape: Shape::Path { points: vec![(0.4, 0.5), (0.6, 0.5)], widths: vec![] }, radius: 0.05, manual: true, detected: false });
        for x in 37..43 { assert!(result[(30 * 80 + x) * 3].abs_diff(30000) < 300, "column {x}"); }
    }

    #[test]
    fn marks_at_the_corner_are_safe() {
        repaired(Mark { shape: Shape::Spot { center: (0.0, 1.0) }, radius: 0.2, manual: true, detected: false });
        repaired(Mark { shape: Shape::Path { points: vec![(0.0, 0.0), (1.0, 1.0)], widths: vec![0.1] }, radius: 0.2, manual: false, detected: true });
    }

    #[test]
    fn a_part_of_the_image_is_enough_and_opacity_stays() {
        let (width, height) = (311, 207);
        let data: Vec<u8> = (0..width * height * 4).map(|at| if at % 4 == 3 { 77 } else { (90 + at / 4 % width / 4 + at * 7919 % 31) as u8 }).collect();
        for i in 0..240usize {
            let at = |k: usize| ((i * k) % 101) as f64 / 100.0;
            let mark = Mark {
                shape: if i % 3 == 0 { Shape::Spot { center: (at(37), at(53)) } } else {
                    let points: Vec<Point> = (0..2 + i % 6).map(|p| (at(37) + p as f64 * 0.03, at(53) + p as f64 * 0.02 * (i % 5) as f64 - 0.04)).collect();
                    Shape::Path { widths: points.iter().take(i % 4).enumerate().map(|(n, _)| 0.002 + n as f64 * 0.003).collect(), points }
                },
                radius: (i % 9) as f64 * 0.003, manual: i % 2 == 0, detected: i % 5 != 0,
            };
            let mut expected = apply(&data, width, height, Channels::Rgba, &mark);
            assert!(expected.iter().skip(3).step_by(4).all(|value| *value == 77));
            let area = mark.area(width, height);
            let cut = |from: &[u8]| (area.y..area.y + area.height).flat_map(|y| from[(y * width + area.x) * 4..][..area.width * 4].to_vec()).collect::<Vec<u8>>();
            let part = cut(&data);
            let mut result = part.clone();
            if let Some(repair) = Repair::within(Pixels::new(&part, area.width, area.height, Channels::Rgba).unwrap(), area, width, height, &mark).unwrap() {
                for y in repair.top..=repair.bottom { repair.row(y, &mut result[(y - area.y) * area.width * 4..][..area.width * 4]); }
            }
            assert_eq!(cut(&expected), result, "mark {i}");
            for y in area.y..area.y + area.height { for x in area.x..area.x + area.width { let at = (y * width + x) * 4; expected[at..at + 4].copy_from_slice(&data[at..at + 4]); } }
            assert_eq!(expected, data, "mark {i} writes outside its area");
        }
    }

    #[test]
    fn a_path_without_a_length_repairs_nothing() {
        for points in [vec![], vec![(0.5, 0.5)], vec![(-3.0, 9.0)]] {
            let mark = Mark { shape: Shape::Path { points, widths: vec![] }, radius: 0.01, manual: true, detected: false };
            let area = mark.area(100, 80);
            assert!(area.width >= 1 && area.x + area.width <= 100 && area.y + area.height <= 80);
            let data = vec![9u16; area.width * area.height * 3];
            let pixels = Pixels::new(&data, area.width, area.height, Channels::Rgb).unwrap();
            assert!(Repair::within(pixels, area, 100, 80, &mark).unwrap().is_none());
        }
    }

    #[test]
    fn a_part_that_is_too_small_is_refused() {
        let mark = Mark { shape: SPOT, radius: 0.1, manual: true, detected: false };
        let data = [0u16; 27];
        let pixels = Pixels::new(&data, 3, 3, Channels::Rgb).unwrap();
        assert!(Repair::within(pixels, Area { x: 48, y: 48, width: 3, height: 3 }, 100, 100, &mark).is_err());
    }
}
