//! Bayer demosaic that adapts to each scan.
//!
//! Usual methods assume that red, green and blue share their fine detail. A
//! film scan breaks that: behind an orange mask the channels sit at very
//! different levels and slopes, and colour film has separate grain in each
//! layer, while on B&W film the channels agree almost completely. So:
//!
//! 1. Work in density, with red and blue fitted to green.
//! 2. Shrink the mosaic to half size, where all three colours are known.
//! 3. On that picture, fit the linear filters that best predict the missing
//!    colours from a 7x7 neighbourhood, and use them on the full mosaic.
//!
//! Measured samples pass through unchanged.
use rayon::prelude::*;

type Rgb = [f32; 3];

const RADIUS: usize = 3;
const SIZE: usize = 2 * RADIUS + 1;
const TAPS: usize = SIZE * SIZE;
// Even, so that padding keeps every sample on its own colour.
const PAD: usize = 4;
// Keeps the logarithm calm in the noise below the darkest film.
const NOISE_FLOOR: f32 = 5e-4;
const CLIPPED: f32 = 0.98;
const MAX_TRAINING_SAMPLES: usize = 700_000;
const MIN_TRAINING_SAMPLES: usize = 4_000;
const RIDGE: f64 = 1e-3;

/// Density scale of one channel, as offset and slope against green.
#[derive(Clone, Copy)]
struct Scale {
    offset: f32,
    slope: f32,
}

impl Scale {
    fn forward(self, value: f32) -> f32 {
        ((value.max(0.0) + NOISE_FLOOR).ln() - self.offset) / self.slope
    }
    fn back(self, value: f32) -> f32 {
        ((value * self.slope + self.offset).exp() - NOISE_FLOOR).max(0.0)
    }
}

/// The two colours a photosite did not record.
fn missing(color: usize) -> [usize; 2] {
    match color {
        0 => [1, 2],
        1 => [0, 2],
        _ => [0, 1],
    }
}

/// `cfa` holds the colours (0 red, 1 green, 2 blue) at (0,0) (0,1) (1,0) (1,1).
/// Returns nothing when the scan is too small or uniform to learn from.
pub fn demosaic(mosaic: &[f32], width: usize, height: usize, cfa: [usize; 4]) -> Option<Vec<Rgb>> {
    if width < 64 || height < 64 || mosaic.len() != width * height {
        return None;
    }
    if [0, 1, 2].map(|color| cfa.iter().filter(|c| **c == color).count()) != [1, 2, 1] {
        return None;
    }
    let (reference, half_width, half_height) = half_size(mosaic, width, &cfa, height);
    let scales = fit_scales(&reference)?;
    let filters = learn(&reference, half_width, half_height, &cfa, &scales)?;

    let density: Vec<f32> = mosaic.par_iter().enumerate()
        .map(|(i, value)| scales[cfa[((i / width) & 1) * 2 + ((i % width) & 1)]].forward(*value)).collect();
    let (padded, stride) = pad(&density, width, height);
    let mut output = vec![[0.0f32; 3]; width * height];
    output.par_chunks_mut(width).enumerate().for_each_init(|| RowFilter::new(stride), |work, (y, row)| {
        work.load(&padded[(y + PAD - RADIUS) * stride..][..SIZE * stride], stride);
        for first in 0..2 {
            let phase = (y & 1) * 2 + first;
            let color = cfa[phase];
            for (filter, target) in filters[phase].iter().zip(missing(color)) {
                let sums = work.apply(filter, first, (width - first).div_ceil(2));
                for (pixel, (x, sum)) in row[first..].iter_mut().step_by(2).zip((first..).step_by(2).zip(sums)) {
                    pixel[target] = scales[target].back(keep_in_range(*sum, &padded, stride, (y + PAD) * stride + x + PAD, phase, target, &cfa));
                }
            }
            for (pixel, value) in row[first..].iter_mut().step_by(2).zip(mosaic[y * width + first..].iter().step_by(2)) {
                pixel[color] = value.max(0.0);
            }
        }
    });
    Some(output)
}

