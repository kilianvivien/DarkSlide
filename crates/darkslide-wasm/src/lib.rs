//! The browser's way into `darkslide-core`: buffers by number, and one function
//! per kernel. Called from `src/utils/imageKernels.ts`.
#![cfg(target_arch = "wasm32")]

use std::cell::RefCell;

use darkslide_core::film_base::{PictureBox, Search};
use darkslide_core::repair::{Area, Mark, Repair};
use darkslide_core::scanner_dust::{self, Trace, Tracer};
use darkslide_core::measure::{self, Calibration, Samples, ToneRange};
use darkslide_core::recipe::{DensityInversion, FilmBase, Recipe, Resolved, Rgb};
use darkslide_core::spatial::Spatial;
use darkslide_core::{dust_judge, dust_search, frame, horizon, Channels, ColorSpace, Conversion, InputProfile, Pixels, Sample};

enum Buffer { Float(Vec<f32>), Double(Vec<f64>), Short(Vec<u16>), Byte(Vec<u8>) }
thread_local! { static BUFFERS: RefCell<Vec<Option<Buffer>>> = const { RefCell::new(Vec::new()) }; }
thread_local! { static CONVERSION: RefCell<Option<Conversion>> = const { RefCell::new(None) }; }
/// A whole scan of 120 megapixels in 8 bits, or of 80 in 16.
const MAX_BYTES: usize = 512 * 1024 * 1024;

fn keep(value: Buffer) -> usize {
    BUFFERS.with(|buffers| {
        let mut b = buffers.borrow_mut();
        if let Some(i) = b.iter().position(Option::is_none) { b[i] = Some(value); i + 1 }
        else { b.push(Some(value)); b.len() }
    })
}
#[no_mangle]
pub extern "C" fn allocate(kind: u32, len: usize) -> usize {
    let bytes = match kind { 0 => 4, 1 => 8, 2 => 2, 3 => 1, _ => return 0 };
    if len > MAX_BYTES / bytes { return 0; }
    keep(match kind { 0 => Buffer::Float(vec![0.0; len]), 1 => Buffer::Double(vec![0.0; len]), 2 => Buffer::Short(vec![0; len]), _ => Buffer::Byte(vec![0; len]) })
}
/// How long an answer is.
#[no_mangle]
pub extern "C" fn length(handle: usize) -> usize {
    BUFFERS.with(|b| match b.borrow().get(handle.wrapping_sub(1)).and_then(Option::as_ref) {
        Some(Buffer::Float(v)) => v.len(),
        Some(Buffer::Double(v)) => v.len(),
        Some(Buffer::Short(v)) => v.len(),
        Some(Buffer::Byte(v)) => v.len(),
        None => 0,
    })
}
#[no_mangle]
pub extern "C" fn pointer(handle: usize) -> usize {
    BUFFERS.with(|b| match b.borrow().get(handle.wrapping_sub(1)).and_then(Option::as_ref) {
        Some(Buffer::Float(v)) => v.as_ptr() as usize,
        Some(Buffer::Double(v)) => v.as_ptr() as usize,
        Some(Buffer::Short(v)) => v.as_ptr() as usize,
        Some(Buffer::Byte(v)) => v.as_ptr() as usize,
        None => 0,
    })
}
#[no_mangle]
pub extern "C" fn release(handle: usize) { BUFFERS.with(|b| { if let Some(v) = b.borrow_mut().get_mut(handle.wrapping_sub(1)) { *v = None; } }); }
/// Changes with every change to what these functions take or give. The page
/// refuses a module of another version: a browser can hold on to an old one.
#[no_mangle]
pub extern "C" fn version() -> u32 { 2 }

