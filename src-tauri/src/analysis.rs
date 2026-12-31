//! Analysis of the RAW decoded last, so its pixels need no trip to the web view
//! and every core helps. Only the slow steps are here. The interface sends the
//! same kind of request as for an export; see `src/utils/nativeAnalysis.ts`.

use darkslide_core::preview::downscale;
use darkslide_core::{dust_search, film_base, scan_trace, Channels, Pixels};
use rayon::prelude::*;
use serde::Deserialize;

use crate::export::{describe, floats, take, FlatField, FlatFieldGrid, Scan};

#[derive(Deserialize)]
struct Region {
    x: usize, y: usize, width: usize, height: usize, turns: u8,
    #[serde(default)]
    reduced: bool,
}

#[derive(Deserialize)]
struct Lengths { gains: usize, decode: usize, encode: usize, density: usize }

/// What the import needs of the whole scan. The steps say which pixels
/// `src/utils/scanSamples.ts` measures colour and tone on.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Overview {
    /// Width and height of each smaller picture.
    previews: Vec<[usize; 2]>,
    even_step: usize,
    grid_step: usize,
}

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
    #[serde(default)]
    overview: Option<Overview>,
    region: Option<Region>,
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
    overview: Option<Overview>,
    region: Option<Region>,
    /// The density of each 16-bit code, from the interface.
    density: Vec<f32>,
}

fn pixels<'a>(data: &'a [u16], scan: &Scan) -> Result<Pixels<'a, u16>, String> {
    Pixels::new(data, scan.width, scan.height, Channels::Rgb).map_err(|error| error.to_string())
}

impl Job {
    pub fn parse(mut bytes: &[u8]) -> Result<Self, String> {
        let bytes = &mut bytes;
        let d: Description = describe(bytes)?;
        let flat_field = FlatField::take(bytes, d.flat_field, [d.lengths.gains, d.lengths.decode, d.lengths.encode])?;
        let density = floats(take(bytes, d.lengths.density, 4)?);
        if (density.len() != 65536 && (d.region.is_none() || d.id != "region")) || density.iter().any(|value| !value.is_finite()) {
            return Err("The analysis request has no valid density table.".to_string());
        }
        Ok(Job { id: d.id, path: d.path, width: d.width, height: d.height, mirror: d.mirror, flat_field, dust: d.dust, overview: d.overview, region: d.region, density })
    }

    pub fn wants_region(&self) -> bool { self.region.is_some() }

    pub fn region(&self, scan: &Scan) -> Result<Vec<u8>, String> {
        scan.expect_size(self.width, self.height)?;
        let Region { x, y, width, height, turns, reduced } = *self.region.as_ref().ok_or("Missing scan region.")?;
        let (w, h) = (scan.width, scan.height);
        let (right, bottom) = if turns % 2 == 0 { (w, h) } else { (h, w) };
        if width == 0 || height == 0 || width > right.saturating_sub(x) || height > bottom.saturating_sub(y) {
            return Err("The requested region is outside the scan.".into());
        }
        if reduced {
            if turns != 0 || x != 0 || y != 0 { return Err("Invalid reduced scan.".into()); }
            let data = scan.corrected(self.flat_field.as_ref(), self.mirror)?;
            let mut pixels = vec![0; width * height * 4];
            let done = pixels.par_chunks_mut(width * 4 * 32).enumerate()
                .all(|(i, part)| downscale(&data, 0, [w, h], [width, height], i * 32, part));
            if !done { return Err("Cannot rebuild the preview.".into()); }
            return Ok(pixels);
        }
        let (first, count) = match turns % 4 {
            0 => (y, height),
            1 => (h - x - width, width),
            2 => (h - y - height, height),
            _ => (x, width),
        };
        let data = scan.corrected_rows(self.flat_field.as_ref(), false, first, count)?;
        let mut bytes = vec![255; width * height * 4];
        bytes.par_chunks_mut(width * 4).enumerate().for_each(|(row, pixels)| {
            let v = y + row;
            for (column, pixel) in pixels.chunks_exact_mut(4).enumerate() {
                let u = x + column;
                let (sx, sy) = match turns % 4 {
                    0 => (u, v),
                    1 => (v, h - 1 - u),
                    2 => (w - 1 - u, h - 1 - v),
                    _ => (w - 1 - v, u),
                };
                let start = ((sy - first) * w + if self.mirror { w - 1 - sx } else { sx }) * 3;
                for c in 0..3 {
                    pixel[c] = ((data[start + c] as u32 * 255 + 32895) >> 16) as u8;
                }
            }
        });
        Ok(bytes)
    }

