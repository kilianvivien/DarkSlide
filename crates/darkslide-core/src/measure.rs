//! What an import measures on a negative besides its film base: how strong the
//! dye layers are against each other, stray light, and the starting tone. A few
//! pixels are enough, so callers may pick them themselves.

use serde::{Deserialize, Serialize};

use crate::color::{ColorSpace, InputProfile, Transfer};
use crate::films::DENSITY;
use crate::math::{log10, log2, pow, round};
use crate::pixels::{Channels, Pixels};
use crate::recipe::{
    choose_balance, density_of, BalanceSource, BaseEvidence, DensityBalance, FilmBase, Rgb, Settings, Triple, DENSITY_EPSILON,
    EXPOSURE_UNITS_PER_STOP, MAX_OFFSET_BLUE, MAX_OFFSET_RED,
};

const EVEN_SAMPLES: usize = 50_000;
const GRID_SAMPLES: f64 = 60_000.0;

/// Pixels of a scan as RGB codes. `getSampleSteps` in `scanSamples.ts` must
/// choose the same ones.
#[derive(Debug, Clone, Copy)]
pub struct Samples<'a> {
    /// Every so many pixels, counted along the rows.
    pub even: &'a [u16],
    /// Evenly spread in both directions, row by row.
    pub grid: &'a [u16],
    pub columns: usize,
    pub rows: usize,
    /// 255 or 65535.
    pub white: f64,
}

impl Samples<'_> {
    pub fn fits(&self) -> bool { self.columns > 0 && self.rows > 0 && self.columns.checked_mul(self.rows).and_then(|count| count.checked_mul(3)) == Some(self.grid.len()) }
}

/// What a balance is chosen from: the pixels, and how they are stored.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Reading {
    #[serde(default)]
    pub profile: InputProfile,
    /// Largest scale of red and blue that counts as measured.
    #[serde(default = "largest_scale")]
    pub limit: f64,
}

/// Outside of these a measurement failed. It is refused, not cut off.
const SMALLEST_SCALE: f64 = 0.4;
pub(crate) fn largest_scale() -> f64 { 2.0 }

/// Denser than this above the base is sensor noise, or clipped.
const LEAST_TRANSMITTANCE: f64 = 1e-3;
const LEAST_LIGHT: f64 = 1e-5;
/// Below this range a frame is flat (fog, or empty film).
const LEAST_SPREAD: f64 = 0.05;
/// Green density of the brightest tones: a negative is fully thin at the first
/// and not at all from the second.
const THIN_HIGHLIGHT: [f64; 2] = [0.55, 0.65];
const THIN_MAX_MAGENTA: f64 = 0.06;
/// Density above the film base from which something is the opaque holder.
const HOLDER: f64 = 2.2;

struct PictureArea { densities: Vec<f32>, left: usize, right: usize, top: usize, bottom: usize }

/// The picture is what is left without the holder and a margin along the edges
/// of the film.
fn picture_area(samples: &Samples, base_green: f64, transfer: Transfer) -> PictureArea {
    let Samples { grid, columns, rows, white, .. } = *samples;
    let base = transfer.decode(base_green / 255.0).clamp(1e-6, 1.0);
    let mut densities = vec![0f32; columns * rows];
    let (mut in_column, mut in_row) = (vec![0u32; columns], vec![0u32; rows]);
    for (index, pixel) in grid.chunks_exact(3).enumerate() {
        let density = -log10(transfer.decode(pixel[1] as f64 / white).max(1e-6) / base);
        densities[index] = density as f32;
        if density < HOLDER { in_column[index % columns] += 1; in_row[index / columns] += 1; }
    }
    let extent = |counts: &[u32]| {
        let enough = counts.iter().max().map_or(0.0, |most| *most as f64 * 0.6);
        let first = counts.iter().position(|count| *count as f64 >= enough).unwrap_or(0);
        let last = counts.iter().rposition(|count| *count as f64 >= enough).unwrap_or(0);
        let margin = (last - first + 1) as f64 * 0.06;
        ((first as f64 + margin).ceil() as usize, (last as f64 - margin).floor().max(0.0) as usize)
    };
    let ((left, right), (top, bottom)) = (extent(&in_column), extent(&in_row));
    PictureArea { densities, left, right, top, bottom }
}

