//! The same RGBA8 boundary as ImageKernels.processBytes. Keeping alpha and
//! rounding before the spatial filters matters at the edges of a levelled scan.
use darkslide_image_kernels::Conversion;
use rayon::prelude::*;
use serde::Deserialize;

use crate::export::{describe, floats, take};

#[derive(Deserialize)]
struct Request { lengths: Lengths }
#[derive(Deserialize)]
struct Lengths { parameters: usize, curves: usize, pixels: usize }

pub fn convert(mut bytes: &[u8]) -> Result<Vec<u8>, String> {
    let Request { lengths } = describe(&mut bytes)?;
    let parameters: Vec<f64> = take(&mut bytes, lengths.parameters, 8)?.chunks_exact(8)
        .map(|b| f64::from_le_bytes(b.try_into().unwrap())).collect();
    let curves = floats(take(&mut bytes, lengths.curves, 4)?);
    let mut pixels = take(&mut bytes, lengths.pixels, 1)?.to_vec();
    if pixels.len() % 4 != 0 || !bytes.is_empty() || Conversion::new(&parameters, &curves).is_none() {
        return Err("Invalid preview conversion.".into());
    }
    pixels.par_chunks_mut(65536 * 4).for_each_init(
        || (Conversion::new(&parameters, &curves).unwrap(), Vec::new()),
        |(conversion, batch), part| {
            batch.clear();
            batch.extend(part.iter().map(|&v| v as f32 / 255.0));
            conversion.run(batch, 4);
            for (rgba, converted) in part.chunks_exact_mut(4).zip(batch.chunks_exact(4)) {
                for c in 0..3 {
                    rgba[c] = (converted[c] as f64 * 255.0 + 0.5) as u8;
                }
            }
        },
    );
    Ok(pixels)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn original_preserves_all_codes_and_alpha() {
        let header = br#"{"lengths":{"parameters":93,"curves":6,"pixels":1024}}"#;
        let mut bytes = (header.len() as u32).to_le_bytes().to_vec();
        bytes.extend(header);
        bytes.resize(bytes.len() + 93 * 8 + 6 * 4, 0);
        let pixels: Vec<u8> = (0..=255).flat_map(|i| [i, 255-i, i, 255-i]).collect();
        bytes.extend(&pixels);
        assert_eq!(convert(&bytes).unwrap(), pixels);
        bytes.pop();
        assert!(convert(&bytes).is_err());
    }
}
