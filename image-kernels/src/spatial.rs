//! Noise reduction and sharpening on converted RGB floats, as in
//! `applyNoiseReductionFloat` and `applySharpenFloat` of `imagePipeline.ts`.

const NOISE_REDUCTION_RADIUS: f64 = 1.5;

fn clamp(v: f64) -> f64 { v.clamp(0.0, 1.0) }

fn kernel_size(radius: f64) -> usize { ((radius + 0.5).floor().max(1.0)) as usize }

fn gaussian(radius: f64) -> Vec<f32> {
    let size = kernel_size(radius) as f64;
    let sigma = radius * 0.65 + 0.35;
    let mut kernel: Vec<f32> = (0..=2 * size as usize).map(|i| {
        let d = i as f64 - size;
        (-(d * d) / (2.0 * sigma * sigma)).exp() as f32
    }).collect();
    let sum: f64 = kernel.iter().map(|v| *v as f64).sum();
    for v in &mut kernel { *v = (*v as f64 / sum) as f32; }
    kernel
}

fn blur(data: &[f32], width: usize, radius: f64) -> Vec<f32> {
    let kernel = gaussian(radius);
    let size = kernel.len() / 2;
    let stride = width * 3;
    let height = data.len() / stride;
    let mut across = vec![0f32; data.len()];
    for (source, target) in data.chunks_exact(stride).zip(across.chunks_exact_mut(stride)) {
        for x in 0..width {
            let mut sum = [0f64; 3];
            for (k, weight) in kernel.iter().enumerate() {
                let at = (x + k).saturating_sub(size).min(width - 1) * 3;
                for c in 0..3 { sum[c] += source[at + c] as f64 * *weight as f64; }
            }
            for c in 0..3 { target[x * 3 + c] = sum[c] as f32; }
        }
    }
    let mut result = vec![0f32; data.len()];
    let mut sums = vec![0f64; stride];
    for (y, target) in result.chunks_exact_mut(stride).enumerate() {
        sums.fill(0.0);
        for (k, weight) in kernel.iter().enumerate() {
            let row = (y + k).saturating_sub(size).min(height - 1);
            for (sum, v) in sums.iter_mut().zip(&across[row * stride..(row + 1) * stride]) { *sum += *v as f64 * *weight as f64; }
        }
        for (v, sum) in target.iter_mut().zip(&sums) { *v = *sum as f32; }
    }
    result
}

/// Strengths in percent; zero leaves a step out.
#[derive(Clone, Copy, Debug, Default)]
pub struct Spatial { pub noise_reduction: f64, pub sharpen_radius: f64, pub sharpen_amount: f64 }

impl Spatial {
    /// How many rows away a converted pixel can depend on.
    pub fn reach(&self) -> usize {
        (if self.noise_reduction > 0.0 { kernel_size(NOISE_REDUCTION_RADIUS) } else { 0 })
            + if self.sharpen_amount > 0.0 { kernel_size(self.sharpen_radius) } else { 0 }
    }

    pub fn apply(&self, data: &mut [f32], width: usize) {
        if width == 0 || data.is_empty() || data.len() % (width * 3) != 0 { return; }
        if self.noise_reduction > 0.0 {
            let factor = self.noise_reduction / 100.0;
            let blurred = blur(data, width, NOISE_REDUCTION_RADIUS);
            let luma = |c: &[f32]| 0.299 * c[0] as f64 + 0.587 * c[1] as f64 + 0.114 * c[2] as f64;
            for (pixel, soft) in data.chunks_exact_mut(3).zip(blurred.chunks_exact(3)) {
                let original = luma(pixel);
                let new = original + (luma(soft) - original) * factor;
                let scale = if original > 0.001 / 255.0 { new / original } else { 1.0 };
                for v in pixel { *v = clamp(*v as f64 * scale) as f32; }
            }
        }
        if self.sharpen_amount > 0.0 {
            let factor = self.sharpen_amount / 100.0;
            let blurred = blur(data, width, self.sharpen_radius);
            for (v, soft) in data.iter_mut().zip(&blurred) {
                let value = *v as f64;
                *v = clamp(value + factor * (value - *soft as f64)) as f32;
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
        spatial.apply(&mut data, 20);
        assert!((data[0] - 0.3).abs() < 1e-5 && (data[19 * 3] - 0.6).abs() < 1e-5);
        assert!(data[9 * 3] < 0.3 && data[10 * 3] > 0.6);
        assert_eq!(spatial.reach(), 3);
        assert_eq!(Spatial::default().reach(), 0);
    }
}