impl PictureArea {
    /// Places in the grid.
    fn places(&self, columns: usize) -> impl Iterator<Item = usize> + '_ {
        (self.top..=self.bottom).flat_map(move |row| (self.left..=self.right).map(move |column| row * columns + column))
    }
}

/// Density above the film base that the brightest percent of the picture reaches.
fn highlight_density(samples: &Samples, base_green: f64, base: Triple, transfer: Transfer) -> Triple {
    let area = picture_area(samples, base_green, transfer);
    let mut picture: [Vec<f64>; 3] = Default::default();
    for place in area.places(samples.columns).filter(|place| (area.densities[*place] as f64) < HOLDER) {
        for c in 0..3 { picture[c].push(-log10(transfer.decode(samples.grid[place * 3 + c] as f64 / samples.white).max(DENSITY_EPSILON) / base[c])); }
    }
    picture.map(|mut values| {
        if values.is_empty() { return 0.0; }
        let index = ((values.len() - 1) as f64 * 0.99) as usize;
        *values.select_nth_unstable_by(index, f64::total_cmp).1
    })
}

/// Compares the density range of the dye layers.
pub fn density_balance(samples: &Samples, film_base: Rgb, reading: &Reading) -> DensityBalance {
    let transfer = reading.profile.transfer();
    let codes = film_base.codes();
    let base = codes.map(|code| transfer.decode(code / 255.0).clamp(DENSITY_EPSILON, 1.0));
    // Relative to the base: through an orange mask all of blue lies below 2% of
    // the light, and a fixed floor there refused every pixel.
    let floor = base.map(|v| (v * LEAST_TRANSMITTANCE).max(LEAST_LIGHT));
    let mut densities: [Vec<f64>; 3] = Default::default();
    for pixel in samples.even.chunks_exact(3) {
        let light = [pixel[0], pixel[1], pixel[2]].map(|code| transfer.decode(code as f64 / samples.white));
        if (0..3).any(|c| light[c] < floor[c]) || light.iter().all(|v| *v > 0.98) { continue; }
        let density: Triple = std::array::from_fn(|c| -log10((light[c] / base[c]).max(DENSITY_EPSILON)));
        if density.iter().all(|v| *v > 0.0) { for c in 0..3 { densities[c].push(density[c]); } }
    }
    let count = densities[0].len();
    if count < 100 { return DensityBalance::neutral(BalanceSource::AutoHistogram); }
    for values in &mut densities { values.sort_unstable_by(f64::total_cmp); }

    // The range of a layer, not its mean: a mean moves with every error of the
    // base (a few points changed the blue scale by about 15%).
    let band = |c: usize, from: f64, to: f64| {
        let start = (count as f64 * from) as usize;
        let end = ((count as f64 * to) as usize).max(start + 1);
        densities[c][start..end].iter().sum::<f64>() / (end - start) as f64
    };
    let spread = |c: usize| band(c, 0.75, 0.95) - band(c, 0.05, 0.25);
    let green = spread(1);
    let refused = DensityBalance::neutral(BalanceSource::ClampRejected);
    if green < LEAST_SPREAD { return refused; }
    let [scale_r, scale_b] = [0, 2].map(|c| green / spread(c).max(DENSITY_EPSILON));
    // A large tilt from few pixels is no better than one that is out of range.
    let failed = |scale: f64| scale < SMALLEST_SCALE || scale > reading.limit || count < 1000 && (scale - 1.0).abs() > 0.25;
    if failed(scale_r) || failed(scale_b) { return refused; }

    // Scaling around the base leaves what the channels differ by at the thin
    // end. Only a balance measured on the scan applies it, see
    // `Recipe::density_inversion`.
    let low = band(1, 0.05, 0.25);
    let top = highlight_density(samples, codes[1], base, transfer);
    let [thin, normal] = THIN_HIGHLIGHT;
    let thinness = if top[1] > 0.0 { ((normal - top[1]) / (normal - thin)).clamp(0.0, 1.0) } else { 0.0 };
    // The thin end of a thin negative is a large part of its range, so adding red
    // or blue there tints the picture. Taking some away stays.
    let settle = |offset: f64, most: f64| if offset > 0.0 && thinness > 0.0 { offset.min(most) * (1.0 - thinness) } else { offset };
    let offset_r = settle(low - scale_r * band(0, 0.05, 0.25), MAX_OFFSET_RED);
    let offset_b = settle(low - scale_b * band(2, 0.05, 0.25), MAX_OFFSET_BLUE);
    // The brightest tones of thin film can end up magenta: red and blue both
    // above green. Light is warm or cool, but hardly ever that, so the share
    // they have in common comes off.
    let magenta = if thinness > 0.0 {
        let red = scale_r * top[0] + offset_r.clamp(-MAX_OFFSET_RED, MAX_OFFSET_RED) - top[1];
        let blue = scale_b * top[2] + offset_b.clamp(-MAX_OFFSET_BLUE, MAX_OFFSET_BLUE) - top[1];
        thinness * red.min(blue).clamp(0.0, THIN_MAX_MAGENTA)
    } else { 0.0 };
    let less = |scale: f64, top: f64| if magenta == 0.0 { scale } else { scale - magenta / top };
    DensityBalance {
        scale_r: less(scale_r, top[0]), scale_g: 1.0, scale_b: less(scale_b, top[2]), source: BalanceSource::AutoHistogram,
        offset_r: Some(offset_r), offset_b: Some(offset_b),
    }
}

