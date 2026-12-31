//! Full-size 16-bit exports made without the web view: the scan never leaves
//! this process. The interface sends a job that says exactly what to do, with
//! the parameters it worked out itself, and saves the finished file by its id.
//! See `src/utils/nativeExport.ts` for the other end.

use std::borrow::Cow;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime};

use darkslide_image_kernels::repair::{Mark, Repair, Shape};
use darkslide_image_kernels::spatial::Spatial;
use darkslide_image_kernels::{flat_field as flat_field_rows, quarter_turn, transform, Conversion};
use flate2::{Compress, Compression, FlushCompress, Status};
use rayon::prelude::*;
use serde::Deserialize;

/// A decoded RAW, and the file it came from.
pub struct Scan { pub width: usize, pub height: usize, pub data: Vec<u16> }

impl Scan {
    pub fn expect_size(&self, width: usize, height: usize) -> Result<(), String> {
        if (self.width, self.height) == (width, height) && self.data.len() == width * height * 3 { return Ok(()); }
        Err("The scan on disk is not the one that was opened.".to_string())
    }

    /// The samples as the worker has them: flat field, then mirror.
    pub fn corrected(&self, flat_field: Option<&FlatField>, mirror: bool) -> Result<Cow<'_, [u16]>, String> {
        self.corrected_rows(flat_field, mirror, 0, self.height)
    }

    /// Keep a picker or tile from copying the entire scan for flat-field correction.
    pub fn corrected_rows(&self, flat_field: Option<&FlatField>, mirror: bool, first: usize, count: usize) -> Result<Cow<'_, [u16]>, String> {
        let stride = self.width * 3;
        let mut data = Cow::Borrowed(&self.data[first * stride..(first + count) * stride]);
        if let Some(FlatField { grid, gains, decode, encode }) = flat_field {
            let done = data.to_mut().par_chunks_mut(stride * 64).enumerate().all(|(index, rows)| {
                let p = [self.width, self.height, grid.grid_width, grid.grid_height, first + index * 64].map(|v| v as f64);
                flat_field_rows(rows, &p, gains, decode, encode)
            });
            if !done { return Err("The flat field does not fit this scan.".to_string()); }
        }
        if mirror {
            data.to_mut().par_chunks_mut(stride).for_each(|row| {
                for x in 0..self.width / 2 { for c in 0..3 { row.swap(x * 3 + c, (self.width - 1 - x) * 3 + c); } }
            });
        }
        Ok(data)
    }
}

pub type Stamp = (PathBuf, Option<SystemTime>, u64);

/// Least recently used first. Allow two typical 24 MP frames, or one
/// larger scan. Readers hold an Arc only for the lifetime of their job.
const CACHE_BYTES: usize = 300 * 1024 * 1024;
#[derive(Default)]
pub struct ScanCache(Mutex<Vec<(Stamp, Arc<Scan>, Vec<u8>)>>);

/// Tells one version of a file from another without reading it.
pub fn stamp(path: &Path) -> Option<Stamp> {
    let metadata = path.metadata().ok()?;
    Some((path.to_path_buf(), metadata.modified().ok(), metadata.len()))
}

/// Keep file identity even when a sleeping frame's samples were evicted.
/// A new explicit open accepts a replacement. Recovery and exports must not.
#[derive(Default)]
pub struct OpenScans(Mutex<HashMap<PathBuf, (Option<SystemTime>, u64)>>);

impl OpenScans {
    pub fn check(&self, path: &Path, opening: bool) -> Result<(), String> {
        let (_, modified, size) = stamp(path).ok_or("The original scan is missing.")?;
        let mut files = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if opening {
            files.insert(path.to_path_buf(), (modified, size));
        } else if files.get(path).is_some_and(|known| *known != (modified, size)) {
            return Err("The scan has changed since it was opened. Close it and open the file again.".into());
        }
        Ok(())
    }
}

