
mod analysis;
mod dust_search;
mod export;
mod export_activity;
mod file_access;
mod film_base;
mod film_demosaic;
#[cfg(target_os = "macos")]
mod large_buffers;
mod scan_trace;
mod preview_conversion;

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Condvar, Mutex, OnceLock};

use rawler::decoders::RawDecodeParams;
use rawler::rawsource::RawSource;
use rawler::imgop::develop::{Intermediate, ProcessingStep, RawDevelop};
use rawler::imgop::sensor::SensorType;
use rawler::pixarray::Color2D;
use rawler::rawimage::RawPhotometricInterpretation;
use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use file_access::{FileAccess, IMAGE_EXTENSIONS, RAW_EXTENSIONS, TEXT_EXTENSIONS};
use tauri::menu::{AboutMetadataBuilder, MenuBuilder, MenuItemBuilder, PredefinedMenuItem, SubmenuBuilder};
use tauri::Emitter;
use tauri::Manager;
use tauri_plugin_fs::FsExt;
#[cfg(target_os = "macos")]
use tauri::RunEvent;

#[cfg(target_os = "macos")]
#[global_allocator]
static ALLOCATOR: large_buffers::ReturnLargeBuffers = large_buffers::ReturnLargeBuffers;

const GITHUB_REPOSITORY_URL: &str = env!("CARGO_PKG_REPOSITORY");

// Binary RAW transport. JSON-encoding every 16-bit sample made a 24 MP RAW
// cost ~72 million numbers to serialize and parse; this layout carries the
// same samples as little-endian bytes. Keep in sync with src/utils/rawImport.ts.
//
//  0..8   magic "DSRIPC01"
//  8..10  version (u16)
// 10..12  bits per sample (u16, always 16)
// 12..16  width (u32)
// 16..20  height (u32)
// 20..22  EXIF orientation (u16, 0 = none)
// 22      transfer (u8, 0 = sRGB)
// 23      colour space (u8, 0 = sRGB, 1 = camera-native RGB, sRGB-encoded)
// 24..32  sample count (u64, width * height * 3)
// 32..68  camera RGB -> linear sRGB matrix (9 x f32, row-major; zero when
//         the samples are already sRGB), applied after inversion
// 68..    RGB samples (u16 little-endian)
const RAW_IPC_MAGIC: &[u8; 8] = b"DSRIPC01";
const RAW_IPC_VERSION: u16 = 2;
const RAW_IPC_HEADER_BYTES: usize = 68;
// Developing a RAW takes about 1 GB and already uses every core, so a second
// one at the same time costs memory without saving time.
const RAW_DECODE_CONCURRENCY: usize = 1;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SavedFileResult {
    saved_path: String,
}

#[derive(Default)]
struct PendingOpenedFiles(Mutex<PendingOpenedFilesState>);

#[derive(Default)]
struct PendingOpenedFilesState {
    paths: Vec<String>,
    listener_ready: bool,
}

struct DecodedRaw {
    width: u32,
    height: u32,
    data: Vec<u16>,
    orientation: Option<u16>,
    // Set when `data` is camera-native RGB: the matrix that maps it to sRGB.
    camera_to_srgb: Option<[f32; 9]>,
}

impl DecodedRaw {
    fn into_scan(self) -> export::Scan {
        export::Scan { width: self.width as usize, height: self.height as usize, data: self.data }
    }
}

struct DecodeLimiter {
    available: Mutex<usize>,
    ready: Condvar,
}

struct DecodePermit<'a> {
    limiter: &'a DecodeLimiter,
}

impl DecodeLimiter {
    fn new(capacity: usize) -> Self {
        Self {
            available: Mutex::new(capacity.max(1)),
            ready: Condvar::new(),
        }
    }

    // Blocks the calling thread; only call from a blocking worker thread.
    fn acquire(&self) -> Result<DecodePermit<'_>, String> {
        let mut available = self.available.lock().map_err(|error| error.to_string())?;
        while *available == 0 {
            available = self.ready.wait(available).map_err(|error| error.to_string())?;
        }
        *available -= 1;
        Ok(DecodePermit { limiter: self })
    }
}

impl DecodeLimiter {
    fn try_acquire(&self) -> Option<DecodePermit<'_>> {
        let mut available = self.available.lock().ok()?;
        if *available == 0 { return None; }
        *available -= 1;
        Some(DecodePermit { limiter: self })
    }

    fn is_busy(&self) -> bool { self.available.lock().map(|available| *available == 0).unwrap_or(true) }
}

impl Drop for DecodePermit<'_> {
    fn drop(&mut self) {
        if let Ok(mut available) = self.limiter.available.lock() {
            *available += 1;
            self.limiter.ready.notify_one();
        }
    }
}

fn raw_decode_limiter() -> &'static DecodeLimiter {
    static LIMITER: OnceLock<DecodeLimiter> = OnceLock::new();
    LIMITER.get_or_init(|| DecodeLimiter::new(RAW_DECODE_CONCURRENCY))
}

fn encode_raw_header(decoded: &DecodedRaw) -> Result<Vec<u8>, String> {
    let expected_samples = u64::from(decoded.width)
        .checked_mul(u64::from(decoded.height))
        .and_then(|value| value.checked_mul(3))
        .ok_or_else(|| "RAW dimensions overflowed.".to_string())?;
    if decoded.data.len() as u64 != expected_samples {
        return Err(format!(
            "RAW decode produced {} samples for a {}x{} image.",
            decoded.data.len(),
            decoded.width,
            decoded.height,
        ));
    }

    let mut bytes = Vec::with_capacity(RAW_IPC_HEADER_BYTES);
    bytes.extend_from_slice(RAW_IPC_MAGIC);
    bytes.extend_from_slice(&RAW_IPC_VERSION.to_le_bytes());
    bytes.extend_from_slice(&16_u16.to_le_bytes());
    bytes.extend_from_slice(&decoded.width.to_le_bytes());
    bytes.extend_from_slice(&decoded.height.to_le_bytes());
    bytes.extend_from_slice(&decoded.orientation.unwrap_or(0).to_le_bytes());
    bytes.push(0);
    bytes.push(u8::from(decoded.camera_to_srgb.is_some()));
    bytes.extend_from_slice(&expected_samples.to_le_bytes());
    for value in decoded.camera_to_srgb.unwrap_or([0.0; 9]) {
        bytes.extend_from_slice(&value.to_le_bytes());
    }
    debug_assert_eq!(bytes.len(), RAW_IPC_HEADER_BYTES);
    Ok(bytes)
}

fn encode_raw_ipc_payload(decoded: &DecodedRaw) -> Result<Vec<u8>, String> {
    let mut bytes = encode_raw_header(decoded)?;
    append_raw_samples(&mut bytes, &decoded.data);
    Ok(bytes)
}

fn append_raw_samples(bytes: &mut Vec<u8>, data: &[u16]) {
    #[cfg(target_endian = "little")]
    bytes.extend_from_slice(bytemuck::cast_slice(data));
    #[cfg(target_endian = "big")]
    for sample in data {
        bytes.extend_from_slice(&sample.to_le_bytes());
    }
}

