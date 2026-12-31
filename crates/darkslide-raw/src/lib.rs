//! Reads a camera's RAW file into the picture DarkSlide converts. The camera
//! formats come from rawler (LGPL-2.1); the demosaic for film is our own.

mod film_demosaic;
pub mod payload;

use film_demosaic::{demosaic, Mosaic, Window};
use std::fmt;
use std::path::Path;
use std::sync::Arc;

use rawler::decoders::{RawDecodeParams, RawMetadata};
use rawler::formats::tiff::Rational;
use rawler::imgop::develop::{Intermediate, ProcessingStep, RawDevelop};
use rawler::imgop::sensor::SensorType;
use rawler::imgop::{Dim2, Point, Rect};
use rawler::rawimage::{RawImageData, RawPhotometricInterpretation};
use rawler::rawsource::RawSource;
use rawler::RawlerError;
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
    pub optics: Optics,
    /// Maker and model.
    pub camera: String,
}

/// What the camera noted about its lens. A manual lens says nothing.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Optics {
    pub lens: Option<String>,
    /// In millimetres.
    pub focal_length: Option<f32>,
    /// As an f-number.
    pub aperture: Option<f32>,
}

/// What a file is, without decoding its pixels.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Probe {
    pub camera: String,
    pub width: u32,
    pub height: u32,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RawError {
    /// The file cannot be read, or is not a RAW of a known camera.
    Open(String),
    /// A RAW, from a camera that rawler does not know.
    UnknownCamera(String),
    NikonHighEfficiency,
    Decode(String),
    Develop(String),
}

impl fmt::Display for RawError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Open(message) | Self::Develop(message) => f.write_str(message),
            Self::Decode(message) => write!(f, "This RAW file is damaged or incomplete. ({message})"),
            Self::UnknownCamera(camera) => write!(f, "DarkSlide cannot read RAW files from this camera yet ({camera}). Convert the file to DNG or TIFF."),
            Self::NikonHighEfficiency => f.write_str("DarkSlide cannot read Nikon High Efficiency or High Efficiency★ NEFs. For future scans, choose Lossless compressed RAW in the camera."),
        }
    }
}

impl std::error::Error for RawError {}

impl RawError {
    /// A name that does not change with the wording.
    pub fn code(&self) -> &'static str {
        match self {
            Self::Open(_) => "RAW_UNREADABLE",
            Self::UnknownCamera(_) => "RAW_UNKNOWN_CAMERA",
            Self::NikonHighEfficiency => "RAW_HIGH_EFFICIENCY",
            Self::Decode(_) | Self::Develop(_) => "RAW_DAMAGED",
        }
    }
}

/// What has just been done, in this order.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Step { Opened, Decoded, MetadataRead, Developed }

pub fn read(source: Source<'_>, options: ReadOptions) -> Result<RawScan, RawError> {
    read_with(source, options, &mut |_| {})
}

/// The same, telling the caller after each step.
pub fn read_with(source: Source<'_>, options: ReadOptions, done: &mut dyn FnMut(Step)) -> Result<RawScan, RawError> {
    let raw_source = open(source)?;
    let decoder = rawler::get_decoder(&raw_source).map_err(open_error)?;
    done(Step::Opened);
    let params = RawDecodeParams::default();
    let raw_image = decoder.raw_image(&raw_source, &params, false).map_err(decode_error)?;
    done(Step::Decoded);
    // Reuse the parser and mapped source. analyze_metadata also decodes a
    // dummy image and hashes the whole file, neither needed for orientation.
    let metadata = decoder.raw_metadata(&raw_source, &params).ok();
    let orientation = metadata.as_ref().and_then(|metadata| metadata.exif.orientation);
    let optics = metadata.map(optics).unwrap_or_default();
    done(Step::MetadataRead);
    // Without a file system the whole file is in memory. It is no longer needed.
    drop(decoder);
    drop(raw_source);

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
    Ok(RawScan { width, height, data, orientation, camera_to_srgb, optics, camera: camera_name(&raw_image) })
}

/// Looks at a file without decoding it. Also finds what cannot be read.
pub fn probe(source: Source<'_>) -> Result<Probe, RawError> {
    let raw_source = open(source)?;
    let decoder = rawler::get_decoder(&raw_source).map_err(open_error)?;
    let raw_image = decoder.raw_image(&raw_source, &RawDecodeParams::default(), true).map_err(decode_error)?;
    let size = raw_image.crop_area.or(raw_image.active_area).map_or(raw_image.dim(), |area| area.d);
    Ok(Probe { camera: camera_name(&raw_image), width: size.w as u32, height: size.h as u32 })
}

fn camera_name(image: &rawler::RawImage) -> String {
    format!("{} {}", image.camera.clean_make, image.camera.clean_model).trim().to_string()
}