impl ScanCache {
    fn trim(entries: &mut Vec<(Stamp, Arc<Scan>, Vec<u8>)>, budget: usize) {
        let mut used = 0;
        for i in (0..entries.len()).rev() {
            used += entries[i].1.data.capacity() * 2;
            if used > budget {
                entries.drain(..=i);
                break;
            }
        }
    }

    pub fn has_room_for_neighbour(&self) -> bool {
        let mut entries = self.0.lock().unwrap_or_else(|error| error.into_inner());
        if entries.last().is_none_or(|(_, scan, _)| scan.data.capacity() * 2 > CACHE_BYTES / 2) { return false; }
        Self::trim(&mut entries, CACHE_BYTES / 2);
        true
    }

    pub fn reserve_decode(&self) { Self::trim(&mut self.0.lock().unwrap_or_else(|error| error.into_inner()), CACHE_BYTES / 2); }

    pub fn keep(&self, path: &Path, scan: Arc<Scan>, header: Vec<u8>) {
        let Some(key) = stamp(path) else { return };
        let mut entries = self.0.lock().unwrap_or_else(|error| error.into_inner());
        entries.retain(|(old, _, _)| old.0 != path);
        Self::trim(&mut entries, CACHE_BYTES.saturating_sub(scan.data.capacity() * 2));
        entries.push((key, scan, header));
    }

    pub fn lookup(&self, path: &Path) -> Option<(Arc<Scan>, Vec<u8>)> {
        let wanted = stamp(path)?;
        let mut entries = self.0.lock().unwrap_or_else(|error| error.into_inner());
        let index = entries.iter().position(|(key, _, _)| *key == wanted)?;
        let entry = entries.remove(index);
        let result = (Arc::clone(&entry.1), entry.2.clone());
        entries.push(entry);
        Some(result)
    }

    pub fn get(&self, path: &Path) -> Option<Arc<Scan>> {
        self.lookup(path).map(|(scan, _)| scan)
    }
}

/// Finished files waiting for the interface to say where they go.
#[derive(Default)]
pub struct FinishedExports(Mutex<HashMap<String, (Instant, Arc<Vec<u8>>)>>);

// The interface saves or discards each file. This only catches one it lost.
const FORGOTTEN: Duration = Duration::from_secs(60 * 60);

impl FinishedExports {
    pub fn add(&self, id: String, file: Vec<u8>) {
        let mut files = self.0.lock().unwrap_or_else(|error| error.into_inner());
        files.retain(|_, (since, _)| since.elapsed() < FORGOTTEN);
        files.insert(id, (Instant::now(), Arc::new(file)));
    }
    pub fn get(&self, id: &str) -> Result<Arc<Vec<u8>>, String> {
        self.0.lock().unwrap_or_else(|error| error.into_inner()).get(id)
            .map(|(_, file)| Arc::clone(file)).ok_or_else(|| "This export is no longer available. Export it again.".to_string())
    }
    pub fn discard(&self, id: &str) { self.0.lock().unwrap_or_else(|error| error.into_inner()).remove(id); }
}

#[derive(Deserialize, Clone, Copy, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum Format { Tiff, Png }