/// The same on a whole 8-bit RGBA picture.
fn balance_of(picture: &Pixels<u8>, film_base: Rgb, reading: &Reading) -> DensityBalance {
    let (width, height) = (picture.width(), picture.height());
    let codes = |index: usize| picture.at(index % width, index / width).map(|code| code as u16);
    let even: Vec<u16> = (0..width * height).step_by((width * height / EVEN_SAMPLES).max(1)).flat_map(codes).collect();
    let step = round(((width * height) as f64 / GRID_SAMPLES).sqrt()).max(1.0) as usize;
    let grid: Vec<u16> = (0..height).step_by(step).flat_map(|y| (0..width).step_by(step).flat_map(move |x| codes(y * width + x))).collect();
    let samples = Samples { even: &even, grid: &grid, columns: width.div_ceil(step), rows: height.div_ceil(step), white: 255.0 };
    density_balance(&samples, film_base, reading)
}

const CRUSH_SAMPLES: usize = 20_000;
const CRUSHED: f64 = 8.0 / 255.0;

/// Whether a film base would turn most of a picture black.
fn crushes(picture: &Pixels<u8>, base: Triple, scale: Triple, profile: &InputProfile) -> bool {
    let transfer = profile.transfer();
    // One answer for each code of each channel.
    let black: [Vec<bool>; 3] = std::array::from_fn(|c| {
        let zero = density_of(base[c].clamp(1.0, 255.0) / 255.0, transfer);
        (0..256).map(|code| {
            let density = (density_of(code as f64 / 255.0, transfer) - zero).max(0.0) * scale[c];
            1.0 - pow(10.0, -density / DENSITY.positive_gamma) <= CRUSHED
        }).collect()
    });
    let count = picture.width() * picture.height();
    let step = (count / CRUSH_SAMPLES).max(1);
    let (mut lost, mut channels) = (0usize, [0usize; 3]);
    for index in (0..count).step_by(step) {
        let codes = picture.at(index % picture.width(), index / picture.width());
        let dark: [bool; 3] = std::array::from_fn(|c| black[c][codes[c]]);
        for c in 0..3 { channels[c] += dark[c] as usize; }
        lost += (dark == [true; 3]) as usize;
    }
    let share = |number: usize| number as f64 / count.div_ceil(step) as f64;
    // In its own P3 primaries, a base darker than most of the frame can take two
    // channels while the third hides it. Film cannot be clearer than its base.
    share(lost) > DENSITY.film_base_confidence.max_crushed_fraction
        || profile.is(ColorSpace::DisplayP3) && channels.iter().filter(|number| share(**number) > 0.5).count() >= 2
}