/// Runs a filter along one row at every other pixel. Splitting the lines into
/// even and odd columns puts the samples a tap needs next to each other, so
/// the compiler can work on several pixels at once. Each pixel still adds its
/// products in the same order, line by line.
struct RowFilter {
    columns: Vec<f32>,
    half: usize,
    sums: Vec<f32>,
}

impl RowFilter {
    fn new(stride: usize) -> Self {
        let half = stride.div_ceil(2);
        RowFilter { columns: vec![0.0; 2 * SIZE * half], half, sums: vec![0.0; half] }
    }
    fn load(&mut self, lines: &[f32], stride: usize) {
        for (line, split) in lines.chunks_exact(stride).zip(self.columns.chunks_exact_mut(2 * self.half)) {
            let (even, odd) = split.split_at_mut(self.half);
            even.iter_mut().zip(line.iter().step_by(2)).for_each(|(to, from)| *to = *from);
            odd.iter_mut().zip(line[1..].iter().step_by(2)).for_each(|(to, from)| *to = *from);
        }
    }
    fn apply(&mut self, filter: &Filter, first: usize, count: usize) -> &[f32] {
        let sums = &mut self.sums[..count];
        sums.fill(0.0);
        for (split, weights) in self.columns.chunks_exact(2 * self.half).zip(filter.chunks_exact(SIZE)) {
            let taps: [&[f32]; SIZE] = std::array::from_fn(|tap| {
                let column = first + PAD - RADIUS + tap;
                &split[(column & 1) * self.half + column / 2..][..count]
            });
            for (i, sum) in sums.iter_mut().enumerate() {
                for (tap, weight) in taps.iter().zip(weights) {
                    *sum += tap[i] * weight;
                }
            }
        }
        sums
    }
}

/// A linear filter overshoots beside the film holder or bare light. Allow
/// detail beyond the nearest samples of that colour, but in proportion.
fn keep_in_range(value: f32, density: &[f32], stride: usize, center: usize, phase: usize, target: usize, cfa: &[usize; 4]) -> f32 {
    let (mut low, mut high) = (f32::MAX, f32::MIN);
    for dy in 0..3usize {
        for dx in 0..3usize {
            // Offsets of -1 and +1 flip the row or column parity.
            if cfa[phase ^ (((dy ^ 1) & 1) * 2 + ((dx ^ 1) & 1))] == target {
                let sample = density[center + dy * stride + dx - stride - 1];
                low = low.min(sample);
                high = high.max(sample);
            }
        }
    }
    let margin = 0.25 + 0.25 * (high - low);
    value.clamp(low - margin, high + margin)
}

fn pad(source: &[f32], width: usize, height: usize) -> (Vec<f32>, usize) {
    let reflect = |i: usize, n: usize| {
        let i = i as isize - PAD as isize;
        (if i < 0 { -i } else if i >= n as isize { 2 * (n as isize - 1) - i } else { i }) as usize
    };
    let stride = width + 2 * PAD;
    let mut padded = vec![0.0; stride * (height + 2 * PAD)];
    padded.par_chunks_mut(stride).enumerate().for_each(|(y, row)| {
        let line = &source[reflect(y, height) * width..][..width];
        row[PAD..PAD + width].copy_from_slice(line);
        for x in (0..PAD).chain(PAD + width..stride) {
            row[x] = line[reflect(x, width)];
        }
    });
    (padded, stride)
}