    pub fn film_base(&self, scan: &Scan) -> Result<Option<film_base::Measure>, String> {
        scan.expect_size(self.width, self.height)?;
        if self.density.len() != 65536 { return Err("Missing density table.".into()); }
        let data = scan.corrected(self.flat_field.as_ref(), self.mirror)?;
        film_base::measure(&pixels(&data, scan)?, &self.density).map_err(|error| error.to_string())
    }

    pub fn dust(&self, scan: &Scan, report: &(dyn Fn(&str, f64) + Sync)) -> Result<dust_search::Findings, String> {
        scan.expect_size(self.width, self.height)?;
        if self.density.len() != 65536 { return Err("Missing density table.".into()); }
        let options = self.dust.as_ref().ok_or("The request does not say how to look for dust.")?;
        let data = scan.corrected(self.flat_field.as_ref(), self.mirror)?;
        dust_search::Source::new(pixels(&data, scan)?, &self.density, options.base)
            .and_then(|source| dust_search::find(&source, options, report)).map_err(|error| error.to_string())
    }

    /// One after the other: the pictures as RGBA, every `even_step`th pixel, the
    /// pixels of the grid, and the trace. Read by `src/utils/rawOverview.ts`.
    pub fn overview(&self, scan: &Scan) -> Result<Vec<u8>, String> {
        scan.expect_size(self.width, self.height)?;
        if self.density.len() != 65536 { return Err("Missing density table.".into()); }
        let wanted = self.overview.as_ref().ok_or("The request does not say what to read.")?;
        let size = [scan.width, scan.height];
        if wanted.even_step == 0 || wanted.grid_step == 0 || wanted.previews.iter().any(|target| (0..2).any(|i| target[i] == 0 || target[i] > size[i])) {
            return Err("The overview request does not fit this scan.".to_string());
        }
        let data = scan.corrected(self.flat_field.as_ref(), self.mirror)?;
        let mut bytes = vec![0u8; wanted.previews.iter().map(|[width, height]| width * height * 4).sum()];
        let mut rest = bytes.as_mut_slice();
        for target in &wanted.previews {
            let (picture, after) = rest.split_at_mut(target[0] * target[1] * 4);
            rest = after;
            let done = picture.par_chunks_mut(target[0] * 4 * 32).enumerate()
                .all(|(index, rows)| downscale(&data, 0, size, *target, index * 32, rows));
            if !done { return Err("The previews could not be made.".to_string()); }
        }
        let even = data.chunks_exact(3).step_by(wanted.even_step);
        let grid = data.chunks_exact(scan.width * 3).step_by(wanted.grid_step)
            .flat_map(|row| row.chunks_exact(3).step_by(wanted.grid_step));
        for code in even.chain(grid).flatten() { bytes.extend_from_slice(&code.to_le_bytes()); }
        let (detail, spread) = scan_trace::trace(&pixels(&data, scan)?, &self.density).map_err(|error| error.to_string())?;
        bytes.extend(detail.iter().map(|value| *value as u8));
        bytes.extend(spread);
        Ok(bytes)
    }

    pub fn wants_overview(&self) -> bool { self.overview.is_some() }

    pub fn wants_dust(&self) -> bool { self.dust.is_some() }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn region_turns_mirrors_reduces_and_refuses_bad_bounds() {
        let scan = Scan { width: 3, height: 2, data: (1..=6).flat_map(|v| [v * 257; 3]).collect() };
        let mut job = Job {
            id: "region".into(), path: String::new(), width: 3, height: 2, mirror: false,
            flat_field: None, dust: None, density: vec![], overview: None, region: None,
        };
        for (turns, expected) in [(0, 1), (1, 4), (2, 6), (3, 3)] {
            job.region = Some(Region { x: 0, y: 0, width: 1, height: 1, turns, reduced: false });
            assert_eq!(job.region(&scan).unwrap(), [expected, expected, expected, 255]);
        }
        job.mirror = true;
        assert_eq!(job.region(&scan).unwrap(), [1, 1, 1, 255]);
        job.region = Some(Region { x: 0, y: 0, width: 1, height: 1, turns: 0, reduced: true });
        assert_eq!(job.region(&scan).unwrap(), [5, 5, 5, 255]);
        job.region.as_mut().unwrap().x = usize::MAX;
        assert!(job.region(&scan).is_err());
    }
}