async fn run_raw_decode<T: Send + 'static>(
    path: String,
    classic: bool,
    finish: impl FnOnce(DecodedRaw) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    // Developing a RAW takes seconds; keep it off the main (UI) thread.
    tauri::async_runtime::spawn_blocking(move || {
        let _permit = raw_decode_limiter().acquire()?;
        finish(decode_raw_pixels(&path, classic)?)
    })
    .await
    .map_err(|error| error.to_string())?
}

// `classic` gives the pixels DarkSlide 1.3 worked from. Edits saved by 1.3 are
// analysed on them, as a small change can make its film base finder choose
// another area.
/// Runs a file task off the interface thread, with what the user has allowed.
async fn with_file_access<T: Send + 'static>(
    app: tauri::AppHandle,
    task: impl FnOnce(&FileAccess, file_access::Granted) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let access = app.state::<FileAccess>();
        let scope = app.try_fs_scope();
        task(&access, &|path| scope.as_ref().is_some_and(|scope| scope.is_allowed(path)))
    }).await.map_err(|error| error.to_string())?
}

/// Speculative work must never queue behind an import. A foreground read
/// waiting for this same scan rechecks the cache after acquiring its permit.
#[tauri::command]
async fn warm_scan(app: tauri::AppHandle, path: String) -> Result<(), String> {
    let path = readable_raw(&app, &path).await?;
    tauri::async_runtime::spawn_blocking(move || {
        let cache = app.state::<export::ScanCache>();
        let Some(_permit) = raw_decode_limiter().try_acquire() else { return Ok(()) };
        if cache.get(&path).is_some() || !cache.has_room_for_neighbour() { return Ok(()); }
        let decoded = decode_raw_pixels(path.to_str().ok_or("Unsupported path.")?, false)?;
        let header = encode_raw_header(&decoded)?;
        cache.keep(&path, Arc::new(decoded.into_scan()), header);
        Ok(())
    }).await.map_err(|error| error.to_string())?
}