/// A bright tone of the whole picture: too light as a film base rather than too dark.
fn bright_tone(picture: &Pixels<u8>) -> Rgb {
    const SAMPLES: f64 = 260_000.0;
    let (width, height) = (picture.width(), picture.height());
    let step = round(((width * height) as f64 / SAMPLES).sqrt()).max(1.0) as usize;
    let mut counts = [[0usize; 256]; 3];
    for y in (0..height).step_by(step) { for x in (0..width).step_by(step) {
        for (counts, code) in counts.iter_mut().zip(picture.at(x, y)) { counts[code] += 1; }
    } }
    let total = width.div_ceil(step) * height.div_ceil(step);
    let wanted = ((total as f64 * 0.995) as usize).min(total - 1);
    counts.map(|counts| {
        let mut before = 0;
        counts.iter().position(|count| { before += count; before > wanted }).unwrap_or(255).max(1) as f64
    }).into()
}

/// A film base with the balance measured on it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Calibration { pub estimate: FilmBase, pub density_balance: Option<DensityBalance> }

/// A safe film base with its own balance, where the one that was found would
/// crush the picture. None if it is fine. `picture` may be small.
pub fn guard(picture: &Pixels<u8>, found: Calibration, reading: &Reading) -> Option<Calibration> {
    let scale = choose_balance(true, None, found.density_balance, None).scales();
    if !crushes(picture, found.estimate.sample.codes(), scale, &reading.profile) { return None; }
    let sample = bright_tone(picture);
    Some(Calibration {
        estimate: FilmBase { sample, source: BaseEvidence::LowConfidence, confidence: 0.0, rejected_candidates: found.estimate.rejected_candidates, clamped: true },
        density_balance: Some(balance_of(picture, sample, reading)),
    })
}

/// Stray light, read from the opaque holder: what it shows above black. Without
/// a holder there is no evidence: the darkest part of the picture is then a
/// highlight, and the answer is zero.
pub fn flare(picture: &Pixels<u8>, film_base: Option<Rgb>, profile: &InputProfile) -> Triple {
    let total = picture.width() * picture.height();
    let few = (total as f64 * 0.005).ceil() as usize;
    let mut counts = [[0usize; 256]; 3];
    for y in 0..picture.height() { for codes in picture.run(0, y, picture.width()) { for c in 0..3 { counts[c][codes[c]] += 1; } } }
    let tone = |c: usize, target: usize| {
        let mut before = 0;
        counts[c].iter().position(|count| { before += count; before >= target }).unwrap_or(255) as f64
    };
    let darkest: Triple = std::array::from_fn(|c| tone(c, few));
    let clear = film_base.map_or_else(|| std::array::from_fn(|c| tone(c, total - few)), Rgb::codes);
    let transfer = profile.transfer();
    let opaque = (0..3).all(|c| transfer.decode(darkest[c] / 255.0) <= transfer.decode(clear[c] / 255.0) * pow(10.0, -HOLDER));
    if opaque { darkest } else { [0.0; 3] }
}

/// Green densities above the film base between which the picture lies.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct ToneRange { pub low: f64, pub high: f64 }

/// Added to the starting settings of one negative.
#[derive(Debug, Clone, Copy, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StartupTone {
    pub exposure: f64,
    pub black_point: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub contrast: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub saturation: Option<f64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Tone { pub tone_range: Option<ToneRange>, pub startup_tone: StartupTone }

