//! Noise reduction and sharpening of converted pictures: 16-bit exports as
//! floats, everything else in 8 bits. Opacity is left alone.

use crate::math::{exp, round};

const NOISE_REDUCTION_RADIUS: f64 = 1.5;

/// One value of a converted picture. In 8 bits every step rounds, as it did
/// in previews and 8-bit exports from the start.
pub trait Tone: Copy + Default {
    const WHITE: f64;
    fn read(self) -> f64;
    /// Clips.
    fn write(value: f64) -> Self;
    /// Halfway through a blur.
    fn halfway(value: f32) -> Self;
}
impl Tone for f32 {
    const WHITE: f64 = 1.0;
    fn read(self) -> f64 { self as f64 }
    fn write(value: f64) -> Self { value.clamp(0.0, 1.0) as f32 }
    fn halfway(value: f32) -> Self { value }
}
impl Tone for u8 {
    const WHITE: f64 = 255.0;
    fn read(self) -> f64 { self as f64 }
    fn write(value: f64) -> Self { round(value).clamp(0.0, 255.0) as u8 }
    fn halfway(value: f32) -> Self { Self::write(value as f64) }
}

fn kernel_size(radius: f64) -> usize { ((radius + 0.5).floor().max(1.0)) as usize }

fn gaussian(radius: f64) -> Vec<f32> {
    let size = kernel_size(radius) as f64;
    let sigma = radius * 0.65 + 0.35;
    let mut kernel: Vec<f32> = (0..=2 * size as usize).map(|i| {
        let d = i as f64 - size;
        exp(-(d * d) / (2.0 * sigma * sigma)) as f32
    }).collect();
    let sum: f64 = kernel.iter().map(|v| *v as f64).sum();
    for v in &mut kernel { *v = (*v as f64 / sum) as f32; }
    kernel
}

fn blur<T: Tone>(data: &[T], width: usize, channels: usize, radius: f64) -> Vec<f32> {
    let kernel = gaussian(radius);
    let size = kernel.len() / 2;
    let stride = width * channels;
    let height = data.len() / stride;
    let mut across = vec![T::default(); data.len()];
    for (source, target) in data.chunks_exact(stride).zip(across.chunks_exact_mut(stride)) {
        for x in 0..width {
            let mut sum = [0f64; 3];
            for (k, weight) in kernel.iter().enumerate() {
                let at = (x + k).saturating_sub(size).min(width - 1) * channels;
                for c in 0..3 { sum[c] += source[at + c].read() * *weight as f64; }
            }
            for c in 0..3 { target[x * channels + c] = T::halfway(sum[c] as f32); }
        }
    }
    let mut result = vec![0f32; data.len()];
    let mut sums = vec![0f64; stride];
    for (y, target) in result.chunks_exact_mut(stride).enumerate() {
        sums.fill(0.0);
        for (k, weight) in kernel.iter().enumerate() {
            let row = (y + k).saturating_sub(size).min(height - 1);
            for (sum, v) in sums.iter_mut().zip(&across[row * stride..(row + 1) * stride]) { *sum += v.read() * *weight as f64; }
        }
        for (v, sum) in target.iter_mut().zip(&sums) { *v = *sum as f32; }
    }
    result
}

/// Strengths in percent; zero leaves a step out.
#[derive(Clone, Copy, Debug, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Spatial { pub noise_reduction: f64, pub sharpen_radius: f64, pub sharpen_amount: f64 }

impl Spatial {
    /// How many rows away a converted pixel can depend on.
    pub fn reach(&self) -> usize {
        (if self.noise_reduction > 0.0 { kernel_size(NOISE_REDUCTION_RADIUS) } else { 0 })
            + if self.sharpen_amount > 0.0 { kernel_size(self.sharpen_radius) } else { 0 }
    }

    /// `channels` is 3, or 4 with opacity.
    pub fn apply<T: Tone>(&self, data: &mut [T], width: usize, channels: usize) {
        if width == 0 || data.is_empty() || !(3..=4).contains(&channels) || data.len() % (width * channels) != 0 { return; }
        if self.noise_reduction > 0.0 {
            let factor = self.noise_reduction / 100.0;
            let blurred = blur(data, width, channels, NOISE_REDUCTION_RADIUS);
            let luma = |c: [f64; 3]| 0.299 * c[0] + 0.587 * c[1] + 0.114 * c[2];
            for (pixel, soft) in data.chunks_exact_mut(channels).zip(blurred.chunks_exact(channels)) {
                let original = luma([pixel[0].read(), pixel[1].read(), pixel[2].read()]);
                let new = original + (luma([soft[0] as f64, soft[1] as f64, soft[2] as f64]) - original) * factor;
                let scale = if original > 0.001 / 255.0 * T::WHITE { new / original } else { 1.0 };
                for v in &mut pixel[..3] { *v = T::write(v.read() * scale); }
            }
        }
        if self.sharpen_amount > 0.0 {
            let factor = self.sharpen_amount / 100.0;
            let blurred = blur(data, width, channels, self.sharpen_radius);
            for (pixel, soft) in data.chunks_exact_mut(channels).zip(blurred.chunks_exact(channels)) {
                for c in 0..3 {
                    let value = pixel[c].read();
                    pixel[c] = T::write(value + factor * (value - soft[c] as f64));
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::Spatial;

    #[test]
    fn flat_areas_keep_their_value_and_edges_gain_contrast() {
        let mut data: Vec<f32> = (0..20 * 20).flat_map(|i| [if i % 20 < 10 { 0.3 } else { 0.6 }; 3]).collect();
        let spatial = Spatial { noise_reduction: 40.0, sharpen_radius: 1.2, sharpen_amount: 80.0 };
        spatial.apply(&mut data, 20, 3);
        assert!((data[0] - 0.3).abs() < 1e-5 && (data[19 * 3] - 0.6).abs() < 1e-5);
        assert!(data[9 * 3] < 0.3 && data[10 * 3] > 0.6);
        assert_eq!(spatial.reach(), 3);
        assert_eq!(Spatial::default().reach(), 0);
    }

    #[test]
    fn opacity_is_kept_and_eight_bits_agree_with_floats() {
        let code = |i: usize| ((i * 37) % 200 + 20) as u8;
        let mut bytes: Vec<u8> = (0..24 * 16).flat_map(|i| [code(i), code(i + 5), code(i + 9), 77]).collect();
        let mut floats: Vec<f32> = bytes.iter().map(|v| *v as f32 / 255.0).collect();
        let spatial = Spatial { noise_reduction: 30.0, sharpen_radius: 0.8, sharpen_amount: 40.0 };
        spatial.apply(&mut bytes, 24, 4);
        spatial.apply(&mut floats, 24, 4);
        assert!(bytes.chunks(4).all(|pixel| pixel[3] == 77));
        assert!(bytes.iter().zip(&floats).all(|(a, b)| (*a as f64 - *b as f64 * 255.0).abs() < 2.5));
    }
}