#[tauri::command]
async fn decode_raw_binary(app: tauri::AppHandle, path: String, classic: Option<bool>, full: Option<bool>, recover: Option<bool>) -> Result<tauri::ipc::Response, String> {
    let path = with_file_access(app.clone(), move |access, granted| {
        let path = access.readable(Path::new(&path), RAW_EXTENSIONS, granted)?;
        access.remember_file(&path);
        path.into_os_string().into_string().map_err(|_| "The file path contains unsupported characters.".to_string())
    }).await?;
    let classic = classic.unwrap_or(false);
    let full = classic || full.unwrap_or(false);
    app.state::<export::OpenScans>().check(Path::new(&path), !full && !recover.unwrap_or(false))?;
    if !classic {
        if let Some((scan, mut header)) = app.state::<export::ScanCache>().lookup(Path::new(&path)) {
            if full {
                header = tauri::async_runtime::spawn_blocking(move || {
                    append_raw_samples(&mut header, &scan.data);
                    header
                }).await.map_err(|error| error.to_string())?;
            }
            return Ok(tauri::ipc::Response::new(header));
        }
    }
    let bytes = tauri::async_runtime::spawn_blocking(move || -> Result<Vec<u8>, String> {
        let _permit = raw_decode_limiter().acquire()?;
        let cache = app.state::<export::ScanCache>();
        if !full {
            if let Some((_, header)) = cache.lookup(Path::new(&path)) { return Ok(header); }
        }
        cache.reserve_decode();
        let decoded = decode_raw_pixels(&path, classic)?;
        let bytes = if full { encode_raw_ipc_payload(&decoded)? } else { encode_raw_header(&decoded)? };
        if !classic { cache.keep(Path::new(&path), Arc::new(decoded.into_scan()), bytes[..RAW_IPC_HEADER_BYTES].to_vec()); }
        Ok(bytes)
    }).await.map_err(|error| error.to_string())??;
    Ok(tauri::ipc::Response::new(bytes))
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

fn decode_raw_pixels(path: &str, classic: bool) -> Result<DecodedRaw, String> {
    decode_raw_pixels_timed(path, classic, &mut RawDecodeTimings::default())
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RawDecodeTimings {
    source_ms: f64,
    decode_ms: f64,
    metadata_ms: f64,
    develop_ms: f64,
    pack_ms: f64,
    total_ms: f64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RawPerformanceReport {
    width: u32,
    height: u32,
    orientation: Option<u16>,
    payload_bytes: usize,
    timings: RawDecodeTimings,
}

/// Release-build benchmark entry point; optionally saves the exact binary
/// handoff for end-to-end/browser parity tests using real camera files.
pub fn benchmark_raw(path: &str, output: Option<&str>, classic: bool) -> Result<RawPerformanceReport, String> {
    let start = std::time::Instant::now();
    let mut timings = RawDecodeTimings::default();
    let decoded = decode_raw_pixels_timed(path, classic, &mut timings)?;
    let pack = std::time::Instant::now();
    let bytes = encode_raw_ipc_payload(&decoded)?;
    timings.pack_ms = pack.elapsed().as_secs_f64() * 1000.0;
    timings.total_ms = start.elapsed().as_secs_f64() * 1000.0;
    if let Some(output) = output { fs::write(output, &bytes).map_err(|error| error.to_string())?; }
    Ok(RawPerformanceReport { width: decoded.width, height: decoded.height,
        orientation: decoded.orientation, payload_bytes: bytes.len(), timings })
}

fn raw_decode_message(message: String) -> String {
    // rawler currently spells both HE variants "HighEfficency" in its error.
    if message.contains("NEF compression")
        && (message.contains("HighEfficency") || message.contains("HighEfficiency"))
    {
        return "DarkSlide cannot read Nikon High Efficiency or High Efficiency★ NEFs. For future scans, choose Lossless compressed RAW in the camera.".into();
    }
    message
}

fn decode_raw_pixels_timed(path: &str, classic: bool, timings: &mut RawDecodeTimings) -> Result<DecodedRaw, String> {
    let start = std::time::Instant::now();
    let raw_source = RawSource::new(Path::new(path)).map_err(|error| error.to_string())?;
    let decoder = rawler::get_decoder(&raw_source).map_err(|error| error.to_string())?;
    timings.source_ms = start.elapsed().as_secs_f64() * 1000.0;
    let params = RawDecodeParams::default();
    let start = std::time::Instant::now();
    let raw_image = decoder.raw_image(&raw_source, &params, false).map_err(|error| raw_decode_message(error.to_string()))?;
    timings.decode_ms = start.elapsed().as_secs_f64() * 1000.0;
    // Reuse the parser and mapped source. analyze_metadata also decodes a
    // dummy image and hashes the whole file, neither needed for orientation.
    let start = std::time::Instant::now();
    let orientation = decoder.raw_metadata(&raw_source, &params).ok()
        .and_then(|metadata| metadata.exif.orientation);
    timings.metadata_ms = start.elapsed().as_secs_f64() * 1000.0;
    let start = std::time::Instant::now();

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
    let film = if classic { None } else { develop_film_bayer(&raw_image) };
    let native = film.or_else(|| develop_native(&raw_image));
    // Monochrome and four-colour sensors keep the calibrated development.
    let (width, height, data, camera_to_srgb) = match native {
        Some((width, height, data)) => (width, height, data, camera_to_srgb_matrix(&raw_image)),
        None => {
            let (width, height, data) = develop_calibrated_rgb16(&raw_image)?;
            (width, height, data, None)
        }
    };

    timings.develop_ms = start.elapsed().as_secs_f64() * 1000.0;
    Ok(DecodedRaw {
        width,
        height,
        data,
        orientation,
        camera_to_srgb,
    })
}

/// Runs one export job on raw 16-bit samples, for `npm run bench:export`.
/// Returns the time in milliseconds.
pub fn benchmark_export(job: &Path, samples: &Path, output: &Path) -> Result<f64, String> {
    let read = |path: &Path| fs::read(path).map_err(|error| error.to_string());
    let job = export::Job::parse(&read(job)?)?;
    let data: Vec<u16> = read(samples)?.chunks_exact(2).map(|pair| u16::from_le_bytes([pair[0], pair[1]])).collect();
    let (width, height) = job.size();
    let scan = export::Scan { width, height, data };
    let start = std::time::Instant::now();
    let file = export::render(&job, &scan, &|_, _| {})?;
    let took = start.elapsed().as_secs_f64() * 1000.0;
    fs::write(output, file).map_err(|error| error.to_string())?;
    Ok(took)
}

/// Runs analysis requests on raw 16-bit samples, for `npm run bench:analysis`.
/// Returns the reply to each as JSON, with the time in milliseconds. An overview
/// is written beside its request, as `.out`.
pub fn benchmark_analysis(samples: &Path, jobs: &[PathBuf]) -> Result<Vec<(f64, String)>, String> {
    let read = |path: &Path| fs::read(path).map_err(|error| error.to_string());
    let data: Vec<u16> = read(samples)?.chunks_exact(2).map(|pair| u16::from_le_bytes([pair[0], pair[1]])).collect();
    let mut scan = export::Scan { width: 0, height: 0, data };
    jobs.iter().map(|path| {
        let job = analysis::Job::parse(&read(path)?)?;
        (scan.width, scan.height) = (job.width, job.height);
        let start = std::time::Instant::now();
        if job.wants_overview() || job.wants_region() {
            let bytes = if job.wants_region() { job.region(&scan)? } else { job.overview(&scan)? };
            let took = start.elapsed().as_secs_f64() * 1000.0;
            fs::write(path.with_extension("out"), bytes).map_err(|error| error.to_string())?;
            return Ok((took, "null".to_string()));
        }
        let reply = if job.wants_dust() { serde_json::to_string(&job.dust(&scan, &|_, _| {})?) } else { serde_json::to_string(&job.film_base(&scan)?) };
        Ok((start.elapsed().as_secs_f64() * 1000.0, reply.map_err(|error| error.to_string())?))
    }).collect()
}

fn split_filename(filename: &str) -> (String, String) {
    if let Some(extension_index) = filename.rfind('.').filter(|index| *index > 0) {
        (
            filename[..extension_index].to_string(),
            filename[extension_index..].to_string(),
        )
    } else {
        (filename.to_string(), String::new())
    }
}

fn candidate_filename(filename: &str, attempt: usize) -> String {
    if attempt == 0 {
        return filename.to_string();
    }

    let (base_name, extension) = split_filename(filename);
    format!("{base_name}-{}{extension}", attempt + 1)
}

fn next_available_file_path(destination_directory: &Path, filename: &str) -> Result<PathBuf, String> {
    for attempt in 0..1000 {
        let candidate = destination_directory.join(candidate_filename(filename, attempt));
        if !candidate.exists() {
            return Ok(candidate);
        }
    }

    Err("Could not determine a unique filename for the batch export.".to_string())
}

fn save_blob_to_directory_inner(
    bytes: &[u8],
    filename: &str,
    destination_directory: &Path,
) -> Result<String, String> {
    let sanitized_filename = Path::new(filename)
        .file_name()
        .and_then(|value| value.to_str())
        .filter(|value| !value.trim().is_empty())
        .ok_or_else(|| "Cannot save exported file without a filename.".to_string())?;
    let saved_path = file_access::write_new_atomically(destination_directory, bytes, || {
        next_available_file_path(destination_directory, sanitized_filename)
    })?;

    Ok(saved_path.to_string_lossy().into_owned())
}

fn request_header(request: &tauri::ipc::Request<'_>, name: &str) -> Result<String, String> {
    let value = request.headers().get(name).and_then(|value| value.to_str().ok())
        .ok_or_else(|| format!("Missing export header: {name}"))?;
    percent_encoding::percent_decode_str(value).decode_utf8()
        .map(|value| value.into_owned()).map_err(|error| error.to_string())
}

fn request_bytes(request: &tauri::ipc::Request<'_>) -> Result<Vec<u8>, String> {
    match request.body() {
        tauri::ipc::InvokeBody::Raw(bytes) => Ok(bytes.clone()),
        _ => Err("Export requires a binary request body.".into()),
    }
}

#[tauri::command]
async fn save_blob_to_directory_binary(app: tauri::AppHandle, request: tauri::ipc::Request<'_>) -> Result<SavedFileResult, String> {
    let filename = request_header(&request, "x-darkslide-filename")?;
    let directory = request_header(&request, "x-darkslide-directory")?;
    let bytes = request_bytes(&request)?;
    with_file_access(app, move |access, granted| {
        let folder = access.writable_folder(Path::new(&directory), granted)?;
        save_blob_to_directory_inner(&bytes, &filename, &folder)
            .map(|saved_path| SavedFileResult { saved_path })
    }).await
}

/// Writes an export to the exact name chosen in the save dialog.
#[tauri::command]
async fn save_file_binary(app: tauri::AppHandle, request: tauri::ipc::Request<'_>) -> Result<(), String> {
    let path = request_header(&request, "x-darkslide-path")?;
    let bytes = request_bytes(&request)?;
    with_file_access(app, move |access, granted| write_export(access, granted, &path, &bytes)).await
}

fn write_export(access: &FileAccess, granted: file_access::Granted, path: &str, bytes: &[u8]) -> Result<(), String> {
    let path = access.writable_file(Path::new(path), granted)?;
    if !file_access::has_extension(&path, IMAGE_EXTENSIONS) {
        return Err("Exports must keep an image file extension.".to_string());
    }
    file_access::write_atomically(&path, bytes)
}

#[derive(Clone, Serialize)]
struct EngineProgress { id: String, step: String, fraction: f64 }

/// Tells the interface how far a request has come.
fn progress_reporter(app: &tauri::AppHandle, id: &str) -> impl Fn(&str, f64) + Send + Sync + 'static {
    let (app, id) = (app.clone(), id.to_string());
    move |step: &str, fraction: f64| {
        let _ = app.emit("engine-progress", EngineProgress { id: id.clone(), step: step.to_string(), fraction });
    }
}

async fn readable_raw(app: &tauri::AppHandle, path: &str) -> Result<PathBuf, String> {
    let path = PathBuf::from(path);
    let resolved = with_file_access(app.clone(), move |access, granted| access.readable(&path, RAW_EXTENSIONS, granted)).await?;
    app.state::<export::OpenScans>().check(&resolved, false)?;
    Ok(resolved)
}

/// The scan if it is the one decoded last, or else decoded again.
async fn scan_of(app: &tauri::AppHandle, path: &Path, report: &(dyn Fn(&str, f64) + Send + Sync)) -> Result<Arc<export::Scan>, String> {
    if let Some(scan) = app.state::<export::ScanCache>().get(path) { return Ok(scan); }
    report("Reading the scan", 0.0);
    app.state::<export::ScanCache>().reserve_decode();
    let (scan, header) = run_raw_decode(path.to_string_lossy().into_owned(), false, |decoded| {
        let header = encode_raw_header(&decoded)?;
        Ok((Arc::new(decoded.into_scan()), header))
    }).await?;
    app.state::<export::ScanCache>().keep(path, Arc::clone(&scan), header);
    Ok(scan)
}

#[tauri::command]
async fn convert_preview(request: tauri::ipc::Request<'_>) -> Result<tauri::ipc::Response, String> {
    let bytes = request_bytes(&request)?;
    let pixels = tauri::async_runtime::spawn_blocking(move || preview_conversion::convert(&bytes))
        .await.map_err(|error| error.to_string())??;
    Ok(tauri::ipc::Response::new(pixels))
}

#[tauri::command]
async fn prepare_bands(app: tauri::AppHandle, request: tauri::ipc::Request<'_>) -> Result<(), String> {
    let job = export::Job::parse(&request_bytes(&request)?)?;
    let path = readable_raw(&app, &job.path).await?;
    let report = progress_reporter(&app, &job.id);
    let scan = scan_of(&app, &path, &report).await?;
    tauri::async_runtime::spawn_blocking(move || app.state::<export::BandSource>().start(job, scan, &report))
        .await.map_err(|error| error.to_string())?
}

#[tauri::command]
async fn read_band(app: tauri::AppHandle, id: String, first: usize, count: usize) -> Result<tauri::ipc::Response, String> {
    let bytes = tauri::async_runtime::spawn_blocking(move || app.state::<export::BandSource>().read(&id, first, count))
        .await.map_err(|error| error.to_string())??;
    Ok(tauri::ipc::Response::new(bytes))
}

/// Makes a full-size export and keeps the file until it is saved or discarded.
#[tauri::command]
async fn render_export(app: tauri::AppHandle, request: tauri::ipc::Request<'_>) -> Result<(), String> {
    let job = export::Job::parse(&request_bytes(&request)?)?;
    let path = readable_raw(&app, &job.path).await?;
    let report = progress_reporter(&app, &job.id);
    let scan = scan_of(&app, &path, &report).await?;
    tauri::async_runtime::spawn_blocking(move || {
        let file = export::render(&job, &scan, &report)?;
        app.state::<export::FinishedExports>().add(job.id, file);
        Ok(())
    }).await.map_err(|error| error.to_string())?
}

/// Measures the film base of the scan that was just decoded. Never decodes it
/// again: the worker measures it faster than that.
#[tauri::command]
async fn measure_film_base(app: tauri::AppHandle, request: tauri::ipc::Request<'_>) -> Result<Option<film_base::Measure>, String> {
    let job = analysis::Job::parse(&request_bytes(&request)?)?;
    let path = readable_raw(&app, &job.path).await?;
    let scan = app.state::<export::ScanCache>().get(&path).ok_or("Another scan has been opened since.")?;
    tauri::async_runtime::spawn_blocking(move || job.film_base(&scan)).await.map_err(|error| error.to_string())?
}

#[tauri::command]
async fn read_region(app: tauri::AppHandle, request: tauri::ipc::Request<'_>) -> Result<tauri::ipc::Response, String> {
    let job = analysis::Job::parse(&request_bytes(&request)?)?;
    let path = readable_raw(&app, &job.path).await?;
    let scan = scan_of(&app, &path, &progress_reporter(&app, &job.id)).await?;
    let bytes = tauri::async_runtime::spawn_blocking(move || job.region(&scan)).await.map_err(|error| error.to_string())??;
    Ok(tauri::ipc::Response::new(bytes))
}

/// Smaller pictures, samples and dust trace of the scan that was just decoded.
/// Like the film base, it never decodes the file again.
#[tauri::command]
async fn read_overview(app: tauri::AppHandle, request: tauri::ipc::Request<'_>) -> Result<tauri::ipc::Response, String> {
    let job = analysis::Job::parse(&request_bytes(&request)?)?;
    let path = readable_raw(&app, &job.path).await?;
    let scan = app.state::<export::ScanCache>().get(&path).ok_or("Another scan has been opened since.")?;
    let bytes = tauri::async_runtime::spawn_blocking(move || job.overview(&scan)).await.map_err(|error| error.to_string())??;
    Ok(tauri::ipc::Response::new(bytes))
}

/// Looks for dust and measures each mark. The interface judges them.
#[tauri::command]
async fn search_dust(app: tauri::AppHandle, request: tauri::ipc::Request<'_>) -> Result<dust_search::Findings, String> {
    let job = analysis::Job::parse(&request_bytes(&request)?)?;
    let path = readable_raw(&app, &job.path).await?;
    // Waiting for other frames to be read, and pushing them out of memory, would
    // cost more than letting the worker search.
    if raw_decode_limiter().is_busy() && app.state::<export::ScanCache>().get(&path).is_none() {
        return Err("Other scans are being read.".to_string());
    }
    let report = progress_reporter(&app, &job.id);
    let scan = scan_of(&app, &path, &report).await?;
    tauri::async_runtime::spawn_blocking(move || job.dust(&scan, &report)).await.map_err(|error| error.to_string())?
}

#[tauri::command]
async fn save_finished_export(app: tauri::AppHandle, id: String, directory: String, filename: String) -> Result<SavedFileResult, String> {
    let file = app.state::<export::FinishedExports>().get(&id)?;
    let saved = with_file_access(app.clone(), move |access, granted| {
        let folder = access.writable_folder(Path::new(&directory), granted)?;
        save_blob_to_directory_inner(&file, &filename, &folder).map(|saved_path| SavedFileResult { saved_path })
    }).await?;
    app.state::<export::FinishedExports>().discard(&id);
    Ok(saved)
}

#[tauri::command]
async fn save_finished_export_as(app: tauri::AppHandle, id: String, path: String) -> Result<(), String> {
    let file = app.state::<export::FinishedExports>().get(&id)?;
    with_file_access(app.clone(), move |access, granted| write_export(access, granted, &path, &file)).await?;
    app.state::<export::FinishedExports>().discard(&id);
    Ok(())
}

#[tauri::command]
fn discard_finished_export(state: tauri::State<'_, export::FinishedExports>, id: String) { state.discard(&id); }

#[cfg(target_os = "macos")]
fn build_open_saved_file_command(path: &str, editor_path: Option<&str>) -> Command {
    let mut command = Command::new("/usr/bin/open");
    if let Some(editor_path) = editor_path.filter(|value| !value.trim().is_empty()) {
        command.arg("-a").arg(editor_path);
    }
    command.arg(path);
    command
}

#[cfg(target_os = "macos")]
fn build_open_url_command(url: &str) -> Command {
    let mut command = Command::new("/usr/bin/open");
    command.arg(url);
    command
}

#[cfg(target_os = "macos")]
fn run_open_saved_file_command(mut command: Command) -> Result<(), String> {
    let output = command
        .output()
        .map_err(|error| format!("Failed to launch /usr/bin/open: {error}"))?;

    if output.status.success() {
        return Ok(());
    }

    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
    let detail = if !stderr.is_empty() {
        stderr
    } else if !stdout.is_empty() {
        stdout
    } else {
        format!("open failed with status {}", output.status)
    };

    Err(detail)
}

#[cfg(target_os = "macos")]
fn open_url_in_browser(url: &str) -> Result<(), String> {
    let command = build_open_url_command(url);
    run_open_saved_file_command(command)
}

#[cfg(target_os = "windows")]
fn open_url_in_browser(url: &str) -> Result<(), String> {
    let output = Command::new("cmd")
        .args(["/C", "start", "", url])
        .output()
        .map_err(|error| format!("Failed to launch browser: {error}"))?;

    if output.status.success() {
        return Ok(());
    }

    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
    let detail = if !stderr.is_empty() {
        stderr
    } else if !stdout.is_empty() {
        stdout
    } else {
        format!("browser launch failed with status {}", output.status)
    };

    Err(detail)
}

#[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
fn open_url_in_browser(url: &str) -> Result<(), String> {
    let output = Command::new("xdg-open")
        .arg(url)
        .output()
        .map_err(|error| format!("Failed to launch browser: {error}"))?;

    if output.status.success() {
        return Ok(());
    }

    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
    let detail = if !stderr.is_empty() {
        stderr
    } else if !stdout.is_empty() {
        stdout
    } else {
        format!("browser launch failed with status {}", output.status)
    };

    Err(detail)
}

#[tauri::command]
async fn read_file_by_path(app: tauri::AppHandle, path: String) -> Result<tauri::ipc::Response, String> {
    with_file_access(app, move |access, granted| {
        let resolved = access.readable(Path::new(&path), IMAGE_EXTENSIONS, granted)?;
        let bytes = fs::read(&resolved).map_err(|error| format!("Failed to read {path}: {error}"))?;
        access.remember_file(&resolved);
        Ok(tauri::ipc::Response::new(bytes))
    }).await
}

#[tauri::command]
async fn file_size_by_path(app: tauri::AppHandle, path: String) -> Result<u64, String> {
    with_file_access(app, move |access, granted| {
        let resolved = access.readable(Path::new(&path), &[IMAGE_EXTENSIONS, RAW_EXTENSIONS].concat(), granted)?;
        fs::metadata(resolved).map(|metadata| metadata.len()).map_err(|error| format!("Failed to stat {path}: {error}"))
    }).await
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
struct FileIdentity {
    size: u64,
    /// Milliseconds since 1970. None when the file system does not say.
    modified_ms: Option<u64>,
}

fn file_identity(path: &Path) -> Option<FileIdentity> {
    let (_, modified, size) = export::stamp(path)?;
    let modified_ms = modified
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|time| time.as_millis() as u64);
    Some(FileIdentity { size, modified_ms })
}

/// Lets the interface recognise a scan it has edited before.
#[tauri::command]
async fn file_identity_by_path(app: tauri::AppHandle, path: String) -> Result<FileIdentity, String> {
    with_file_access(app, move |access, granted| {
        let resolved = access.readable(Path::new(&path), &[IMAGE_EXTENSIONS, RAW_EXTENSIONS].concat(), granted)?;
        file_identity(&resolved).ok_or_else(|| format!("Failed to stat {path}"))
    }).await
}

/// Presets and LUTs chosen in an open dialog.
#[tauri::command]
async fn read_text_file_by_path(app: tauri::AppHandle, path: String) -> Result<String, String> {
    with_file_access(app, move |access, granted| {
        let resolved = access.readable(Path::new(&path), TEXT_EXTENSIONS, granted)?;
        fs::read_to_string(resolved).map_err(|error| format!("Failed to read {path}: {error}"))
    }).await
}

/// Presets and LUTs named in a save dialog.
#[tauri::command]
async fn write_text_file_by_path(app: tauri::AppHandle, path: String, content: String) -> Result<(), String> {
    with_file_access(app, move |access, granted| {
        let path = access.writable_file(Path::new(&path), granted)?;
        if !file_access::has_extension(&path, TEXT_EXTENSIONS) {
            return Err("This file must keep its preset or LUT extension.".to_string());
        }
        file_access::write_atomically(&path, content.as_bytes())
    }).await
}

#[tauri::command]
async fn read_sidecars(app: tauri::AppHandle, source_path: String) -> Result<Vec<String>, String> {
    with_file_access(app, move |access, granted| {
        access.readable(Path::new(&source_path), &[IMAGE_EXTENSIONS, RAW_EXTENSIONS].concat(), granted)?;
        // The names follow the path the user sees, not where a link leads.
        Ok(file_access::read_sidecar(Path::new(&source_path)))
    }).await
}

#[tauri::command]
async fn write_sidecar(app: tauri::AppHandle, export_path: String, content: String) -> Result<(), String> {
    with_file_access(app, move |access, granted| {
        let path = access.writable_file(Path::new(&export_path), granted)?;
        if !path.is_file() || !file_access::has_extension(&path, IMAGE_EXTENSIONS) {
            return Err(format!("There is no export at {export_path}"));
        }
        file_access::write_sidecar(&path, &content)
    }).await
}

#[tauri::command]
async fn list_folder_images(app: tauri::AppHandle, path: String) -> Result<Vec<String>, String> {
    with_file_access(app, move |access, granted| {
        let folder = access.readable_folder(Path::new(&path), granted)?;
        Ok(file_access::list_images(&folder)?.into_iter()
            .filter_map(|path| path.into_os_string().into_string().ok()).collect())
    }).await
}

#[tauri::command]
async fn remember_export_folder(app: tauri::AppHandle, path: String) -> Result<(), String> {
    with_file_access(app, move |access, granted| access.remember_folder(Path::new(&path), granted)).await
}

#[tauri::command]
async fn forget_opened_files(app: tauri::AppHandle, keep: Vec<PathBuf>) -> Result<(), String> {
    with_file_access(app, move |access, _| { access.forget_files(&keep); Ok(()) }).await
}

#[tauri::command]
fn drain_opened_files(app: tauri::AppHandle, state: tauri::State<'_, PendingOpenedFiles>) -> Vec<String> {
    let mut pending = state.0.lock().expect("pending opened files mutex poisoned");
    pending.listener_ready = true;
    let paths: Vec<String> = pending.paths.drain(..).collect();
    // Files opened at launch can arrive before the file scope exists.
    if let Some(scope) = app.try_fs_scope() {
        for path in &paths { let _ = scope.allow_file(path); }
    }
    paths
}

#[derive(Deserialize)]
struct RecentMenuEntry {
    name: String,
    path: String,
}

struct RecentMenuState {
    submenu: std::sync::Mutex<tauri::menu::Submenu<tauri::Wry>>,
}

#[tauri::command]
fn update_recent_files_menu(
    app: tauri::AppHandle,
    state: tauri::State<'_, RecentMenuState>,
    entries: Vec<RecentMenuEntry>,
) -> Result<(), String> {
    let submenu = state.submenu.lock().map_err(|error| error.to_string())?;

    // Remove all existing items.
    for item in submenu.items().map_err(|error| error.to_string())? {
        let _ = submenu.remove(&item);
    }

    // Add new items.
    for entry in &entries {
        let label = &entry.name;
        let id = format!("recent::{}", entry.path);
        let item = MenuItemBuilder::with_id(id, label)
            .build(&app)
            .map_err(|error| error.to_string())?;
        submenu.append(&item).map_err(|error| error.to_string())?;
    }

    if !entries.is_empty() {
        let separator = PredefinedMenuItem::separator(&app)
            .map_err(|error| error.to_string())?;
        submenu.append(&separator).map_err(|error| error.to_string())?;
    }

    let clear_item = MenuItemBuilder::with_id("clear-recent-files", "Clear Recent")
        .enabled(!entries.is_empty())
        .build(&app)
        .map_err(|error| error.to_string())?;
    submenu.append(&clear_item).map_err(|error| error.to_string())?;

    Ok(())
}

#[cfg(target_os = "macos")]
fn file_paths_from_opened_urls(urls: Vec<tauri::Url>) -> Vec<String> {
    urls
        .into_iter()
        .filter_map(|url| url.to_file_path().ok())
        .filter_map(|path| path.into_os_string().into_string().ok())
        .collect()
}

#[cfg(target_os = "macos")]
fn emit_opened_file_paths(app: &tauri::AppHandle, state: &PendingOpenedFiles, paths: Vec<String>) {
    if paths.is_empty() {
        return;
    }

    {
        let mut pending = state.0.lock().expect("pending opened files mutex poisoned");
        if !pending.listener_ready {
            pending.paths.extend(paths.iter().cloned());
        }
    }

    if let Some(window) = app.get_webview_window("main") {
        let _ = window.emit("app-open-files", paths);
    }
}

#[tauri::command]
#[cfg(target_os = "macos")]
async fn open_saved_file_in_editor(app: tauri::AppHandle, path: String, editor_path: Option<String>) -> Result<(), String> {
    with_file_access(app, move |access, granted| {
        let resolved = access.writable_file(Path::new(&path), granted)?;
        if !file_access::has_extension(&resolved, IMAGE_EXTENSIONS) {
            return Err(format!("{path} is not an exported image."));
        }
        run_open_saved_file_command(build_open_saved_file_command(&resolved.to_string_lossy(), editor_path.as_deref()))
    }).await
}

#[tauri::command]
#[cfg(not(target_os = "macos"))]
fn open_saved_file_in_editor(_path: String, _editor_path: Option<String>) -> Result<(), String> {
    Err("Open in Editor is currently only supported on macOS.".to_string())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        // Register state on the builder so it is available before `setup` runs.
        // On macOS, AppKit can dispatch `application:openURLs:` (e.g. document
        // restoration on launch) before our setup closure executes; if the
        // RunEvent::Opened handler queries unmanaged state it panics across the
        // FFI boundary and aborts the process.
        .manage(PendingOpenedFiles::default())
        .manage(export::BandSource::default())
        .manage(export::OpenScans::default())
        .manage(export::ScanCache::default())
        .manage(export::FinishedExports::default())
        .invoke_handler(tauri::generate_handler![
            export_activity::set_export_activity,
            decode_raw_binary,
            warm_scan,
            save_blob_to_directory_binary,
            save_file_binary,
            render_export,
            measure_film_base,
            read_overview,
            read_region,
            convert_preview,
            prepare_bands,
            read_band,
            search_dust,
            save_finished_export,
            save_finished_export_as,
            discard_finished_export,
            open_saved_file_in_editor,
            read_file_by_path,
            read_text_file_by_path,
            file_size_by_path,
            file_identity_by_path,
            write_text_file_by_path,
            read_sidecars,
            write_sidecar,
            list_folder_images,
            remember_export_folder,
            forget_opened_files,
            drain_opened_files,
            update_recent_files_menu
        ])
        .on_page_load(|webview, payload| {
            // A reloaded webview cannot run the previous batch's finally block.
            if webview.label() == "main" && matches!(payload.event(), tauri::webview::PageLoadEvent::Started) {
                let _ = export_activity::set_export_activity(webview.app_handle().clone(), false);
            }
        })
        .setup(|app| {
            app.manage(FileAccess::load(
                app.path().app_config_dir()?.join("file-access.json"),
                app.path().download_dir().ok(),
            ));
            let import_item = MenuItemBuilder::with_id("open", "Import...")
                .accelerator("CmdOrCtrl+O")
                .build(app)?;
            let import_folder_item =
                MenuItemBuilder::with_id("open-folder", "Import Folder...").build(app)?;
            let export_item = MenuItemBuilder::with_id("export", "Export...")
                .accelerator("CmdOrCtrl+E")
                .build(app)?;
            let open_in_editor_item =
                MenuItemBuilder::with_id("open-in-editor", "Open in Editor…")
                    .accelerator("Shift+CmdOrCtrl+O")
                    .build(app)?;
            let batch_export_item =
                MenuItemBuilder::with_id("batch-export", "Export Frames…")
                    .accelerator("CmdOrCtrl+Shift+E")
                    .build(app)?;
            let convert_files_item =
                MenuItemBuilder::with_id("convert-files", "Convert Files…").build(app)?;
            let close_image_item = MenuItemBuilder::with_id("close-image", "Close Image")
                .accelerator("CmdOrCtrl+W")
                .build(app)?;
            let reset_adjustments_item =
                MenuItemBuilder::with_id("reset-adjustments", "Reset Adjustments")
                    .accelerator("CmdOrCtrl+Shift+R")
                    .build(app)?;
            let settings_item = MenuItemBuilder::with_id("show-settings", "Settings…")
                .accelerator("CmdOrCtrl+,")
                .build(app)?;
            let copy_debug_info_help_item =
                MenuItemBuilder::with_id("copy-debug-info", "Copy Debug Info").build(app)?;
            let check_for_updates_help_item =
                MenuItemBuilder::with_id("check-for-updates", "Check for Updates…").build(app)?;
            let github_repo_help_item =
                MenuItemBuilder::with_id("open-github-repo", "GitHub Repository").build(app)?;
            let toggle_compare_item = MenuItemBuilder::with_id("toggle-comparison", "Toggle Before/After")
                .accelerator("CmdOrCtrl+/")
                .build(app)?;
            let toggle_crop_item =
                MenuItemBuilder::with_id("toggle-crop-overlay", "Toggle Crop Overlay")
                    .accelerator("CmdOrCtrl+Alt+C")
                    .build(app)?;
            let toggle_adjustments_item =
                MenuItemBuilder::with_id("toggle-adjustments-pane", "Toggle Inspector")
                    .accelerator("CmdOrCtrl+\\")
                    .build(app)?;
            let toggle_profiles_item =
                MenuItemBuilder::with_id("toggle-profiles-pane", "Film Profiles")
                    .accelerator("CmdOrCtrl+Shift+\\")
                    .build(app)?;
let zoom_fit_item = MenuItemBuilder::with_id("zoom-fit", "Zoom to Fit")
                .accelerator("CmdOrCtrl+0")
                .build(app)?;
            let zoom_actual_item = MenuItemBuilder::with_id("zoom-100", "Actual Size")
                .accelerator("CmdOrCtrl+1")
                .build(app)?;
            let zoom_in_item = MenuItemBuilder::with_id("zoom-in", "Zoom In")
                .accelerator("CmdOrCtrl+=")
                .build(app)?;
            let zoom_out_item = MenuItemBuilder::with_id("zoom-out", "Zoom Out")
                .accelerator("CmdOrCtrl+-")
                .build(app)?;

            let recent_submenu = SubmenuBuilder::with_id(app, "open-recent", "Open Recent")
                .item(
                    &MenuItemBuilder::with_id("clear-recent-files", "Clear Recent")
                        .enabled(false)
                        .build(app)?,
                )
                .build()?;

            app.manage(RecentMenuState {
                submenu: std::sync::Mutex::new(recent_submenu.clone()),
            });

            let file_menu = SubmenuBuilder::new(app, "File")
                .item(&import_item)
                .item(&import_folder_item)
                .item(&recent_submenu)
                .separator()
                .item(&export_item)
                .item(&batch_export_item)
                .item(&convert_files_item)
                .item(&open_in_editor_item)
                .separator()
                .item(&close_image_item)
                .build()?;

            let edit_menu = SubmenuBuilder::new(app, "Edit")
                .undo()
                .redo()
                .separator()
                .item(&reset_adjustments_item)
                .copy()
                .build()?;

            let view_menu = SubmenuBuilder::new(app, "View")
                .item(&toggle_compare_item)
                .item(&toggle_crop_item)
                .separator()
                .item(&toggle_adjustments_item)
                .item(&toggle_profiles_item)
                .separator()
                .item(&zoom_fit_item)
                .item(&zoom_actual_item)
                .separator()
                .item(&zoom_in_item)
                .item(&zoom_out_item)
                .separator()
                .item(&PredefinedMenuItem::fullscreen(app, None)?)
                .build()?;

            let window_menu = SubmenuBuilder::new(app, "Window")
                .minimize()
                .maximize()
                .separator()
                .close_window()
                .build()?;

            let help_menu = SubmenuBuilder::new(app, "Help")
                .item(&check_for_updates_help_item)
                .separator()
                .item(&github_repo_help_item)
                .separator()
                .item(&copy_debug_info_help_item)
                .build()?;

            #[cfg(target_os = "macos")]
            let app_menu = SubmenuBuilder::new(app, "DarkSlide")
                .about(Some(
                    AboutMetadataBuilder::new()
                        .version(Some(env!("CARGO_PKG_VERSION")))
                        .short_version(Some(env!("CARGO_PKG_VERSION")))
                        .license(Some(env!("CARGO_PKG_LICENSE")))
                        .credits(Some("MIT Licence"))
                        .build(),
                ))
                .separator()
                .item(&settings_item)
                .separator()
                .services()
                .separator()
                .hide()
                .hide_others()
                .show_all()
                .separator()
                .quit()
                .build()?;

            #[cfg(target_os = "macos")]
            let menu = MenuBuilder::new(app)
                .items(&[&app_menu, &file_menu, &edit_menu, &view_menu, &window_menu, &help_menu])
                .build()?;

            #[cfg(not(target_os = "macos"))]
            let menu = MenuBuilder::new(app)
                .items(&[&file_menu, &edit_menu, &view_menu, &window_menu, &help_menu])
                .build()?;

            app.set_menu(menu)?;

            app.on_menu_event(move |app_handle, event| {
                let id = event.id().0.as_str();

                if id == "open-github-repo" {
                    if let Err(error) = open_url_in_browser(GITHUB_REPOSITORY_URL) {
                        eprintln!("failed to open GitHub repository URL: {error}");
                    }
                    return;
                }

                if let Some(path) = id.strip_prefix("recent::") {
                    if let Some(window) = app_handle.get_webview_window("main") {
                        let _ = window.emit("menu-open-recent", path);
                    }
                    return;
                }

                if let Some(window) = app_handle.get_webview_window("main") {
                    let _ = window.emit("menu-action", id);
                }
            });

            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| {
            #[cfg(target_os = "macos")]
            if let RunEvent::Opened { urls } = event {
                // This callback is invoked from an Objective-C selector
                // (`application:openURLs:`). A Rust panic here cannot unwind
                // across the FFI boundary and would abort the process, so we
                // catch any panic and drop the paths rather than crash.
                let app = app.clone();
                let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(move || {
                    let paths = file_paths_from_opened_urls(urls);
                    if let Some(scope) = app.try_fs_scope() {
                        for path in &paths { let _ = scope.allow_file(path); }
                    }
                    if let Some(state) = app.try_state::<PendingOpenedFiles>() {
                        emit_opened_file_paths(&app, &state, paths);
                    }
                }));
            }
        });
}

#[cfg(test)]
mod tests {
    #[test]
    fn a_replaced_file_has_another_identity() {
        let path = std::env::temp_dir().join(format!("darkslide-identity-{}", std::process::id()));
        std::fs::write(&path, b"first").unwrap();
        let first = super::file_identity(&path).unwrap();
        assert_eq!((first.size, first.modified_ms.is_some()), (5, true));
        assert_eq!(super::file_identity(&path).unwrap(), first);
        std::fs::write(&path, b"other").unwrap();
        let later = std::time::SystemTime::now() + std::time::Duration::from_secs(5);
        std::fs::File::options().write(true).open(&path).unwrap().set_modified(later).unwrap();
        assert_ne!(super::file_identity(&path).unwrap(), first);
        std::fs::remove_file(&path).unwrap();
        assert!(super::file_identity(&path).is_none());
    }

    #[test]
    fn only_nikon_he_errors_suggest_lossless_compression() {
        for mode in ["HighEfficency", "HighEfficencyStar", "HighEfficiency"] {
            let error = format!("NEF compression Some({mode}) is not supported");
            assert!(super::raw_decode_message(error).contains("Lossless compressed"));
        }
        assert_eq!(super::raw_decode_message("Truncated NEF".into()), "Truncated NEF");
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

    use super::{
        camera_native_to_srgb_u16, camera_to_srgb_from_xyz_to_camera, candidate_filename, encode_raw_ipc_payload,
        next_available_file_path, save_blob_to_directory_inner,
        srgb_encode, DecodeLimiter, DecodedRaw, RAW_IPC_HEADER_BYTES,
    };
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::thread;
    use std::time::Duration;

    #[test]
    fn encodes_raw_pixels_with_a_versioned_little_endian_header() {
        let decoded = DecodedRaw {
            width: 2,
            height: 1,
            data: vec![0, 1, 0xABCD, 65535, 256, 2],
            orientation: Some(6),
            camera_to_srgb: Some([1.5, -0.25, -0.25, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0]),
        };
        let bytes = encode_raw_ipc_payload(&decoded).expect("payload");

        assert_eq!(&bytes[0..8], b"DSRIPC01");
        assert_eq!(u16::from_le_bytes([bytes[8], bytes[9]]), 2);
        assert_eq!(u16::from_le_bytes([bytes[10], bytes[11]]), 16);
        assert_eq!(u32::from_le_bytes(bytes[12..16].try_into().unwrap()), 2);
        assert_eq!(u32::from_le_bytes(bytes[16..20].try_into().unwrap()), 1);
        assert_eq!(u16::from_le_bytes([bytes[20], bytes[21]]), 6);
        assert_eq!(bytes[23], 1);
        assert_eq!(u64::from_le_bytes(bytes[24..32].try_into().unwrap()), 6);
        assert_eq!(f32::from_le_bytes(bytes[32..36].try_into().unwrap()), 1.5);
        assert_eq!(f32::from_le_bytes(bytes[36..40].try_into().unwrap()), -0.25);
        assert_eq!(bytes.len(), RAW_IPC_HEADER_BYTES + 12);
        let samples: Vec<u16> = bytes[RAW_IPC_HEADER_BYTES..]
            .chunks_exact(2)
            .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
            .collect();
        assert_eq!(samples, decoded.data);
    }

    #[test]
    fn rejects_raw_payloads_whose_sample_count_does_not_match() {
        let decoded = DecodedRaw { width: 2, height: 2, data: vec![0; 5], orientation: None, camera_to_srgb: None };
        assert!(encode_raw_ipc_payload(&decoded).is_err());
    }

    #[test]
    fn prefetch_skips_a_busy_decoder() {
        let limiter = DecodeLimiter::new(1);
        let foreground = limiter.acquire().unwrap();
        assert!(limiter.try_acquire().is_none());
        drop(foreground);
        assert!(limiter.try_acquire().is_some());
    }

    #[test]
    fn bounds_concurrent_raw_decodes() {
        let limiter = Arc::new(DecodeLimiter::new(2));
        let active = Arc::new(AtomicUsize::new(0));
        let peak = Arc::new(AtomicUsize::new(0));
        let workers: Vec<_> = (0..6).map(|_| {
            let limiter = Arc::clone(&limiter);
            let active = Arc::clone(&active);
            let peak = Arc::clone(&peak);
            thread::spawn(move || {
                let _permit = limiter.acquire().expect("permit");
                let now = active.fetch_add(1, Ordering::SeqCst) + 1;
                peak.fetch_max(now, Ordering::SeqCst);
                thread::sleep(Duration::from_millis(20));
                active.fetch_sub(1, Ordering::SeqCst);
            })
        }).collect();
        for worker in workers {
            worker.join().expect("worker");
        }
        assert_eq!(peak.load(Ordering::SeqCst), 2);
    }
    use std::fs;
    use std::path::PathBuf;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn unique_test_directory(name: &str) -> PathBuf {
        let timestamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system time should be after unix epoch")
            .as_nanos();
        std::env::temp_dir().join(format!("darkslide-{name}-{timestamp}"))
    }

    #[test]
    fn candidate_filename_appends_suffix_before_extension() {
        assert_eq!(candidate_filename("scan.jpg", 0), "scan.jpg");
        assert_eq!(candidate_filename("scan.jpg", 1), "scan-2.jpg");
        assert_eq!(candidate_filename("scan", 2), "scan-3");
    }

    #[test]
    fn next_available_file_path_skips_existing_files() {
        let directory = unique_test_directory("dedupe");
        fs::create_dir_all(&directory).expect("temp directory should be created");
        fs::write(directory.join("scan.jpg"), [1_u8]).expect("seed file should be written");

        let candidate = next_available_file_path(&directory, "scan.jpg")
            .expect("next available path should be generated");

        assert_eq!(candidate, directory.join("scan-2.jpg"));

        fs::remove_dir_all(&directory).expect("temp directory should be removed");
    }

    #[test]
    fn save_blob_to_directory_writes_and_dedupes_files() {
        let directory = unique_test_directory("save");
        fs::create_dir_all(&directory).expect("temp directory should be created");
        let first_path = save_blob_to_directory_inner(&[1, 2, 3], "scan.jpg", &directory)
            .expect("first file should be saved");
        let second_path = save_blob_to_directory_inner(&[4, 5, 6], "scan.jpg", &directory)
            .expect("second file should be saved");

        assert_eq!(first_path, directory.join("scan.jpg").to_string_lossy());
        assert_eq!(second_path, directory.join("scan-2.jpg").to_string_lossy());
        assert_eq!(fs::read(&first_path).expect("first file should be readable"), vec![1, 2, 3]);
        assert_eq!(fs::read(&second_path).expect("second file should be readable"), vec![4, 5, 6]);

        fs::remove_dir_all(&directory).expect("temp directory should be removed");
    }
}

#[cfg(all(test, target_os = "macos"))]
mod macos_tests {
    use super::{build_open_saved_file_command, build_open_url_command, run_open_saved_file_command};
    use std::process::Command;

    #[test]
    fn builds_open_command_for_default_app() {
        let command = build_open_saved_file_command("/Users/tester/Downloads/scan.jpg", None);
        let args: Vec<String> = command
            .get_args()
            .map(|arg| arg.to_string_lossy().into_owned())
            .collect();

        assert_eq!(command.get_program().to_string_lossy(), "/usr/bin/open");
        assert_eq!(args, vec!["/Users/tester/Downloads/scan.jpg"]);
    }

    #[test]
    fn builds_open_command_for_specific_editor() {
        let command = build_open_saved_file_command(
            "/Users/tester/Downloads/scan.jpg",
            Some("/Applications/Pixelmator Pro.app"),
        );
        let args: Vec<String> = command
            .get_args()
            .map(|arg| arg.to_string_lossy().into_owned())
            .collect();

        assert_eq!(command.get_program().to_string_lossy(), "/usr/bin/open");
        assert_eq!(
            args,
            vec![
                "-a",
                "/Applications/Pixelmator Pro.app",
                "/Users/tester/Downloads/scan.jpg",
            ],
        );
    }

    #[test]
    fn builds_open_command_for_repository_url() {
        let command = build_open_url_command("https://github.com/kilianvivien/DarkSlide");
        let args: Vec<String> = command
            .get_args()
            .map(|arg| arg.to_string_lossy().into_owned())
            .collect();

        assert_eq!(command.get_program().to_string_lossy(), "/usr/bin/open");
        assert_eq!(args, vec!["https://github.com/kilianvivien/DarkSlide"]);
    }

    #[test]
    fn surfaces_non_zero_exit_status() {
        let command = Command::new("/usr/bin/false");
        let error = run_open_saved_file_command(command).unwrap_err();

        assert!(error.contains("open failed with status"));
    }
}