/// Works out what a `Recipe` converts with. Fills `parameters` and `curves`, and
/// answers with the rest.
#[no_mangle]
pub extern "C" fn resolve(recipe: usize, parameters: usize, curves: usize) -> usize {
    #[derive(serde::Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Rest { spatial: Spatial, reach: usize, density: DensityInversion, inversion_space: ColorSpace }
    let rest = BUFFERS.with(|buffers| {
        let mut b = buffers.borrow_mut();
        let Some(Buffer::Byte(text)) = b.get(recipe.wrapping_sub(1)).and_then(Option::as_ref) else { return None };
        let recipe: Recipe = serde_json::from_slice(text).ok()?;
        let resolved = recipe.resolve();
        match b.get_mut(parameters.wrapping_sub(1)).and_then(Option::as_mut) {
            Some(Buffer::Double(out)) if out.len() == resolved.parameters.len() => out.copy_from_slice(&resolved.parameters),
            _ => return None,
        }
        match b.get_mut(curves.wrapping_sub(1)).and_then(Option::as_mut) {
            Some(Buffer::Float(out)) if out.len() == resolved.curves.len() => out.copy_from_slice(&resolved.curves),
            _ => return None,
        }
        let Resolved { spatial, density, .. } = resolved;
        Some(Rest { reach: spatial.reach(), spatial, density, inversion_space: recipe.inversion_space() })
    });
    rest.map_or(0, |rest| answer(&rest))
}

/// Gets a conversion ready for `process` and `positives`. `lut` is 0 without one.
#[no_mangle]
pub extern "C" fn begin(params: usize, curves: usize, lut: usize) -> bool {
    BUFFERS.with(|buffers| {
        let b = buffers.borrow();
        let get = |id: usize| b.get(id.wrapping_sub(1)).and_then(Option::as_ref);
        let lut: &[f32] = match (lut, get(lut)) { (0, _) => &[], (_, Some(Buffer::Float(l))) => l, _ => return false };
        let (Some(Buffer::Double(p)), Some(Buffer::Float(c))) = (get(params), get(curves)) else { return false };
        CONVERSION.with(|conversion| {
            let mut conversion = conversion.borrow_mut();
            if !conversion.as_ref().is_some_and(|known| known.matches(p, c, lut)) { *conversion = Conversion::new(p, c, lut); }
            conversion.is_some()
        })
    })
}
/// Converts the first `count` values of a buffer: floats, or 8-bit RGBA.
#[no_mangle]
pub extern "C" fn process(data: usize, count: usize, channels: usize) -> bool {
    BUFFERS.with(|buffers| match buffers.borrow_mut().get_mut(data.wrapping_sub(1)).and_then(Option::as_mut) {
        Some(Buffer::Float(d)) if count <= d.len() => CONVERSION.with(|conversion| conversion.borrow_mut().as_mut().is_some_and(|conversion| conversion.run(&mut d[..count], channels))),
        Some(Buffer::Byte(d)) if count <= d.len() && count % 4 == 0 && channels == 4 => CONVERSION.with(|conversion| conversion.borrow_mut().as_mut().is_some_and(|conversion| {
            // Small, so that the floats stay few.
            let mut batch = Vec::new();
            d[..count].chunks_mut(16384 * 4).for_each(|part| conversion.run_bytes(part, &mut batch));
            true
        })),
        _ => false,
    })
}
/// The positive before any tone, of 8-bit RGBA, in codes that are not rounded.
#[no_mangle]
pub extern "C" fn positives(data: usize) -> usize {
    let found = BUFFERS.with(|buffers| match buffers.borrow().get(data.wrapping_sub(1)).and_then(Option::as_ref) {
        Some(Buffer::Byte(d)) => CONVERSION.with(|conversion| conversion.borrow_mut().as_mut().map(|conversion| conversion.positives(d))),
        _ => None,
    });
    found.map_or(0, |found| keep(Buffer::Double(found)))
}
/// Noise reduction and sharpening of the first `count` values, floats or bytes.
#[no_mangle]
pub extern "C" fn spatial(data: usize, count: usize, width: usize, channels: usize, noise_reduction: f64, sharpen_radius: f64, sharpen_amount: f64) -> bool {
    let spatial = Spatial { noise_reduction, sharpen_radius, sharpen_amount };
    BUFFERS.with(|buffers| match buffers.borrow_mut().get_mut(data.wrapping_sub(1)).and_then(Option::as_mut) {
        Some(Buffer::Float(d)) if count <= d.len() => { spatial.apply(&mut d[..count], width, channels); true }
        Some(Buffer::Byte(d)) if count <= d.len() => { spatial.apply(&mut d[..count], width, channels); true }
        _ => false,
    })
}
/// Adds `count` values of 8-bit RGBA, starting at `first`, to 1024 counts.
#[no_mangle]
pub extern "C" fn histogram(data: usize, first: usize, count: usize, counts: usize) -> bool {
    if data == counts { return false; }
    BUFFERS.with(|buffers| {
        let mut b = buffers.borrow_mut();
        let Some(mut value) = b.get_mut(counts.wrapping_sub(1)).and_then(Option::take) else { return false };
        let done = match (b.get(data.wrapping_sub(1)).and_then(Option::as_ref), &mut value) {
            (Some(Buffer::Byte(d)), Buffer::Double(counts)) => match (d.get(first..first.saturating_add(count)), counts.as_mut_slice().try_into()) {
                (Some(pixels), Ok(counts)) => { measure::count_tones(pixels, counts); true }
                _ => false,
            },
            _ => false,
        };
        b[counts - 1] = Some(value);
        done
    })
}