/// Half-size colour picture. The 1-3-3-1 weights give every colour the same
/// centre, whatever its place in the mosaic.
fn half_size(mosaic: &[f32], width: usize, cfa: &[usize; 4], height: usize) -> (Vec<Rgb>, usize, usize) {
    const WEIGHTS: [f32; 4] = [1.0, 3.0, 3.0, 1.0];
    let (half_width, half_height) = (width / 2 - 1, height / 2 - 1);
    let mut picture = vec![[0.0; 3]; half_width * half_height];
    picture.par_chunks_mut(half_width).enumerate().for_each(|(row, line)| {
        for (column, pixel) in line.iter_mut().enumerate() {
            let mut total = [0.0; 3];
            for (dy, wy) in WEIGHTS.iter().enumerate() {
                for (dx, wx) in WEIGHTS.iter().enumerate() {
                    let color = cfa[(dy & 1) * 2 + (dx & 1)];
                    pixel[color] += wy * wx * mosaic[(row * 2 + dy) * width + column * 2 + dx];
                    total[color] += wy * wx;
                }
            }
            for (value, total) in pixel.iter_mut().zip(total) {
                *value /= total;
            }
        }
    });
    (picture, half_width, half_height)
}

fn usable(pixel: &Rgb) -> bool {
    pixel.iter().all(|value| value.is_finite() && *value < CLIPPED)
}

fn fit_scales(picture: &[Rgb]) -> Option<[Scale; 3]> {
    let mut count = 0.0f64;
    let (mut sum, mut squares) = ([0.0f64; 3], [0.0f64; 3]);
    for pixel in picture.iter().step_by(3).filter(|pixel| usable(pixel)) {
        count += 1.0;
        for color in 0..3 {
            let value = f64::from((pixel[color].max(0.0) + NOISE_FLOOR).ln());
            sum[color] += value;
            squares[color] += value * value;
        }
    }
    if count < 100.0 {
        return None;
    }
    let spread = [0, 1, 2].map(|c| (squares[c] / count - (sum[c] / count).powi(2)).max(0.0).sqrt());
    if spread.iter().any(|value| *value < 1e-3) {
        return None;
    }
    Some([0, 1, 2].map(|c| {
        let slope = (spread[c] / spread[1]).clamp(0.5, 2.0);
        Scale { offset: ((sum[c] - slope * sum[1]) / count) as f32, slope: slope as f32 }
    }))
}

type Filter = [f32; TAPS];

struct Sums {
    count: usize,
    products: Vec<f64>,
    targets: [Vec<f64>; 2],
}

impl Sums {
    fn new() -> Self {
        Sums { count: 0, products: vec![0.0; TAPS * TAPS], targets: [vec![0.0; TAPS], vec![0.0; TAPS]] }
    }
    fn add(mut self, other: &Sums) -> Self {
        self.count += other.count;
        self.products.iter_mut().zip(&other.products).for_each(|(a, b)| *a += b);
        for (mine, theirs) in self.targets.iter_mut().zip(&other.targets) {
            mine.iter_mut().zip(theirs).for_each(|(a, b)| *a += b);
        }
        self
    }
}

/// Weights of the local mean of each colour, for a window centred on `phase`.
/// Filters see differences from these means, so flat areas stay exact.
fn local_means(phase: usize, cfa: &[usize; 4]) -> ([usize; TAPS], Filter) {
    let mut colors = [0; TAPS];
    let mut weights = [0.0f32; TAPS];
    let mut total = [0.0f32; 3];
    for i in 0..TAPS {
        let (y, x) = (i / SIZE, i % SIZE);
        // RADIUS is odd: the window starts on the opposite parity.
        colors[i] = cfa[phase ^ (((y + RADIUS) & 1) * 2 + ((x + RADIUS) & 1))];
        weights[i] = 1.0 / (1.0 + (y.abs_diff(RADIUS).pow(2) + x.abs_diff(RADIUS).pow(2)) as f32);
        total[colors[i]] += weights[i];
    }
    for i in 0..TAPS {
        weights[i] /= total[colors[i]];
    }
    (colors, weights)
}