#[derive(Deserialize)]
struct JobPoint { x: f64, y: f64 }

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", tag = "kind")]
enum JobMark {
    #[serde(rename_all = "camelCase")]
    Spot { cx: f64, cy: f64, radius: f64, source: String, #[serde(default)] suggested: bool },
    #[serde(rename_all = "camelCase")]
    Path { points: Vec<JobPoint>, radius: f64, source: String, #[serde(default)] suggested: bool, #[serde(default)] width_along_path: Vec<f64> },
}

impl From<JobMark> for Mark {
    fn from(mark: JobMark) -> Self {
        let (shape, radius, source, suggested) = match mark {
            JobMark::Spot { cx, cy, radius, source, suggested } => (Shape::Spot { center: (cx, cy) }, radius, source, suggested),
            JobMark::Path { points, radius, source, suggested, width_along_path } => (
                Shape::Path { points: points.iter().map(|p| (p.x, p.y)).collect(), widths: width_along_path }, radius, source, suggested),
        };
        Mark { shape, radius, manual: source == "manual", detected: source == "auto" || suggested }
    }
}

#[derive(Deserialize)]
struct Crop { x: usize, y: usize, width: usize, height: usize }

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Geometry {
    crop: Crop,
    /// Quarter turns copy samples. Any other angle has `turns` empty.
    turns: Option<u8>,
    rotated_width: f64,
    rotated_height: f64,
    cosine: f64,
    sine: f64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct JobSpatial { noise_reduction: f64, sharpen_radius: f64, sharpen_amount: f64 }

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FlatFieldGrid { grid_width: usize, grid_height: usize }

/// The flat-field map and its tables, as made by `getFlatFieldTables`.
pub struct FlatField { grid: FlatFieldGrid, gains: Vec<f32>, decode: Vec<f32>, encode: Vec<u16> }

impl FlatField {
    /// Reads the three tables when there is a map.
    pub fn take(bytes: &mut &[u8], grid: Option<FlatFieldGrid>, lengths: [usize; 3]) -> Result<Option<Self>, String> {
        let (gains, decode) = (floats(take(bytes, lengths[0], 4)?), floats(take(bytes, lengths[1], 4)?));
        let encode = take(bytes, lengths[2], 2)?.chunks_exact(2).map(|b| u16::from_le_bytes([b[0], b[1]])).collect();
        Ok(grid.map(|grid| FlatField { grid, gains, decode, encode }))
    }
}

/// How many values of each table follow the description, in this order.
#[derive(Deserialize)]
struct Lengths { parameters: usize, curves: usize, head: usize, gains: usize, decode: usize, encode: usize }

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Description {
    id: String,
    path: String,
    format: Format,
    /// Size of the scan the settings were made on.
    width: usize,
    height: usize,
    mirror: bool,
    flat_field: Option<FlatFieldGrid>,
    marks: Vec<JobMark>,
    geometry: Geometry,
    spatial: JobSpatial,
    lengths: Lengths,
}

pub struct Job {
    pub id: String,
    pub path: String,
    pub format: Format,
    width: usize,
    height: usize,
    mirror: bool,
    flat_field: Option<FlatField>,
    marks: Vec<Mark>,
    geometry: Geometry,
    spatial: Spatial,
    parameters: Vec<f64>,
    curves: Vec<f32>,
    /// The file up to its first pixel, written by the interface.
    head: Vec<u8>,
}

pub fn floats(bytes: &[u8]) -> Vec<f32> { bytes.chunks_exact(4).map(|b| f32::from_le_bytes(b.try_into().expect("four bytes"))).collect() }

/// The JSON description at the start of a request: its length, then the text.
pub fn describe<T: serde::de::DeserializeOwned>(bytes: &mut &[u8]) -> Result<T, String> {
    let length = u32::from_le_bytes(take(bytes, 1, 4)?.try_into().expect("four bytes"));
    serde_json::from_slice(take(bytes, length as usize, 1)?).map_err(|error| error.to_string())
}

pub fn take<'a>(bytes: &mut &'a [u8], count: usize, size: usize) -> Result<&'a [u8], String> {
    let length = count.checked_mul(size).filter(|length| *length <= bytes.len()).ok_or("The export request is incomplete.")?;
    let (taken, rest) = bytes.split_at(length);
    *bytes = rest;
    Ok(taken)
}

impl Job {
    /// Length of the JSON description (u32), the description, then the tables.
    /// All numbers are little-endian.
    pub fn parse(mut bytes: &[u8]) -> Result<Self, String> {
        let bytes = &mut bytes;
        let d: Description = describe(bytes)?;
        let doubles = |bytes: &[u8]| bytes.chunks_exact(8).map(|b| f64::from_le_bytes(b.try_into().expect("eight bytes"))).collect();
        Ok(Job {
            parameters: doubles(take(bytes, d.lengths.parameters, 8)?),
            curves: floats(take(bytes, d.lengths.curves, 4)?),
            head: take(bytes, d.lengths.head, 1)?.to_vec(),
            flat_field: FlatField::take(bytes, d.flat_field, [d.lengths.gains, d.lengths.decode, d.lengths.encode])?,
            id: d.id, path: d.path, format: d.format, width: d.width, height: d.height, mirror: d.mirror,
            marks: d.marks.into_iter().map(Mark::from).collect(),
            geometry: d.geometry,
            spatial: Spatial { noise_reduction: d.spatial.noise_reduction, sharpen_radius: d.spatial.sharpen_radius, sharpen_amount: d.spatial.sharpen_amount },
        })
    }