/// What an import asks about a negative. Pixels come in up to two buffers.
#[derive(serde::Deserialize)]
#[serde(tag = "ask", rename_all = "camelCase", rename_all_fields = "camelCase")]
enum Question {
    /// Samples: every so many pixels, and the grid.
    Balance { columns: usize, rows: usize, white: f64, film_base: Rgb, #[serde(flatten)] reading: measure::Reading },
    /// Samples: none, and the grid.
    Tone { columns: usize, rows: usize, white: f64, film_base: Option<FilmBase>, #[serde(default)] profile: InputProfile },
    FitTone { range: ToneRange },
    /// These take a picture in 8-bit RGBA.
    Guard { width: usize, height: usize, found: Calibration, #[serde(flatten)] reading: measure::Reading },
    Flare { width: usize, height: usize, film_base: Option<Rgb>, #[serde(default)] profile: InputProfile },
    ResidualBase { recipe: Box<Recipe> },
    /// Where the picture lies on the scan.
    Frame { width: usize, height: usize, film_base: Rgb, #[serde(default)] profile: InputProfile },
    /// `area` in pixels of the picture.
    Horizon { width: usize, height: usize, area: horizon::Area },
}
#[no_mangle]
pub extern "C" fn ask(question: usize, first: usize, second: usize) -> usize {
    fn reply(question: Question, first: Option<&Buffer>, second: Option<&Buffer>) -> Option<Vec<u8>> {
        let samples = |columns, rows, white| {
            let even: &[u16] = match first { Some(Buffer::Short(even)) => even, _ => &[] };
            let Some(Buffer::Short(grid)) = second else { return None };
            Some(Samples { even, grid, columns, rows, white }).filter(Samples::fits)
        };
        let picture = |width, height| match first { Some(Buffer::Byte(data)) => measure::picture(data, width, height), _ => None };
        match question {
            Question::Balance { columns, rows, white, film_base, reading } => serde_json::to_vec(&measure::density_balance(&samples(columns, rows, white)?, film_base, &reading)),
            Question::Tone { columns, rows, white, film_base, profile } => serde_json::to_vec(&measure::tone(&samples(columns, rows, white)?, film_base, &profile)),
            Question::FitTone { range } => serde_json::to_vec(&measure::fit_tone(range)),
            Question::Guard { width, height, found, reading } => serde_json::to_vec(&measure::guard(&picture(width, height)?, found, &reading)),
            Question::Flare { width, height, film_base, profile } => serde_json::to_vec(&measure::flare(&picture(width, height)?, film_base, &profile)),
            Question::Frame { width, height, film_base, profile } => serde_json::to_vec(&frame::find(&picture(width, height)?, film_base, &profile)),
            Question::Horizon { width, height, area } => serde_json::to_vec(&horizon::find(&picture(width, height)?, &area)),
            Question::ResidualBase { recipe } => match first { Some(Buffer::Byte(data)) => serde_json::to_vec(&recipe.residual_base(data)), _ => return None },
        }.ok()
    }
    let found = BUFFERS.with(|buffers| {
        let b = buffers.borrow();
        let get = |id: usize| b.get(id.wrapping_sub(1)).and_then(Option::as_ref);
        let Some(Buffer::Byte(text)) = get(question) else { return None };
        reply(serde_json::from_slice(text).ok()?, get(first), get(second))
    });
    found.map_or(0, |text| keep(Buffer::Byte(text)))
}
#[no_mangle]
pub extern "C" fn transform(source: usize, width: usize, height: usize, output: usize, params: usize) -> bool {
    if source == output || output == params { return false; }
    BUFFERS.with(|buffers| {
        let mut b = buffers.borrow_mut();
        let Some(mut value) = b.get_mut(output.wrapping_sub(1)).and_then(Option::take) else { return false; };
        let result = match (b.get(source.wrapping_sub(1)).and_then(Option::as_ref), &mut value, b.get(params.wrapping_sub(1)).and_then(Option::as_ref)) {
            (Some(Buffer::Short(s)), Buffer::Float(d), Some(Buffer::Double(p))) => darkslide_core::transform(s, width, height, d, p), _ => false,
        };
        b[output - 1] = Some(value); result
    })
}
#[no_mangle]
pub extern "C" fn flat_field(data: usize, params: usize, gains: usize, decode: usize, encode: usize) -> bool {
    if [params, gains, decode, encode].contains(&data) { return false; }
    BUFFERS.with(|buffers| {
        let mut b = buffers.borrow_mut();
        let Some(mut value) = b.get_mut(data.wrapping_sub(1)).and_then(Option::take) else { return false; };
        let get = |id: usize| b.get(id.wrapping_sub(1)).and_then(Option::as_ref);
        let result = match (&mut value, get(params), get(gains), get(decode), get(encode)) {
            (Buffer::Short(d), Some(Buffer::Double(p)), Some(Buffer::Float(g)), Some(Buffer::Float(l)), Some(Buffer::Short(e))) => darkslide_core::flat_field(d, p, g, l, e), _ => false,
        };
        b[data - 1] = Some(value); result
    })
}
/// `params`: width and height of the scan, width and height of the result,
/// first source row held, first row to make, number of rows.
#[no_mangle]
pub extern "C" fn downscale(source: usize, output: usize, params: usize) -> bool {
    if source == output || output == params { return false; }
    BUFFERS.with(|buffers| {
        let mut b = buffers.borrow_mut();
        let Some(mut value) = b.get_mut(output.wrapping_sub(1)).and_then(Option::take) else { return false; };
        let result = match (b.get(source.wrapping_sub(1)).and_then(Option::as_ref), &mut value, b.get(params.wrapping_sub(1)).and_then(Option::as_ref)) {
            (Some(Buffer::Short(s)), Buffer::Byte(d), Some(Buffer::Double(p))) if p.len() == 7 => {
                let p: Vec<usize> = p.iter().map(|v| *v as usize).collect();
                d.get_mut(..p[2] * p[6] * 4).is_some_and(|rows| darkslide_core::preview::downscale(s, p[4], [p[0], p[1]], [p[2], p[3]], p[5], rows))
            }, _ => false,
        };
        b[output - 1] = Some(value); result
    })
}

#[link(wasm_import_module = "env")]
extern "C" {
    /// Tells the page about a slow step: its name in UTF-8, and how far it is.
    /// The page must not call back into the module from there.
    fn progress(step: *const u8, length: usize, fraction: f64);
}

fn answer(value: &impl serde::Serialize) -> usize { serde_json::to_vec(value).map_or(0, |text| keep(Buffer::Byte(text))) }
fn channels_of(count: usize) -> Option<Channels> { match count { 3 => Some(Channels::Rgb), 4 => Some(Channels::Rgba), _ => None } }

/// Something that is given a scan from top to bottom, a few rows at a time.
enum Reading { FilmBase(Search), Trace(Tracer) }
thread_local! { static READING: RefCell<Option<Reading>> = const { RefCell::new(None) }; }

/// `params`: width and height, then for the film base the box of the picture, if
/// known. Returns the step: every part but the last is a multiple of it high.
#[no_mangle]
pub extern "C" fn read_begin(trace: bool, params: usize) -> usize {
    BUFFERS.with(|buffers| {
        let b = buffers.borrow();
        let Some(Buffer::Double(p)) = b.get(params.wrapping_sub(1)).and_then(Option::as_ref) else { return 0 };
        if p.len() < 2 { return 0; }
        let (width, height) = (p[0] as usize, p[1] as usize);
        let (reading, step) = if trace {
            let tracer = Tracer::new(width, height);
            let step = tracer.row_step();
            (Reading::Trace(tracer), step)
        } else {
            let picture = (p.len() == 6).then(|| PictureBox { x: p[2], y: p[3], width: p[4], height: p[5] });
            let search = Search::new(width, height, picture);
            let step = search.row_step();
            (Reading::FilmBase(search), step)
        };
        READING.with(|slot| *slot.borrow_mut() = Some(reading));
        step
    })
}
fn read_rows<T: Sample>(data: &[T], width: usize, rows: usize, channels: usize) -> bool {
    let pixels = data.get(..width * rows * channels).zip(channels_of(channels)).and_then(|(data, channels)| Pixels::new(data, width, rows, channels).ok());
    let Some(pixels) = pixels else { return false };
    READING.with(|slot| match slot.borrow_mut().as_mut() {
        Some(Reading::FilmBase(search)) => { search.add(&pixels); true }
        Some(Reading::Trace(tracer)) => { tracer.add(&pixels); true }
        None => false,
    })
}
#[no_mangle]
pub extern "C" fn read_add(data: usize, width: usize, rows: usize, channels: usize) -> bool {
    BUFFERS.with(|b| match b.borrow().get(data.wrapping_sub(1)).and_then(Option::as_ref) {
        Some(Buffer::Short(d)) => read_rows(d, width, rows, channels),
        Some(Buffer::Byte(d)) => read_rows(d, width, rows, channels),
        _ => false,
    })
}
/// The film base as JSON, or the two halves of the trace.
#[no_mangle]
pub extern "C" fn read_end() -> usize {
    match READING.with(|slot| slot.borrow_mut().take()) {
        Some(Reading::FilmBase(search)) => answer(&search.finish()),
        Some(Reading::Trace(tracer)) => {
            let (detail, spread) = tracer.finish();
            keep(Buffer::Byte(detail.into_iter().map(|value| value as u8).chain(spread).collect()))
        }
        None => 0,
    }
}

/// `traces`: those of frames of one size, one after the other, the one to look at
/// first. `params`: width and height of the scans, and the largest radius.
#[no_mangle]
pub extern "C" fn find_scanner_dust(traces: usize, params: usize) -> usize {
    let found = BUFFERS.with(|buffers| {
        let b = buffers.borrow();
        let get = |id: usize| b.get(id.wrapping_sub(1)).and_then(Option::as_ref);
        let (Some(Buffer::Byte(bytes)), Some(Buffer::Double(p))) = (get(traces), get(params)) else { return None };
        let &[width, height, max_radius] = p.as_slice() else { return None };
        let (width, height) = (width as usize, height as usize);
        let [columns, rows] = scanner_dust::trace_size(width, height);
        let frames: Option<Vec<Trace>> = bytes.chunks((columns * rows * 2).max(1)).map(|bytes| Trace::new(width, height, bytes)).collect();
        Some(scanner_dust::find(&frames?, width, height, max_radius))
    });
    found.map_or(0, |found| answer(&found))
}

/// `request`: the JSON of a `Request`. Answers with a `DustReport`, or with all
/// that was measured when `everything` is set, as the benches compare it.
#[no_mangle]
pub extern "C" fn search_dust(data: usize, width: usize, height: usize, channels: usize, request: usize, everything: bool) -> usize {
    fn run<T: Sample>(data: &[T], width: usize, height: usize, channels: usize, request: &[u8], everything: bool) -> Option<Vec<u8>> {
        let request: dust_search::Request = serde_json::from_slice(request).ok()?;
        let source = dust_search::Source::new(Pixels::new(data, width, height, channels_of(channels)?).ok()?, request.film_base);
        // SAFETY: the page reads the text during the call and keeps nothing.
        let report = |step: &str, fraction: f64| unsafe { progress(step.as_ptr(), step.len(), fraction) };
        if everything { serde_json::to_vec(&dust_search::find(&source, &request, &report).ok()?).ok() }
        else { serde_json::to_vec(&dust_judge::search(&source, &request, &report).ok()?).ok() }
    }
    let found = BUFFERS.with(|buffers| {
        let b = buffers.borrow();
        let get = |id: usize| b.get(id.wrapping_sub(1)).and_then(Option::as_ref);
        match (get(data), get(request)) {
            (Some(Buffer::Short(d)), Some(Buffer::Byte(r))) => run(d, width, height, channels, r, everything),
            (Some(Buffer::Byte(d)), Some(Buffer::Byte(r))) => run(d, width, height, channels, r, everything),
            _ => None,
        }
    });
    found.map_or(0, |text| keep(Buffer::Byte(text)))
}

/// Writes the part of the image a repair needs into `area`: x, y, width, height.
#[no_mangle]
pub extern "C" fn repair_area(mark: usize, width: usize, height: usize, area: usize) -> bool {
    BUFFERS.with(|buffers| {
        let mut b = buffers.borrow_mut();
        let Some(Buffer::Byte(text)) = b.get(mark.wrapping_sub(1)).and_then(Option::as_ref) else { return false };
        let Ok(mark) = serde_json::from_slice::<Mark>(text) else { return false };
        if width == 0 || height == 0 { return false; }
        let Area { x, y, width, height } = mark.area(width, height);
        match b.get_mut(area.wrapping_sub(1)).and_then(Option::as_mut) {
            Some(Buffer::Double(out)) if out.len() == 4 => { out.copy_from_slice(&[x, y, width, height].map(|value| value as f64)); true }
            _ => false,
        }
    })
}

/// Repairs one mark. `original` and `output` both hold the part that
/// `repair_area` gave; earlier repairs are already in `output`.
#[no_mangle]
pub extern "C" fn repair(mark: usize, width: usize, height: usize, area: usize, original: usize, output: usize, channels: usize) -> bool {
    fn run<T: Sample>(mark: &Mark, size: [usize; 2], area: Area, original: &[T], output: &mut [T], channels: usize) -> Option<()> {
        let stride = area.width * channels;
        let count = stride * area.height;
        let (original, output) = (original.get(..count)?, output.get_mut(..count)?);
        let pixels = Pixels::new(original, area.width, area.height, channels_of(channels)?).ok()?;
        if let Some(repair) = Repair::within(pixels, area, size[0], size[1], mark).ok()? {
            for y in repair.top..=repair.bottom { repair.row(y, &mut output[(y - area.y) * stride..][..stride]); }
        }
        Some(())
    }
    if output == original { return false; }
    BUFFERS.with(|buffers| {
        let mut b = buffers.borrow_mut();
        let Some(mut value) = b.get_mut(output.wrapping_sub(1)).and_then(Option::take) else { return false };
        let get = |id: usize| b.get(id.wrapping_sub(1)).and_then(Option::as_ref);
        let done = match (get(mark), get(area)) {
            (Some(Buffer::Byte(text)), Some(Buffer::Double(p))) if p.len() == 4 => serde_json::from_slice::<Mark>(text).ok().and_then(|mark| {
                let area = Area { x: p[0] as usize, y: p[1] as usize, width: p[2] as usize, height: p[3] as usize };
                match (get(original), &mut value) {
                    (Some(Buffer::Short(from)), Buffer::Short(to)) => run(&mark, [width, height], area, from, to, channels),
                    (Some(Buffer::Byte(from)), Buffer::Byte(to)) => run(&mark, [width, height], area, from, to, channels),
                    _ => None,
                }
            }),
            _ => None,
        };
        b[output - 1] = Some(value);
        done.is_some()
    })
}
