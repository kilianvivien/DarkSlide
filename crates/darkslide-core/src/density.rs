//! How much light the film held back, for each code of a scan. Codes follow the
//! sRGB curve.

use std::sync::LazyLock;

use crate::math::{log10, pow};

/// `least_light` keeps black from having an endless density.
fn table(codes: usize, least_light: f64) -> Vec<f32> {
    (0..codes).map(|code| {
        let value = code as f64 / (codes - 1) as f64;
        let light = if value <= 0.04045 { value / 12.92 } else { pow((value + 0.055) / 1.055, 2.4) };
        -log10(light.max(least_light)) as f32
    }).collect()
}

/// Two tables for one depth.
pub struct Densities {
    /// For dust.
    pub dust: Vec<f32>,
    /// For the film base, which looks at the opaque holder too.
    pub film: Vec<f32>,
}

fn densities(codes: usize) -> Densities { Densities { dust: table(codes, 1e-4), film: table(codes, 1e-5) } }

pub static BYTES: LazyLock<Densities> = LazyLock::new(|| densities(256));
pub static SHORTS: LazyLock<Densities> = LazyLock::new(|| densities(65536));

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_same_as_javascript_made_them() {
        // Bits of `Math.fround` of the tables of 1.4, summed up as FNV-1a.
        let digest = |values: &[f32]| values.iter().flat_map(|value| (value + 0.0).to_le_bytes())
            .fold(0xcbf29ce484222325u64, |hash, byte| (hash ^ byte as u64).wrapping_mul(0x100000001b3));
        assert_eq!([&SHORTS.dust, &SHORTS.film, &BYTES.dust, &BYTES.film].map(|table| digest(table)), DIGESTS);
    }
    const DIGESTS: [u64; 4] = [0x2ed9685213d7b0dc, 0x6aa1d2b551dc7330, 0xa027b64ad8dd202b, 0x147fc5d8c7824c4b];
}
