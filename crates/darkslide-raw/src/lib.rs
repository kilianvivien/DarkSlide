//! Reads a camera's RAW file into the picture DarkSlide converts. The camera
//! formats come from rawler (LGPL-2.1); the demosaic for film is our own.

mod film_demosaic;

use std::fmt;
use std::path::Path;
use std::sync::Arc;

use rawler::decoders::RawDecodeParams;
use rawler::imgop::develop::{Intermediate, ProcessingStep, RawDevelop};
use rawler::imgop::sensor::SensorType;
use rawler::pixarray::Color2D;
use rawler::rawimage::RawPhotometricInterpretation;
use rawler::rawsource::RawSource;
use rayon::prelude::*;

pub enum Source<'a> {
    Path(&'a Path),
    /// The whole file, for callers without a file system.
    Bytes(Arc<Vec<u8>>),
}

#[derive(Debug, Clone, Copy, Default)]
pub struct ReadOptions {
    /// The pixels DarkSlide 1.3 worked from. Edits saved by 1.3 are analysed on
    /// them, as a small change can make its film base finder choose another area.
    pub classic: bool,
}

/// A developed RAW: 16-bit RGB, encoded as sRGB.
#[derive(Debug, Clone, PartialEq)]
pub struct RawScan {
    pub width: u32,
    pub height: u32,
    pub data: Vec<u16>,
    /// As in EXIF.
    pub orientation: Option<u16>,
    /// Set when `data` is camera-native RGB: the matrix that maps it to sRGB.
    pub camera_to_srgb: Option<[f32; 9]>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RawError {
    /// The file cannot be read, or is not a RAW of a known camera.
    Open(String),
    NikonHighEfficiency,
    Decode(String),
    Develop(String),
}

impl fmt::Display for RawError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Open(message) | Self::Decode(message) | Self::Develop(message) => f.write_str(message),
            Self::NikonHighEfficiency => f.write_str("DarkSlide cannot read Nikon High Efficiency or High Efficiency★ NEFs. For future scans, choose Lossless compressed RAW in the camera."),
        }
    }
}

impl std::error::Error for RawError {}

/// What has just been done, in this order.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Step { Opened, Decoded, MetadataRead, Developed }

pub fn read(source: Source<'_>, options: ReadOptions) -> Result<RawScan, RawError> {
    read_with(source, options, &mut |_| {})
}

/// The same, telling the caller after each step.
pub fn read_with(source: Source<'_>, options: ReadOptions, done: &mut dyn FnMut(Step)) -> Result<RawScan, RawError> {
    let raw_source = match source {
        Source::Path(path) => RawSource::new(path).map_err(|error| RawError::Open(error.to_string()))?,
        Source::Bytes(bytes) => RawSource::new_from_shared_vec(bytes),
    };
    let decoder = rawler::get_decoder(&raw_source).map_err(|error| RawError::Open(error.to_string()))?;
    done(Step::Opened);
    let params = RawDecodeParams::default();
    let raw_image = decoder.raw_image(&raw_source, &params, false).map_err(|error| decode_error(error.to_string()))?;
    done(Step::Decoded);
    // Reuse the parser and mapped source. analyze_metadata also decodes a
    // dummy image and hashes the whole file, neither needed for orientation.
    let orientation = decoder.raw_metadata(&raw_source, &params).ok()
        .and_then(|metadata| metadata.exif.orientation);
    done(Step::MetadataRead);

    // Film is inverted in the sensor's own RGB. The camera colour matrix is
    // built for white-balanced scene light, not for light through a film
    // base: applied to an orange mask without white balance it subtracts a
    // large share of the bright green from the dim blue, drives the blue of
    // yellow-dense areas below zero and rawler clips it to black. Those pixels
    // then read as maximum blue density and invert to flat, saturated blue.
    // No gains either: any per-channel gain cancels against the film base in
    // the density inversion (and in slide base normalization), while unity
    // keeps every sample below sensor clipping whatever the scan exposure,
    // light source or camera. Camera white balance is never applied: it is
    // tuned for the photographed scene, not for film.
    let film = if options.classic { None } else { develop_film_bayer(&raw_image) };
    let native = film.or_else(|| develop_native(&raw_image));
    // Monochrome and four-colour sensors keep the calibrated development.
    let (width, height, data, camera_to_srgb) = match native {
        Some((width, height, data)) => (width, height, data, camera_to_srgb_matrix(&raw_image)),
        None => {
            let (width, height, data) = develop_calibrated_rgb16(&raw_image).map_err(RawError::Develop)?;
            (width, height, data, None)
        }
    };
    done(Step::Developed);
    Ok(RawScan { width, height, data, orientation, camera_to_srgb })
}

