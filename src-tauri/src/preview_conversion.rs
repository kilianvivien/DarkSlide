//! `processImageData` of `imagePipeline.ts` on several cores: 8-bit RGBA in and
//! out. Opacity stays as it is, which matters at the edges of a levelled scan.
use darkslide_core::recipe::Recipe;
use darkslide_core::Conversion;
use rayon::prelude::*;
use serde::Deserialize;

use crate::export::{describe, floats, take};

#[derive(Deserialize)]
struct Request { recipe: Recipe, width: usize, lengths: Lengths }
#[derive(Deserialize)]
struct Lengths { lut: usize, pixels: usize }

pub fn convert(mut bytes: &[u8]) -> Result<Vec<u8>, String> {
    let Request { recipe, width, lengths } = describe(&mut bytes)?;
    let lut = floats(take(&mut bytes, lengths.lut, 4)?);
    let mut pixels = take(&mut bytes, lengths.pixels, 1)?.to_vec();
    let recipe = recipe.resolve();
    let start = || Conversion::new(&recipe.parameters, &recipe.curves, &lut);
    if width == 0 || pixels.len() % (width * 4) != 0 || !bytes.is_empty() || start().is_none() {
        return Err("Invalid preview conversion.".into());
    }
    pixels.par_chunks_mut(65536 * 4).for_each_init(
        || (start().expect("checked above"), Vec::new()),
        |(conversion, batch), part| conversion.run_bytes(part, batch),
    );
    recipe.spatial.apply(&mut pixels, width, 4);
    Ok(pixels)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn original_preserves_all_codes_and_alpha() {
        let header = br#"{"recipe":{"comparisonMode":"original"},"width":16,"lengths":{"lut":0,"pixels":1024}}"#;
        let mut bytes = (header.len() as u32).to_le_bytes().to_vec();
        bytes.extend(header);
        let pixels: Vec<u8> = (0..=255).flat_map(|i| [i, 255-i, i, 255-i]).collect();
        bytes.extend(&pixels);
        assert_eq!(convert(&bytes).unwrap(), pixels);
        bytes.pop();
        assert!(convert(&bytes).is_err());
    }
}