fn learn(reference: &[Rgb], width: usize, height: usize, cfa: &[usize; 4], scales: &[Scale; 3]) -> Option<[[Filter; 2]; 4]> {
    let truth: Vec<Rgb> = reference.par_iter().map(|p| [0, 1, 2].map(|c| scales[c].forward(p[c]))).collect();
    // Odd, so that every row still visits both colours of the mosaic.
    let step = (width * height).div_ceil(MAX_TRAINING_SAMPLES) | 1;
    let windows = [0, 1, 2, 3].map(|phase| local_means(phase, cfa));
    let rows: Vec<usize> = (RADIUS..height - RADIUS).collect();
    // Fixed chunks added in order: the same file always gives the same result.
    let parts: Vec<[Sums; 4]> = rows.par_chunks(height.div_ceil(24).max(1)).map(|rows| {
        let mut sums = [Sums::new(), Sums::new(), Sums::new(), Sums::new()];
        for &y in rows {
            for x in (RADIUS + (y * 7) % step..width - RADIUS).step_by(step) {
                if !usable(&reference[y * width + x]) {
                    continue;
                }
                let phase = (y & 1) * 2 + (x & 1);
                let (colors, weights) = &windows[phase];
                let mut samples = [0.0f32; TAPS];
                let mut mean = [0.0f32; 3];
                for i in 0..TAPS {
                    samples[i] = truth[(y + i / SIZE - RADIUS) * width + x + i % SIZE - RADIUS][colors[i]];
                    mean[colors[i]] += samples[i] * weights[i];
                }
                for i in 0..TAPS {
                    samples[i] -= mean[colors[i]];
                }
                let sums = &mut sums[phase];
                sums.count += 1;
                for i in 0..TAPS {
                    let value = f64::from(samples[i]);
                    for j in 0..=i {
                        sums.products[i * TAPS + j] += value * f64::from(samples[j]);
                    }
                }
                for (target, color) in sums.targets.iter_mut().zip(missing(cfa[phase])) {
                    let wanted = truth[y * width + x][color] - mean[color];
                    for i in 0..TAPS {
                        target[i] += f64::from(samples[i] * wanted);
                    }
                }
            }
        }
        sums
    }).collect();
    let mut total = [Sums::new(), Sums::new(), Sums::new(), Sums::new()];
    for part in &parts {
        let mut index = 0;
        total = total.map(|sum| { index += 1; sum.add(&part[index - 1]) });
    }

    let mut filters = [[[0.0f32; TAPS]; 2]; 4];
    for (phase, sums) in total.iter().enumerate() {
        if sums.count < MIN_TRAINING_SAMPLES / 4 {
            return None;
        }
        let (colors, weights) = &windows[phase];
        for (index, color) in missing(cfa[phase]).into_iter().enumerate() {
            let solved = solve(&sums.products, &sums.targets[index])?;
            // Fold the local means into the filter, leaving a plain weighted sum.
            let mut per_color = [0.0f32; 3];
            for i in 0..TAPS {
                per_color[colors[i]] += solved[i] as f32;
            }
            for i in 0..TAPS {
                let own = if colors[i] == color { 1.0 } else { 0.0 };
                filters[phase][index][i] = solved[i] as f32 + weights[i] * (own - per_color[colors[i]]);
            }
        }
    }
    Some(filters)
}

/// Ridge-regularised least squares by Cholesky decomposition.
fn solve(products: &[f64], target: &[f64]) -> Option<Vec<f64>> {
    let mut a = products.to_vec();
    let ridge = (0..TAPS).map(|i| a[i * TAPS + i]).sum::<f64>() / TAPS as f64 * RIDGE + 1e-9;
    for i in 0..TAPS {
        a[i * TAPS + i] += ridge;
        for j in 0..=i {
            let sum: f64 = a[i * TAPS + j] - (0..j).map(|k| a[i * TAPS + k] * a[j * TAPS + k]).sum::<f64>();
            if i == j {
                if sum.is_nan() || sum <= 0.0 {
                    return None;
                }
                a[i * TAPS + i] = sum.sqrt();
            } else {
                a[i * TAPS + j] = sum / a[j * TAPS + j];
            }
        }
    }
    let mut x = target.to_vec();
    for i in 0..TAPS {
        x[i] = (x[i] - (0..i).map(|k| a[i * TAPS + k] * x[k]).sum::<f64>()) / a[i * TAPS + i];
    }
    for i in (0..TAPS).rev() {
        x[i] = (x[i] - (i + 1..TAPS).map(|k| a[k * TAPS + i] * x[k]).sum::<f64>()) / a[i * TAPS + i];
    }
    x.iter().all(|value| value.is_finite()).then_some(x)
}