    pub fn size(&self) -> (usize, usize) { (self.width, self.height) }

    fn check(&self, scan: &Scan) -> Result<(), String> {
        let Geometry { crop, turns, .. } = &self.geometry;
        scan.expect_size(self.width, self.height)?;
        let turned = match turns { Some(turns) if turns % 2 == 1 => (scan.height, scan.width), _ => (scan.width, scan.height) };
        let fits = |start: usize, size: usize, limit: usize| start.checked_add(size).is_some_and(|end| end <= limit);
        let inside = turns.is_none() || (fits(crop.x, crop.width, turned.0) && fits(crop.y, crop.height, turned.1));
        // A turned picture is never larger than its diagonal.
        let limit = 2 * (scan.width + scan.height);
        if crop.width == 0 || crop.height == 0 || crop.width > limit || crop.height > limit || !inside {
            return Err("The export request has an impossible crop.".to_string());
        }
        // Reach decides how large the bands are, so it must stay small.
        if self.spatial.reach() > 1000 { return Err("The export request has an impossible radius.".to_string()); }
        Ok(())
    }
}

/// The scan as the settings expect it: flat field, mirror, then repairs.
fn prepare<'a>(job: &Job, scan: &'a Scan, report: &(dyn Fn(&str, f64) + Sync)) -> Result<Cow<'a, [u16]>, String> {
    let stride = scan.width * 3;
    let mut data = scan.corrected(job.flat_field.as_ref(), job.mirror)?;
    if !job.marks.is_empty() {
        let mut marks: Vec<&Mark> = job.marks.iter().collect();
        marks.sort_by(|a, b| b.radius.total_cmp(&a.radius));
        let original = data;
        let mut repaired = original.to_vec();
        for (index, mark) in marks.iter().enumerate() {
            report(&format!("Repairing dust and hairs, {} of {}", index + 1, marks.len()), 0.3 * index as f64 / marks.len() as f64);
            let Some(repair) = Repair::new(&original, scan.width, scan.height, mark) else { continue };
            repaired[repair.top * stride..(repair.bottom + 1) * stride].par_chunks_mut(stride).enumerate()
                .for_each(|(row, pixels)| repair.row(repair.top + row, pixels));
        }
        data = Cow::Owned(repaired);
    }
    Ok(data)
}

struct Renderer<'a> { job: &'a Job, data: &'a [u16], scan: &'a Scan }