fn open(source: Source<'_>) -> Result<RawSource, RawError> {
    match source {
        Source::Path(path) => RawSource::new(path).map_err(|error| RawError::Open(error.to_string())),
        Source::Bytes(bytes) => Ok(RawSource::new_from_shared_vec(bytes)),
    }
}

fn optics(metadata: RawMetadata) -> Optics {
    let positive = |value: Option<Rational>| value.map(|value| value.n as f32 / value.d as f32).filter(|value| value.is_finite() && *value > 0.0);
    let lens = metadata.lens.map(|lens| lens.lens_name).or(metadata.exif.lens_model);
    Optics {
        lens: lens.map(|name| name.trim_matches(|c: char| c.is_whitespace() || c == '\0').to_string()).filter(|name| !name.is_empty()),
        focal_length: positive(metadata.exif.focal_length),
        aperture: positive(metadata.exif.fnumber),
    }
}

fn open_error(error: RawlerError) -> RawError {
    match error {
        RawlerError::Unsupported { make, model, .. } if !make.is_empty() || !model.is_empty() => {
            // Some makers repeat their name in the model.
            let camera = if model.starts_with(&make) { model } else { format!("{make} {model}") };
            RawError::UnknownCamera(camera.trim().to_string())
        }
        RawlerError::Unsupported { .. } => RawError::Open("This is not a RAW file that DarkSlide can read, or it is damaged.".into()),
        RawlerError::DecoderFailed(_) => RawError::Open(error.to_string()),
    }
}