const CLEAR_FILM: f64 = 0.03;

/// The density range of the picture, and the starting tone fitted to it.
/// Measured on green: it carries most of the brightness, and the others are
/// balanced to it. Clear film, bare light and the holder are left out.
pub fn tone(samples: &Samples, film_base: Option<FilmBase>, profile: &InputProfile) -> Tone {
    let tone_range = film_base.and_then(|film_base| {
        let area = picture_area(samples, film_base.sample.g, profile.transfer());
        let mut picture: Vec<f64> = area.places(samples.columns).map(|place| area.densities[place] as f64)
            .filter(|density| *density > CLEAR_FILM && *density < HOLDER).collect();
        if picture.len() < 100 { return None; }
        picture.sort_unstable_by(f64::total_cmp);
        let at = |share: f64| picture[((picture.len() - 1) as f64 * share) as usize];
        Some(ToneRange { low: at(0.01), high: at(0.99) })
    });
    let trusted = film_base.is_some_and(|base| base.source != BaseEvidence::LowConfidence && base.confidence >= DENSITY.film_base_confidence.reject);
    Tone { tone_range, startup_tone: tone_range.filter(|_| trusted).map_or_else(StartupTone::default, fit_tone) }
}

/// Where the picture's first and last percent should land after exposure and
/// levels, before the preset's own contrast and shoulder.
const SHADOW: f64 = 0.08;
const HIGHLIGHT: f64 = 0.82;
/// Limits keep a foggy morning foggy and a night scene dark. Well-exposed
/// negatives need up to about 30; only thin ones reach further.
const EXPOSURE_RANGE: [f64; 2] = [-10.0, 72.0];
const MAX_BLACK_POINT: f64 = 40.0;
/// A thin negative holds the picture in a small density range. Stretching that to
/// a full one stretches grain and colour differences as much, so part of it is
/// taken back. Starts above what a well-exposed negative needs, also when no
/// clear film is visible and the base is only estimated (37).
const THIN_EXPOSURE: [f64; 2] = [40.0, 55.0];
/// Softer contrast darkens the highlights, so exposure goes up with it, and
/// further on the very thinnest film.
const THIN_EXTRA_EXPOSURE: f64 = 12.0;
const THIN_EXTRA_EXPOSURE_MAX: f64 = 22.0;
/// Also in `rawImport.ts`, for matching a roll.
const THIN_CONTRAST: f64 = -24.0;
const THIN_SATURATION: f64 = -20.0;

/// Only starting values are chosen, so every one can be changed.
pub fn fit_tone(range: ToneRange) -> StartupTone {
    let light = Transfer::Srgb;
    let positive = |density: f64| light.decode(1.0 - pow(10.0, -density / DENSITY.positive_gamma));
    let (shadow, highlight) = (positive(range.low), positive(range.high));
    if highlight <= 0.0 { return StartupTone::default(); }
    let Settings { black_point: default_black, white_point, .. } = Settings::default();
    let white = white_point / 255.0;
    let (mut exposure, mut black_point) = (0.0, 0.0);
    // A higher black point lowers the highlights a little and the other way
    // round, so the two settle together.
    for _ in 0..4 {
        let black = (default_black + black_point) / 255.0;
        let target = black + HIGHLIGHT * (white - black);
        exposure = (EXPOSURE_UNITS_PER_STOP * log2(light.decode(target) / highlight)).clamp(EXPOSURE_RANGE[0], EXPOSURE_RANGE[1]);
        let level = light.encode(shadow * pow(2.0, exposure / EXPOSURE_UNITS_PER_STOP));
        let wanted = (level - SHADOW * white) / (1.0 - SHADOW);
        black_point = (wanted * 255.0 - default_black).clamp(0.0, MAX_BLACK_POINT);
    }
    let beyond = ((exposure - THIN_EXPOSURE[0]) / (THIN_EXPOSURE[1] - THIN_EXPOSURE[0])).max(0.0);
    let thinness = beyond.min(1.0);
    let thin = |change: f64| (thinness > 0.0).then(|| round(change * thinness));
    StartupTone {
        exposure: round(exposure + (THIN_EXTRA_EXPOSURE * beyond).min(THIN_EXTRA_EXPOSURE_MAX)).min(100.0),
        black_point: round(black_point), contrast: thin(THIN_CONTRAST), saturation: thin(THIN_SATURATION),
    }
}