impl Renderer<'_> {
    fn read_rows(&self, first: usize, band: &mut [f32]) {
        let Geometry { crop, turns, rotated_width, rotated_height, cosine, sine } = &self.job.geometry;
        match turns {
            Some(turns) => quarter_turn(self.data, self.scan.width, self.scan.height, *turns, [crop.x, crop.y, crop.width], first, band),
            None => {
                let p = [crop.width as f64, crop.x as f64, crop.y as f64, *rotated_width, *rotated_height, *cosine, *sine, 0.0, (first) as f64];
                transform(self.data, self.scan.width, self.scan.height, band, &p);
            }
        }
    }

    /// Converted RGB for some rows. Like `planBands` in `conversionBands.ts`,
    /// it reads as many extra rows as sharpening and noise reduction need, so
    /// the result does not depend on where the bands are cut.
    fn rows(&self, conversion: &mut Conversion, first: usize, count: usize) -> Vec<f32> {
        let crop = &self.job.geometry.crop;
        let stride = crop.width * 3;
        let reach = self.job.spatial.reach();
        let above = reach.min(first);
        let below = reach.min(crop.height - first - count);
        let mut band = vec![0f32; (above + count + below) * stride];
        self.read_rows(first - above, &mut band);
        conversion.run(&mut band, 3);
        self.job.spatial.apply(&mut band, crop.width);
        band.truncate((above + count) * stride);
        band.drain(..above * stride);
        band
    }
}

/// A worker-only recipe (e.g. LUT) still needs the exact floating-point
/// geometry of a native export. Keep one prepared negative between bands.
#[derive(Default)]
pub struct BandSource(Mutex<Option<(Job, Arc<Scan>)>>);

impl BandSource {
    pub fn start(&self, job: Job, scan: Arc<Scan>, report: &(dyn Fn(&str, f64) + Sync)) -> Result<(), String> {
        job.check(&scan)?;
        let prepared = match prepare(&job, &scan, report)? {
            Cow::Borrowed(_) => Arc::clone(&scan),
            Cow::Owned(data) => Arc::new(Scan { width: scan.width, height: scan.height, data }),
        };
        *self.0.lock().unwrap_or_else(|e| e.into_inner()) = Some((job, prepared));
        Ok(())
    }

    pub fn read(&self, id: &str, first: usize, count: usize) -> Result<Vec<u8>, String> {
        let mut current = self.0.lock().unwrap_or_else(|e| e.into_inner());
        let (job, scan) = current.as_ref().filter(|(job, _)| job.id == id).ok_or("The export was replaced.")?;
        let crop = &job.geometry.crop;
        if count == 0 { *current = None; return Ok(vec![]); }
        if count > 256 || count > crop.height.saturating_sub(first) { return Err("Invalid band.".into()); }
        let mut band = vec![0f32; count * crop.width * 3];
        let renderer = Renderer { job, scan, data: &scan.data };
        band.par_chunks_mut(crop.width * 3 * 16).enumerate().for_each(|(i, rows)| renderer.read_rows(first + i * 16, rows));
        if first + count == crop.height { *current = None; }
        Ok(bytemuck::cast_slice(&band).to_vec())
    }
}

fn code(value: f32) -> u16 {
    let value = value as f64 * 65535.0;
    if value > 0.0 { (value + 0.5).floor().min(65535.0) as u16 } else { 0 }
}

const ADLER: u32 = 65521;

fn adler32(bytes: &[u8]) -> u32 {
    let (mut a, mut b) = (1u32, 0u32);
    // The most bytes that cannot overflow before the remainder is taken.
    for part in bytes.chunks(5552) {
        for byte in part { a += *byte as u32; b += a; }
        a %= ADLER;
        b %= ADLER;
    }
    b << 16 | a
}

/// The checksum of two pieces put together, from the checksum of each.
fn join_adler32(first: u32, second: u32, second_length: usize) -> u32 {
    let length = (second_length % ADLER as usize) as u64;
    let modulus = ADLER as u64;
    let (a1, b1, a2, b2) = ((first & 0xffff) as u64, (first >> 16) as u64, (second & 0xffff) as u64, (second >> 16) as u64);
    let a = (a1 + a2 + modulus - 1) % modulus;
    let b = (b1 + b2 + length * (a1 + modulus - 1)) % modulus;
    (b as u32) << 16 | a as u32
}