#[cfg(test)]
mod tests {
    use super::*;

    const RGGB: [usize; 4] = [0, 1, 1, 2];

    // Waves of every size, the finer the fainter, as in a photograph, with the
    // channel levels of an orange mask.
    fn film(width: usize, height: usize) -> Vec<Rgb> {
        let waves: Vec<[f32; 4]> = (0..40).map(|i| {
            let frequency = 0.03 * 1.09f32.powi(i);
            let angle = i as f32 * 2.4;
            [frequency * angle.cos(), frequency * angle.sin(), angle * 1.7, 0.006 / frequency]
        }).collect();
        (0..width * height).map(|i| {
            let (x, y) = ((i % width) as f32, (i / width) as f32);
            let density = 0.8 + waves.iter().map(|w| w[3] * (w[0] * x + w[1] * y + w[2]).sin()).sum::<f32>();
            [0.8, 0.5, 0.2].map(|level: f32| level * 10f32.powf(-density))
        }).collect()
    }

    fn mosaic(picture: &[Rgb], width: usize, cfa: [usize; 4]) -> Vec<f32> {
        picture.iter().enumerate().map(|(i, p)| p[cfa[((i / width) & 1) * 2 + ((i % width) & 1)]]).collect()
    }

    #[test]
    fn rebuilds_film_for_every_bayer_order_up_to_the_border() {
        let (width, height) = (321, 243);
        let picture = film(width, height);
        for cfa in [[0, 1, 1, 2], [2, 1, 1, 0], [1, 0, 2, 1], [1, 2, 0, 1]] {
            let samples = mosaic(&picture, width, cfa);
            let result = demosaic(&samples, width, height, cfa).expect("result");
            let error = result.iter().zip(&picture)
                .flat_map(|(a, b)| [0, 1, 2].map(|c| (a[c].log10() - b[c].log10()).abs())).fold(0.0, f32::max);
            assert!(error < 0.03, "{cfa:?}: largest density error {error}");
            for (i, sample) in samples.iter().enumerate() {
                assert_eq!(result[i][cfa[((i / width) & 1) * 2 + ((i % width) & 1)]], *sample);
            }
            assert_eq!(result, demosaic(&samples, width, height, cfa).unwrap());
        }
    }

    #[test]
    fn stays_calm_beside_bare_light_and_the_holder() {
        let (width, height) = (320, 240);
        let mut picture = film(width, height);
        for (i, pixel) in picture.iter_mut().enumerate() {
            match i % width {
                0..=60 => *pixel = [1.0; 3],
                280.. => *pixel = [0.0002; 3],
                _ => {}
            }
        }
        let result = demosaic(&mosaic(&picture, width, RGGB), width, height, RGGB).expect("result");
        assert!(result.iter().flatten().all(|v| v.is_finite() && *v >= 0.0 && *v < 1.4));
        // Flat areas a few pixels from an edge are untouched.
        assert!((result[100 * width + 30][1] - 1.0).abs() < 1e-3);
        assert!(result[100 * width + 300][0] < 0.001);
    }

    #[test]
    fn declines_what_it_cannot_learn_from() {
        assert!(demosaic(&vec![0.5; 400 * 300], 400, 300, RGGB).is_none());
        assert!(demosaic(&vec![1.0; 400 * 300], 400, 300, RGGB).is_none());
        assert!(demosaic(&vec![0.5; 32 * 32], 32, 32, RGGB).is_none());
        assert!(demosaic(&vec![0.5; 400 * 300], 400, 300, [0, 0, 1, 2]).is_none());
    }
}