/// Red, green, blue and brightness, 256 counts each, of 8-bit RGBA.
pub fn count_tones(pixels: &[u8], counts: &mut [f64; 1024]) {
    for pixel in pixels.chunks_exact(4) {
        let [r, g, b] = [pixel[0], pixel[1], pixel[2]].map(usize::from);
        let brightness = round(0.299 * r as f64 + 0.587 * g as f64 + 0.114 * b as f64) as usize;
        for place in [r, 256 + g, 512 + b, 768 + brightness] { counts[place] += 1.0; }
    }
}

/// 8-bit RGBA, as pictures come from the interface.
pub fn picture(pixels: &[u8], width: usize, height: usize) -> Option<Pixels<'_, u8>> { Pixels::new(pixels, width, height, Channels::Rgba).ok() }

#[cfg(test)]
mod tests {
    use super::*;

    fn estimate(sample: Triple) -> FilmBase {
        FilmBase { sample: sample.into(), source: BaseEvidence::OuterBorder, confidence: 0.9, rejected_candidates: 2.0, clamped: false }
    }
    fn plain() -> Reading { Reading { profile: InputProfile::default(), limit: largest_scale() } }

    #[test]
    fn a_base_that_is_far_too_dark_is_replaced() {
        let data: Vec<u8> = (0..64 * 48).flat_map(|i| [150 + (i % 60) as u8, 130 + (i % 50) as u8, 110 + (i % 40) as u8, 255]).collect();
        let small = picture(&data, 64, 48).unwrap();
        let found = |sample| Calibration { estimate: estimate(sample), density_balance: None };
        assert_eq!(guard(&small, found([225.0, 190.0, 160.0]), &plain()), None);
        let safe = guard(&small, found([60.0, 50.0, 40.0]), &plain()).unwrap();
        assert_eq!((safe.estimate.source, safe.estimate.rejected_candidates, safe.estimate.clamped), (BaseEvidence::LowConfidence, 2.0, true));
        assert_eq!(safe.estimate.sample.codes(), [209.0, 179.0, 149.0]);
        assert!(safe.density_balance.is_some());
    }

    #[test]
    fn a_flat_or_tiny_picture_is_not_measured() {
        let data = [120u8, 100, 80, 255].repeat(4);
        let reading = plain();
        assert_eq!(balance_of(&picture(&data, 2, 2).unwrap(), [230.0, 180.0, 140.0].into(), &reading), DensityBalance::neutral(BalanceSource::AutoHistogram));
        let data = [120u8, 100, 80, 255].repeat(40 * 40);
        assert_eq!(balance_of(&picture(&data, 40, 40).unwrap(), [230.0, 180.0, 140.0].into(), &reading).source, BalanceSource::ClampRejected);
        let samples = Samples { even: &[], grid: &[300; 3], columns: 1, rows: 1, white: 65535.0 };
        assert!(samples.fits());
        assert_eq!(tone(&samples, Some(estimate([230.0, 180.0, 140.0])), &InputProfile::default()).tone_range, None);
    }

    #[test]
    fn thin_film_starts_brighter_and_softer() {
        let normal = fit_tone(ToneRange { low: 0.1, high: 1.1 });
        let thin = fit_tone(ToneRange { low: 0.02, high: 0.2 });
        assert!(normal.contrast.is_none() && thin.exposure > normal.exposure);
        assert_eq!((thin.contrast, thin.saturation), (Some(THIN_CONTRAST), Some(THIN_SATURATION)));
    }
}