fn decode_error(message: String) -> RawError {
    // rawler currently spells both HE variants "HighEfficency" in its error.
    if message.contains("NEF compression")
        && (message.contains("HighEfficency") || message.contains("HighEfficiency"))
    {
        return RawError::NikonHighEfficiency;
    }
    RawError::Decode(message)
}

// sRGB primaries to XYZ (D65), as rawler uses for its own calibration.
const SRGB_TO_XYZ_D65: [[f32; 3]; 3] = [
    [0.4124564, 0.3575761, 0.1804375],
    [0.2126729, 0.7151522, 0.0721750],
    [0.0193339, 0.1191920, 0.9503041],
];

// Camera RGB -> sRGB for white-balanced camera data, built the way rawler's
// calibration builds it: rows of (XYZ->camera x sRGB->XYZ) normalized so a
// neutral stays neutral, then inverted. DarkSlide applies it to the inverted
// positive, whose channels the film base has already balanced, so it can
// restore colour separation without ever pushing a negative's channels below
// zero.
fn camera_to_srgb_matrix(raw_image: &rawler::RawImage) -> Option<[f32; 9]> {
    use rawler::imgop::xyz::Illuminant;

    let matrix = raw_image
        .color_matrix
        .get(&Illuminant::D65)
        .or_else(|| raw_image.color_matrix.values().next())?;
    camera_to_srgb_from_xyz_to_camera(matrix)
}

fn camera_to_srgb_from_xyz_to_camera(matrix: &[f32]) -> Option<[f32; 9]> {
    if matrix.len() != 9 {
        return None;
    }
    let mut rgb_to_camera = [[0.0f32; 3]; 3];
    for (row, values) in rgb_to_camera.iter_mut().enumerate() {
        for (column, value) in values.iter_mut().enumerate() {
            *value = (0..3).map(|k| matrix[row * 3 + k] * SRGB_TO_XYZ_D65[k][column]).sum();
        }
        let sum: f32 = values.iter().sum();
        if !sum.is_finite() || sum.abs() < 1e-6 {
            return None;
        }
        values.iter_mut().for_each(|value| *value /= sum);
    }
    let [[a, b, c], [d, e, f], [g, h, i]] = rgb_to_camera;
    let determinant = a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g);
    if !determinant.is_finite() || determinant.abs() < 1e-6 {
        return None;
    }
    let inverse = [
        (e * i - f * h) / determinant,
        (c * h - b * i) / determinant,
        (b * f - c * e) / determinant,
        (f * g - d * i) / determinant,
        (a * i - c * g) / determinant,
        (c * d - a * f) / determinant,
        (d * h - e * g) / determinant,
        (b * g - a * h) / determinant,
        (a * e - b * d) / determinant,
    ];
    inverse.iter().all(|value| value.is_finite()).then_some(inverse)
}

fn srgb_encode(value: f32) -> f32 {
    let value = value.clamp(0.0, 1.0);
    if value <= 0.003_130_8 {
        value * 12.92
    } else {
        1.055 * value.powf(1.0 / 2.4) - 0.055
    }
}

fn camera_native_to_srgb_u16(pixels: &[[f32; 3]]) -> Vec<u16> {
    let mut data = vec![0; pixels.len() * 3];
    data.par_chunks_mut(3).zip(pixels.par_iter()).for_each(|(output, pixel)| {
        for (sample, value) in output.iter_mut().zip(pixel) {
            *sample = (srgb_encode(*value) * 65535.0).round() as u16;
        }
    });
    data
}

fn develop_calibrated_rgb16(raw_image: &rawler::RawImage) -> Result<(u32, u32, Vec<u16>), String> {
    let developed = RawDevelop {
        steps: vec![
            ProcessingStep::Rescale,
            ProcessingStep::Demosaic,
            ProcessingStep::CropActiveArea,
            ProcessingStep::Calibrate,
            ProcessingStep::CropDefault,
            ProcessingStep::SRgb,
        ],
    }
        .develop_intermediate(raw_image)
        .and_then(|intermediate| {
            intermediate
                .to_dynamic_image()
                .ok_or_else(|| rawler::RawlerError::DecoderFailed("Failed to convert developed RAW image to a dynamic image".to_string()))
        })
        .map_err(|error| error.to_string())?;
    let rgb = developed.to_rgb16();
    Ok((rgb.width(), rgb.height(), rgb.into_raw()))
}