fn decode_error(error: RawlerError) -> RawError {
    if matches!(error, RawlerError::Unsupported { .. }) { return open_error(error); }
    let message = error.to_string();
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

/// `srgb_encode` as a 16-bit code.
fn srgb_code(value: f32) -> u16 {
    #[cfg(target_arch = "wasm32")]
    return srgb_curve::code(value);
    #[cfg(not(target_arch = "wasm32"))]
    return (srgb_encode(value) * 65535.0).round() as u16;
}

/// The same from a table, at most one code away. WebAssembly has no `powf` of
/// its own, and the replacement took almost half of the time to read a RAW.
#[cfg(any(test, target_arch = "wasm32"))]
mod srgb_curve {
    use std::sync::LazyLock;

    /// A step is 1/1024 of the way from one power of two to the next.
    const SHIFT: u32 = 13;
    const FIRST: u32 = 0x3B00_0000; // 2^-9, just below where the curve bends
    const ONE: u32 = 0x3F80_0000;
    static TABLE: LazyLock<Vec<f32>> = LazyLock::new(|| {
        (FIRST >> SHIFT..=(ONE >> SHIFT) + 1).map(|step| super::srgb_encode(f32::from_bits(step << SHIFT)) * 65535.0).collect()
    });

    pub fn code(value: f32) -> u16 {
        if value.is_nan() || value <= 0.003_130_8 { return (value.max(0.0) * 12.92 * 65535.0 + 0.5) as u16; }
        let bits = value.min(1.0).to_bits();
        let step = ((bits - FIRST) >> SHIFT) as usize;
        let part = (bits & ((1 << SHIFT) - 1)) as f32 / (1 << SHIFT) as f32;
        let table = &**TABLE;
        (table[step] + (table[step + 1] - table[step]) * part + 0.5) as u16
    }
}

fn camera_native_to_srgb_u16(pixels: &[[f32; 3]]) -> Vec<u16> {
    let mut data = vec![0; pixels.len() * 3];
    data.par_chunks_mut(3).zip(pixels.par_iter()).for_each(|(output, pixel)| {
        for (sample, value) in output.iter_mut().zip(pixel) {
            *sample = srgb_code(*value);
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
    let sensor = Rect::new(Point::zero(), Dim2::new(raw_image.width, raw_image.height));
    let active = raw_image.active_area.unwrap_or(sensor);
    let window = match raw_image.crop_area.map(|crop| crop.adapt(&active)) {
        Some(crop) if crop.d != active.d => Window { x: crop.p.x, y: crop.p.y, width: crop.d.w, height: crop.d.h },
        _ => Window { x: 0, y: 0, width: active.d.w, height: active.d.h },
    };
    let samples = match &raw_image.data { RawImageData::Integer(data) => data.len(), RawImageData::Float(data) => data.len() };
    if samples != sensor.d.w * sensor.d.h || active.p.x + active.d.w > sensor.d.w || active.p.y + active.d.h > sensor.d.h {
        return None;
    }
    let read = scaled_rows(raw_image, active.p.x, active.p.y);
    let cfa = [(0, 0), (0, 1), (1, 0), (1, 1)].map(|(y, x)| cfa.color_at(active.p.y + y, active.p.x + x));
    let mosaic = Mosaic { width: active.d.w, height: active.d.h, cfa, read };
    let data = demosaic(&mosaic, window, srgb_code)?;
    Some((window.width as u32, window.height as u32, data))
}

/// Reads rows from (left, top) on, between black and white level, exactly as
/// rawler's `apply_scaling` would, but without a second copy of the sensor. Like
/// there, the last row or column of an odd size stays as it is.
fn scaled_rows(raw_image: &rawler::RawImage, left: usize, top: usize) -> impl Fn(usize, &mut [f32]) + Sync + '_ {
    let (black, white) = (raw_image.blacklevel.as_bayer_array(), raw_image.whitelevel.as_bayer_array());
    let range: [f32; 4] = std::array::from_fn(|i| white[i] - black[i]);
    let (width, even_width, even_height) = (raw_image.width, raw_image.width & !1, raw_image.height & !1);
    move |row, output| {
        let y = top + row;
        let start = y * width + left;
        match &raw_image.data {
            RawImageData::Integer(data) => output.iter_mut().zip(&data[start..]).for_each(|(to, from)| *to = f32::from(*from)),
            RawImageData::Float(data) => output.copy_from_slice(&data[start..][..output.len()]),
        }
        if y >= even_height { return; }
        for (x, value) in (left..even_width).zip(output) {
            let i = (y & 1) * 2 + (x & 1);
            let above = *value - black[i];
            *value = if above.is_sign_negative() { 0.0 } else { above } / range[i];
        }
    }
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
            assert!(decode_error(RawlerError::DecoderFailed(error)).to_string().contains("Lossless compressed"));
        }
        assert!(matches!(decode_error(RawlerError::DecoderFailed("Truncated NEF".into())), RawError::Decode(message) if message.contains("Truncated NEF")));
    }

    #[test]
    fn an_unknown_camera_is_named_once() {
        let error = |make: &str, model: &str| open_error(RawlerError::Unsupported { what: "Unknown camera".into(), make: make.into(), model: model.into(), mode: String::new() });
        assert_eq!(error("NIKON", "NIKON Z 99"), RawError::UnknownCamera("NIKON Z 99".into()));
        assert_eq!(error("SONY", "ILCE-99"), RawError::UnknownCamera("SONY ILCE-99".into()));
        assert_eq!(error("", "").code(), "RAW_UNREADABLE");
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
    fn rows_are_scaled_as_rawler_does_it() {
        use rawler::rawimage::{BlackLevel, WhiteLevel};
        for (width, height) in [(6, 4), (7, 5)] {
            let data: Vec<u16> = (0..width * height).map(|i| (i * 7919 % 4096) as u16).collect();
            let mut raw_image = rawler::RawImage::new(Default::default(), rawler::pixarray::PixU16::new_with(data, width, height), 1, [1.0; 4],
                RawPhotometricInterpretation::Cfa(rawler::rawimage::CFAConfig::new(&rawler::CFA::new("RGGB"), &Default::default())),
                Some(BlackLevel::new(&[100u16, 200, 300, 400], 2, 2, 1)), Some(WhiteLevel::new(vec![4000, 3900, 3800, 3700])), false);
            let mut rows = vec![0.0; width * height];
            for (y, row) in rows.chunks_exact_mut(width).enumerate() { scaled_rows(&raw_image, 0, 0)(y, row); }
            let mut inner = vec![0.0; width - 1];
            scaled_rows(&raw_image, 1, 2)(1, &mut inner);
            assert_eq!(inner, rows[3 * width + 1..4 * width]);
            raw_image.apply_scaling().unwrap();
            assert_eq!(rows, *raw_image.data.as_f32());
        }
    }

    #[test]
    fn the_table_for_browsers_is_at_most_one_code_away() {
        let mut different = 0;
        // Every 97th value a float can have from 0 to a little over 1.
        for bits in (0..0x3F90_0000_u32).step_by(97) {
            let value = f32::from_bits(bits);
            let distance = srgb_curve::code(value).abs_diff(srgb_code(value));
            assert!(distance <= 1, "{value}");
            different += u32::from(distance);
        }
        assert!(different < 0x3F90_0000 / 97 / 500, "{different}");
        for value in [-1.0, -0.0, f32::NEG_INFINITY, f32::INFINITY, 1.0, 2.0, f32::NAN] { assert_eq!(srgb_curve::code(value), srgb_code(value), "{value}"); }
    }

    #[test]
    fn what_is_not_a_raw_is_refused_from_bytes_and_from_disk() {
        for bytes in [vec![], vec![0; 64], b"II*\0\x08\0\0\0\0\0\0\0\0\0".to_vec()] {
            assert!(matches!(read(Source::Bytes(Arc::new(bytes)), ReadOptions::default()), Err(RawError::Open(_))));
        }
        assert!(matches!(probe(Source::Bytes(Arc::new(vec![0; 64]))), Err(RawError::Open(_))));
        assert!(matches!(read(Source::Path(Path::new("/no/such/file.nef")), ReadOptions::default()), Err(RawError::Open(_))));
    }
}
