//! Analysis of the RAW decoded last, so its pixels need no trip to the web view
//! and every core helps. Only the slow steps are here. The interface sends the
//! same kind of request as for an export; see `src/utils/nativeAnalysis.ts`.

use darkslide_image_kernels::preview::downscale;
use rayon::prelude::*;
use serde::Deserialize;

use crate::export::{describe, floats, take, FlatField, FlatFieldGrid, Scan};
use crate::{dust_search, film_base};

#[derive(Deserialize)]
struct Lengths { gains: usize, decode: usize, encode: usize, density: usize }

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Description {
    id: String,
    path: String,
    width: usize,
    height: usize,
    mirror: bool,
    flat_field: Option<FlatFieldGrid>,
    dust: Option<dust_search::Options>,
    /// Width and height of each smaller picture wanted.
    #[serde(default)]
    previews: Vec<[usize; 2]>,
    lengths: Lengths,
}

pub struct Job {
    pub id: String,
    pub path: String,
    pub width: usize,
    pub height: usize,
    mirror: bool,
    flat_field: Option<FlatField>,
    dust: Option<dust_search::Options>,
    previews: Vec<[usize; 2]>,
    /// The density of each 16-bit code, from the interface.
    density: Vec<f32>,
}

impl Job {
    pub fn parse(mut bytes: &[u8]) -> Result<Self, String> {
        let bytes = &mut bytes;
        let d: Description = describe(bytes)?;
        let flat_field = FlatField::take(bytes, d.flat_field, [d.lengths.gains, d.lengths.decode, d.lengths.encode])?;
        let density = floats(take(bytes, d.lengths.density, 4)?);
        if density.len() != 65536 || density.iter().any(|value| !value.is_finite()) {
            return Err("The analysis request has no valid density table.".to_string());
        }
        Ok(Job { id: d.id, path: d.path, width: d.width, height: d.height, mirror: d.mirror, flat_field, dust: d.dust, previews: d.previews, density })
    }

    pub fn film_base(&self, scan: &Scan) -> Result<Option<film_base::Measure>, String> {
        scan.expect_size(self.width, self.height)?;
        let data = scan.corrected(self.flat_field.as_ref(), self.mirror)?;
        Ok(film_base::measure(&data, scan.width, scan.height, &self.density))
    }

    pub fn dust(&self, scan: &Scan, report: &(dyn Fn(&str, f64) + Sync)) -> Result<dust_search::Findings, String> {
        scan.expect_size(self.width, self.height)?;
        let options = self.dust.as_ref().ok_or("The request does not say how to look for dust.")?;
        let data = scan.corrected(self.flat_field.as_ref(), self.mirror)?;
        dust_search::find(&dust_search::Source { data: &data, width: scan.width, height: scan.height, table: &self.density }, options, report)
    }

    /// The pictures one after the other, as RGBA.
    pub fn previews(&self, scan: &Scan) -> Result<Vec<u8>, String> {
        scan.expect_size(self.width, self.height)?;
        let size = [scan.width, scan.height];
        if self.previews.iter().any(|target| (0..2).any(|i| target[i] == 0 || target[i] > size[i])) {
            return Err("The preview sizes do not fit this scan.".to_string());
        }
        let data = scan.corrected(self.flat_field.as_ref(), self.mirror)?;
        let mut pictures = vec![0u8; self.previews.iter().map(|[width, height]| width * height * 4).sum()];
        let mut rest = pictures.as_mut_slice();
        for target in &self.previews {
            let (picture, after) = rest.split_at_mut(target[0] * target[1] * 4);
            rest = after;
            let done = picture.par_chunks_mut(target[0] * 4 * 32).enumerate()
                .all(|(index, rows)| downscale(&data, 0, size, *target, index * 32, rows));
            if !done { return Err("The previews could not be made.".to_string()); }
        }
        Ok(pictures)
    }

    pub fn wants_previews(&self) -> bool { !self.previews.is_empty() }

    pub fn wants_dust(&self) -> bool { self.dust.is_some() }
}