/// Bayer sensors, with the demosaic made for film.
fn develop_film_bayer(raw_image: &rawler::RawImage) -> Option<(u32, u32, Vec<u16>)> {
    let RawPhotometricInterpretation::Cfa(config) = &raw_image.photometric else { return None };
    let cfa = &config.cfa;
    if raw_image.cpp != 1 || raw_image.fuji_rotation_width.is_some() || config.sensor != SensorType::Bayer
        || !cfa.is_rgb() || (cfa.width, cfa.height) != (2, 2) {
        return None;
    }
    let Intermediate::Monochrome(sensor) = (RawDevelop { steps: vec![ProcessingStep::Rescale] })
        .develop_intermediate(raw_image).ok()? else { return None };
    let active = raw_image.active_area.unwrap_or(sensor.rect());
    let pattern = [(0, 0), (0, 1), (1, 0), (1, 1)].map(|(y, x)| cfa.color_at(active.p.y + y, active.p.x + x));
    let mosaic = sensor.crop(active);
    let (width, height) = (mosaic.width, mosaic.height);
    let pixels = film_demosaic::demosaic(&mosaic.data, width, height, pattern)?;
    let picture = Color2D::<f32, 3>::new_with(pixels, width, height);
    let picture = match raw_image.crop_area.map(|crop| crop.adapt(&active)) {
        Some(crop) if crop.d != picture.dim() => picture.crop(crop),
        _ => picture,
    };
    Some((picture.width as u32, picture.height as u32, camera_native_to_srgb_u16(&picture.data)))
}

/// Any other three-colour sensor, with rawler's own demosaic.
fn develop_native(raw_image: &rawler::RawImage) -> Option<(u32, u32, Vec<u16>)> {
    let developed = RawDevelop {
        steps: vec![
            ProcessingStep::Rescale,
            ProcessingStep::Demosaic,
            ProcessingStep::CropActiveArea,
            ProcessingStep::CropDefault,
        ],
    }.develop_intermediate(raw_image).ok()?;
    match developed {
        Intermediate::ThreeColor(pixels) => Some((pixels.width as u32, pixels.height as u32, camera_native_to_srgb_u16(&pixels.data))),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_nikon_he_errors_suggest_lossless_compression() {
        for mode in ["HighEfficency", "HighEfficencyStar", "HighEfficiency"] {
            let error = format!("NEF compression Some({mode}) is not supported");
            assert!(decode_error(error).to_string().contains("Lossless compressed"));
        }
        assert_eq!(decode_error("Truncated NEF".into()).to_string(), "Truncated NEF");
    }

    #[test]
    fn camera_matrix_keeps_neutrals_neutral() {
        // Nikon Z 6 D65 matrix from rawler's camera data.
        let matrix = [0.9943, -0.3269, -0.0839, -0.5323, 1.3269, 0.2259, -0.1198, 0.2083, 0.7557];
        let m = camera_to_srgb_from_xyz_to_camera(&matrix).expect("matrix");
        for row in 0..3 {
            let sum: f32 = m[row * 3..row * 3 + 3].iter().sum();
            assert!((sum - 1.0).abs() < 1e-4, "row {row} sums to {sum}");
        }
        assert!((m[0] - 1.597).abs() < 1e-2 && (m[8] - 1.392).abs() < 1e-2);
        assert!(camera_to_srgb_from_xyz_to_camera(&matrix[..6]).is_none());
    }

    #[test]
    fn camera_native_pixels_are_encoded_without_gains_or_negatives() {
        let data = camera_native_to_srgb_u16(&[[0.0, 0.25, 1.0], [-0.1, 0.001, 2.0]]);
        assert_eq!(data[0], 0);
        assert_eq!(data[1], (srgb_encode(0.25) * 65535.0).round() as u16);
        assert_eq!(data[2], 65535);
        assert_eq!(data[3], 0);
        assert_eq!(data[4], (0.001 * 12.92 * 65535.0f32).round() as u16);
        assert_eq!(data[5], 65535);
    }

    #[test]
    fn what_is_not_a_raw_is_refused_from_bytes_and_from_disk() {
        for bytes in [vec![], vec![0; 64], b"II*\0\x08\0\0\0\0\0\0\0\0\0".to_vec()] {
            assert!(matches!(read(Source::Bytes(Arc::new(bytes)), ReadOptions::default()), Err(RawError::Open(_))));
        }
        assert!(matches!(read(Source::Path(Path::new("/no/such/file.nef")), ReadOptions::default()), Err(RawError::Open(_))));
    }
}