/// One piece of a deflate stream. Pieces end on a byte, so they can be
/// compressed at the same time and simply follow one another.
fn deflate(bytes: &[u8], last: bool) -> Result<Vec<u8>, String> {
    let mut stream = Compress::new(Compression::default(), false);
    let mut output = Vec::with_capacity(bytes.len() + bytes.len() / 100 + 1024);
    let flush = if last { FlushCompress::Finish } else { FlushCompress::Sync };
    loop {
        let read = stream.total_in() as usize;
        let status = stream.compress_vec(&bytes[read..], &mut output, flush).map_err(|error| error.to_string())?;
        let finished = if last { status == Status::StreamEnd } else { stream.total_in() as usize == bytes.len() && output.len() < output.capacity() };
        if finished { return Ok(output); }
        output.reserve(64 * 1024);
    }
}

fn png_chunk(file: &mut Vec<u8>, kind: &[u8; 4], parts: &[&[u8]]) {
    file.extend((parts.iter().map(|part| part.len()).sum::<usize>() as u32).to_be_bytes());
    let mut crc = flate2::Crc::new();
    for part in [kind.as_slice()].iter().chain(parts) { crc.update(part); file.extend_from_slice(part); }
    file.extend(crc.sum().to_be_bytes());
}

/// Makes the whole file. `report` gets the current step and how far it all is.
pub fn render(job: &Job, scan: &Scan, report: &(dyn Fn(&str, f64) + Sync)) -> Result<Vec<u8>, String> {
    job.check(scan)?;
    let data = prepare(job, scan, report)?;
    let renderer = Renderer { job, data: &data, scan };
    let (stride, height) = (job.geometry.crop.width * 3, job.geometry.crop.height);
    let rows = height.div_ceil(rayon::current_num_threads() * 4).max(job.spatial.reach()).max(1);
    let bands = height.div_ceil(rows);
    let done = AtomicUsize::new(0);
    let step = match job.format { Format::Tiff => "Converting the image", Format::Png => "Converting and compressing the image" };
    let start = if job.marks.is_empty() { 0.0 } else { 0.3 };
    report(step, start);
    let finished = || report(step, start + (1.0 - start) * (done.fetch_add(1, Ordering::Relaxed) + 1) as f64 / bands as f64);
    let new_conversion = || Conversion::new(&job.parameters, &job.curves);
    if new_conversion().is_none() { return Err("The export request has invalid parameters.".to_string()); }
    let new_conversion = || new_conversion().expect("checked above");

    match job.format {
        Format::Tiff => {
            let mut file = vec![0u8; job.head.len() + stride * height * 2];
            let (head, pixels) = file.split_at_mut(job.head.len());
            head.copy_from_slice(&job.head);
            pixels.par_chunks_mut(rows * stride * 2).enumerate().for_each_init(new_conversion, |conversion, (band, output)| {
                let values = renderer.rows(conversion, band * rows, output.len() / (stride * 2));
                for (bytes, value) in output.chunks_exact_mut(2).zip(&values) { bytes.copy_from_slice(&code(*value).to_le_bytes()); }
                finished();
            });
            Ok(file)
        }
        Format::Png => {
            let parts: Vec<(Vec<u8>, u32, usize)> = (0..bands).into_par_iter().map_init(new_conversion, |conversion, band| {
                let values = renderer.rows(conversion, band * rows, rows.min(height - band * rows));
                let mut lines = Vec::with_capacity(values.len() * 2 + rows);
                for row in values.chunks_exact(stride) {
                    // Each scanline starts with its filter type, 0 for none.
                    lines.push(0);
                    for value in row { lines.extend(code(*value).to_be_bytes()); }
                }
                let compressed = deflate(&lines, band + 1 == bands)?;
                finished();
                Ok((compressed, adler32(&lines), lines.len()))
            }).collect::<Result<_, String>>()?;
            let mut file = Vec::with_capacity(job.head.len() + parts.iter().map(|part| part.0.len() + 12).sum::<usize>() + 64);
            file.extend_from_slice(&job.head);
            let mut checksum = 1;
            for (index, (bytes, adler, length)) in parts.iter().enumerate() {
                checksum = join_adler32(checksum, *adler, *length);
                let opening: &[u8] = if index == 0 { &[0x78, 0x9c] } else { &[] };
                let ending = checksum.to_be_bytes();
                png_chunk(&mut file, b"IDAT", &[opening, bytes, if index + 1 == bands { &ending } else { &[] }]);
            }
            png_chunk(&mut file, b"IEND", &[]);
            Ok(file)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Read;

    fn job(format: Format, turns: Option<u8>, crop: Crop) -> Job {
        // Mode "original": samples pass through, only the files are tested here.
        let mut parameters = vec![0.0; 93];
        parameters[49] = 0.0;
        Job {
            id: "a".into(), path: String::new(), format, width: 40, height: 30, mirror: false, flat_field: None, marks: vec![],
            geometry: Geometry { crop, turns, rotated_width: 40.0, rotated_height: 30.0, cosine: 1.0, sine: 0.0 },
            spatial: Spatial::default(), parameters, curves: vec![0.0, 1.0, 0.0, 1.0, 0.0, 1.0], head: b"head".to_vec(),
        }
    }
    fn scan() -> Scan { Scan { width: 40, height: 30, data: (0..40 * 30 * 3).map(|v| (v * 18) as u16).collect() } }
    fn samples(file: &[u8]) -> Vec<u16> { file[4..].chunks_exact(2).map(|b| u16::from_le_bytes([b[0], b[1]])).collect() }

    #[test]
    fn bands_keep_float_precision_and_release_on_last_read() {
        let source = BandSource::default();
        let job = job(Format::Tiff, Some(0), Crop { x: 1, y: 1, width: 4, height: 2 });
        let id = job.id.clone();
        let scan = Arc::new(scan());
        source.start(job, scan.clone(), &|_, _| {}).unwrap();
        assert!(source.read("wrong", 0, 1).is_err());
        assert!(source.read(&id, 1, 2).is_err());
        let bytes = source.read(&id, 0, 1).unwrap();
        assert_eq!(floats(&bytes)[0], scan.data[41 * 3] as f32 / 65535.0);
        assert!(source.read(&id, 1, 1).is_ok());
        assert!(source.read(&id, 0, 1).is_err());
    }

    #[test]
    fn tiff_keeps_every_sample() {
        let file = render(&job(Format::Tiff, Some(0), Crop { x: 0, y: 0, width: 40, height: 30 }), &scan(), &|_, _| {}).unwrap();
        assert_eq!(&file[..4], b"head");
        assert_eq!(samples(&file), scan().data);
    }

    #[test]
    fn quarter_turns_and_crops_pick_the_right_pixels() {
        let scan = scan();
        let at = |x: usize, y: usize| scan.data[(y * 40 + x) * 3];
        let first = |turns| samples(&render(&job(Format::Tiff, Some(turns), Crop { x: 2, y: 1, width: 5, height: 4 }), &scan, &|_, _| {}).unwrap())[0];
        assert_eq!([first(0), first(1), first(2), first(3)], [at(2, 1), at(1, 27), at(37, 28), at(38, 2)]);
    }

    #[test]
    fn png_pieces_form_one_valid_stream() {
        let file = render(&job(Format::Png, Some(0), Crop { x: 0, y: 0, width: 40, height: 30 }), &scan(), &|_, _| {}).unwrap();
        let (mut at, mut stream, mut kinds) = (4, Vec::new(), Vec::new());
        while at < file.len() {
            let length = u32::from_be_bytes(file[at..at + 4].try_into().unwrap()) as usize;
            let mut crc = flate2::Crc::new();
            crc.update(&file[at + 4..at + 8 + length]);
            assert_eq!(crc.sum().to_be_bytes(), file[at + 8 + length..at + 12 + length]);
            if &file[at + 4..at + 8] == b"IDAT" { stream.extend_from_slice(&file[at + 8..at + 8 + length]); }
            kinds.push(file[at + 4..at + 8].to_vec());
            at += length + 12;
        }
        assert_eq!(kinds.last().unwrap(), b"IEND");
        let mut lines = Vec::new();
        // Also checks the joined checksum.
        flate2::read::ZlibDecoder::new(stream.as_slice()).read_to_end(&mut lines).unwrap();
        let read: Vec<u16> = lines.chunks_exact(40 * 6 + 1).flat_map(|row| row[1..].chunks_exact(2).map(|b| u16::from_be_bytes([b[0], b[1]]))).collect();
        assert_eq!(read, scan().data);
    }

    #[test]
    fn mirror_flips_rows_without_touching_the_kept_scan() {
        let scan = scan();
        let mut job = job(Format::Tiff, Some(0), Crop { x: 0, y: 0, width: 40, height: 30 });
        job.mirror = true;
        assert_eq!(samples(&render(&job, &scan, &|_, _| {}).unwrap())[..3], scan.data[39 * 3..40 * 3]);
    }

    #[test]
    fn impossible_requests_are_refused() {
        let run = |job: Job| render(&job, &scan(), &|_, _| {}).is_err();
        assert!(run(job(Format::Tiff, Some(1), Crop { x: 0, y: 0, width: 40, height: 30 })));
        assert!(run(job(Format::Tiff, Some(0), Crop { x: usize::MAX, y: 0, width: 5, height: 5 })));
        assert!(run(job(Format::Tiff, None, Crop { x: 0, y: 0, width: 0, height: 5 })));
        assert!(run(Job { width: 41, ..job(Format::Tiff, Some(0), Crop { x: 0, y: 0, width: 4, height: 3 }) }));
        assert!(run(Job { parameters: vec![], ..job(Format::Tiff, Some(0), Crop { x: 0, y: 0, width: 4, height: 3 }) }));
        assert!(Job::parse(&[]).is_err() && Job::parse(&[255, 255, 255, 255, 1]).is_err());
    }

    #[test]
    fn the_last_scan_is_dropped_when_its_file_changes() {
        let path = std::env::temp_dir().join(format!("darkslide-last-scan-{}", std::process::id()));
        std::fs::write(&path, b"one").unwrap();
        let opened = OpenScans::default();
        opened.check(&path, true).unwrap();
        let last = ScanCache::default();
        last.keep(&path, Arc::new(scan()), vec![]);
        assert!(last.get(&path).is_some());
        std::fs::write(&path, b"another").unwrap();
        assert!(last.get(&path).is_none());
        assert!(opened.check(&path, false).is_err());
        opened.check(&path, true).unwrap();
        opened.check(&path, false).unwrap();
        std::fs::remove_file(&path).unwrap();
        assert!(opened.check(&path, false).is_err());
    }

    #[test]
    fn cache_promotes_reads_before_evicting() {
        let cache = ScanCache::default();
        let paths = [file!(), "Cargo.toml"].map(Path::new);
        let bytes = scan().data.capacity() * 2;
        for path in paths { cache.keep(path, Arc::new(scan()), vec![1]); }
        assert!(cache.get(paths[0]).is_some());
        ScanCache::trim(&mut cache.0.lock().unwrap(), bytes);
        assert!(cache.get(paths[0]).is_some());
        assert!(cache.get(paths[1]).is_none());
    }

    #[test]
    fn checksums_join() {
        let bytes: Vec<u8> = (0..200_000u32).map(|v| (v * 7 % 251) as u8).collect();
        let (a, b) = bytes.split_at(70_001);
        assert_eq!(join_adler32(adler32(a), adler32(b), b.len()), adler32(&bytes));
        assert_eq!(adler32(b"Wikipedia"), 0x11E60398);
    }
}
