//! From a whole scan to a finished picture, for callers that have no interface:
//! what the app measures when it opens a scan, the settings it starts with, and
//! the full-size conversion. The app takes the same steps one by one, in
//! `src/utils/imageWorker.ts` and `src/hooks/useFileImport.ts`.

use std::sync::atomic::{AtomicUsize, Ordering};

use crate::color::InputProfile;
use crate::conversion::{quarter_turn, Conversion};
use crate::dust_judge::{self, DustReport};
use crate::dust_search::{self, Bounds, Code, Level, Mode};
use crate::film_base;
use crate::films::{FilmKind, FilmProfile, LabStyle};
use crate::measure::{self, Calibration, Reading, Samples, StartupTone};
use crate::parallel::*;
use crate::pixels::{Channels, CoreError, Pixels};
use crate::preview::downscale;
use crate::recipe::{BalanceSource, ColorMatrix, DensityBalance, Film, FilmBase, LutShape, Recipe, Resolved, Settings, Triple};
use crate::repair::{Mark, Repair};

/// The app's own starting values for finding dust, in `src/constants.ts`.
const DUST_RADIUS: f64 = 8.0;
/// Largest balance that counts as measured on a TIFF, `RASTER_BALANCE_LIMIT`.
const FILE_BALANCE_LIMIT: f64 = 3.5;
const SMALL: usize = 512;
const MEDIUM: usize = 1024;
const BAND: usize = 128;

/// Where a scan comes from. The app measures them a little differently.
#[derive(Debug, Clone, PartialEq)]
pub enum Origin {
    /// A RAW as `darkslide-raw` develops it, with the matrix from the camera's
    /// colours to sRGB when the samples are still in them.
    /// `mirrored` when the rows were flipped after reading.
    Camera { to_srgb: Option<[f32; 9]>, mirrored: bool },
    /// A finished picture, such as a TIFF, with its colour profile.
    File { profile: InputProfile },
}

/// A scan in 16-bit RGB, already mirrored if it has to be (see `mirror`).
#[derive(Debug, Clone, Copy)]
pub struct Scan<'a> { data: &'a [u16], width: usize, height: usize, origin: &'a Origin }

/// 8-bit RGBA.
#[derive(Debug, Clone)]
struct Picture { data: Vec<u8>, width: usize, height: usize }
impl Picture {
    fn pixels(&self) -> Result<Pixels<'_, u8>, CoreError> { Pixels::new(&self.data, self.width, self.height, Channels::Rgba) }
}

/// What a negative says about itself.
#[derive(Debug, Clone)]
pub struct Measured {
    /// None when the scan shows no usable tone.
    pub film_base: Option<FilmBase>,
    pub density_balance: Option<DensityBalance>,
    /// Stray light, in codes from 0 to 255.
    pub flare: Triple,
    pub tone: measure::Tone,
    small: Picture,
    medium: Picture,
}

/// How a picture should look: a film with its settings, and what a preset adds.
#[derive(Debug, Clone)]
pub struct Look {
    pub film: FilmProfile,
    /// One of the app's own films. Its colour gains give way to a measured
    /// balance, and its exposure is fitted to the negative.
    pub built_in: bool,
    /// The part of the film's settings that was fitted to another negative.
    pub fitted_tone: Option<StartupTone>,
    pub lab_style: Option<LabStyle>,
    pub light_source_bias: Triple,
    pub lut: Option<(LutShape, Vec<f32>)>,
}

impl Look {
    pub fn built_in(film: &FilmProfile) -> Self {
        Look { film: film.clone(), built_in: true, fitted_tone: None, lab_style: None, light_source_bias: [1.0; 3], lut: None }
    }
}

fn eight_bits(code: u16) -> u8 { ((code as u32 * 255 + 32895) >> 16) as u8 }

/// Flips every row, for scans of film that lay the wrong way round.
pub fn mirror(data: &mut [u16], width: usize) {
    if width == 0 { return; }
    data.par_chunks_mut(width * 3).for_each(|row| {
        for x in 0..row.len() / 6 { for c in 0..3 { row.swap(x * 3 + c, row.len() - 3 - x * 3 + c); } }
    });
}

/// Repairs dust. The marks may come from a `DustReport` or from the user.
pub fn repair(scan: &Scan, marks: &[Mark]) -> Result<Vec<u16>, CoreError> {
    let stride = scan.width * 3;
    let mut marks: Vec<&Mark> = marks.iter().collect();
    marks.sort_by(|a, b| b.radius.total_cmp(&a.radius));
    let mut repaired = scan.data.to_vec();
    for mark in marks {
        let Some(repair) = Repair::new(scan.pixels()?, mark) else { continue };
        repaired[repair.top * stride..(repair.bottom + 1) * stride].par_chunks_mut(stride).enumerate()
            .for_each(|(row, pixels)| repair.row(repair.top + row, pixels));
    }
    Ok(repaired)
}

impl<'a> Scan<'a> {
    pub fn new(data: &'a [u16], width: usize, height: usize, origin: &'a Origin) -> Result<Self, CoreError> {
        Pixels::new(data, width, height, Channels::Rgb)?;
        Ok(Scan { data, width, height, origin })
    }

    /// The same scan with other samples, such as repaired ones.
    pub fn with(&self, data: &'a [u16]) -> Result<Self, CoreError> { Scan::new(data, self.width, self.height, self.origin) }

    fn pixels(&self) -> Result<Pixels<'a, u16>, CoreError> { Pixels::new(self.data, self.width, self.height, Channels::Rgb) }

    fn profile(&self) -> InputProfile {
        match self.origin { Origin::Camera { .. } => InputProfile::default(), Origin::File { profile } => profile.clone() }
    }

    fn reduced(&self, longest: usize) -> Picture {
        let scale = (longest as f64 / self.width.max(self.height) as f64).min(1.0);
        let [width, height] = [self.width, self.height].map(|side| ((side as f64 * scale + 0.5) as usize).max(1));
        let mut data = vec![0; width * height * 4];
        data.par_chunks_mut(width * 4 * 32).enumerate().for_each(|(index, rows)| {
            downscale(self.data, 0, [self.width, self.height], [width, height], index * 32, rows);
        });
        Picture { data, width, height }
    }

    /// Reads the film base, the balance of the dye layers, stray light and tone.
    pub fn measure(&self) -> Result<Measured, CoreError> {
        let (small, medium) = join(|| self.reduced(SMALL), || self.reduced(MEDIUM));
        let profile = self.profile();
        let from_camera = matches!(self.origin, Origin::Camera { .. });
        // The app measures a picture file in 8 bits.
        let (bytes, white) = if from_camera { (Vec::new(), 65535.0) } else { (self.data.iter().map(|code| eight_bits(*code)).collect(), 255.0) };
        let found = if matches!(self.origin, Origin::Camera { mirrored: true, .. }) {
            // The app looks for the film base before it flips the scan.
            let mut stored = self.data.to_vec();
            mirror(&mut stored, self.width);
            film_base::measure(&Pixels::new(&stored, self.width, self.height, Channels::Rgb)?)
        } else if from_camera { film_base::measure(&self.pixels()?) } else { film_base::measure(&Pixels::new(&bytes, self.width, self.height, Channels::Rgb)?) };
        let code = |index: usize| if from_camera { self.data[index] } else { bytes[index] as u16 };

        // As `getSampleSteps` in `scanSamples.ts`.
        let count = self.width * self.height;
        let even_step = (count / 50_000).max(1);
        let grid_step = (((count as f64 / 60_000.0).sqrt() + 0.5) as usize).max(1);
        let color = |index: usize| [code(index * 3), code(index * 3 + 1), code(index * 3 + 2)];
        let even: Vec<u16> = (0..count).step_by(even_step).flat_map(color).collect();
        let grid: Vec<u16> = (0..self.height).step_by(grid_step)
            .flat_map(|y| (0..self.width).step_by(grid_step).flat_map(move |x| color(y * self.width + x))).collect();
        let samples = Samples { even: &even, grid: &grid, columns: self.width.div_ceil(grid_step), rows: self.height.div_ceil(grid_step), white };

        let reading = Reading { profile: profile.clone(), limit: if from_camera { measure::largest_scale() } else { FILE_BALANCE_LIMIT } };
        let calibration = found.map(|found| {
            let estimate = found.estimate();
            let found = Calibration { estimate, density_balance: Some(measure::density_balance(&samples, estimate.sample, &reading)) };
            Ok(measure::guard(&small.pixels()?, found.clone(), &reading).unwrap_or(found))
        }).transpose()?;
        let film_base = calibration.as_ref().map(|calibration| calibration.estimate);
        // One measured on the scan itself goes before the balance of a film stock.
        let trusted = !matches!(self.origin, Origin::Camera { to_srgb: None, .. });
        let density_balance = calibration.and_then(|calibration| calibration.density_balance).map(|balance| match balance.source {
            BalanceSource::AutoHistogram if trusted => DensityBalance { source: BalanceSource::CameraMeasured, ..balance },
            _ => balance,
        });
        let flare = measure::flare(&medium.pixels()?, film_base.map(|base| base.sample), &profile);
        let tone = if from_camera { measure::tone(&samples, film_base, &profile) } else { medium.tone(film_base, &profile) };
        Ok(Measured { film_base, density_balance, flare, tone, small, medium })
    }

    /// Looks for dust and hairs. What is only suggested must not be repaired
    /// without asking.
    pub fn find_dust(&self, measured: &Measured, film: Film, report: &(dyn Fn(&str, f64) + Sync)) -> Result<DustReport, CoreError> {
        let film_base = measured.film_base.map(|base| Code { r: base.sample.r, g: base.sample.g, b: base.sample.b });
        let request = dust_search::Request {
            level: Level::Normal, mode: Mode::Both, max_radius: DUST_RADIUS, film_base, is_slide: film == Film::Slide,
            bounds: Bounds { x: 0, y: 0, width: self.width, height: self.height }, view: None, scanner_dust: Vec::new(),
        };
        dust_judge::search(&dust_search::Source::new(self.pixels()?, film_base), &request, report)
    }

    /// Everything that decides the conversion of this negative with this look.
    pub fn recipe(&self, measured: &Measured, look: &Look) -> Result<Recipe, CoreError> {
        let Look { film, lab_style, light_source_bias, lut, .. } = look;
        let settings = self.settings(measured, look);
        let monochrome = film.kind == FilmKind::Bw || settings.black_and_white.enabled;
        let lab = lab_style.as_ref().map(|style| match &style.black_and_white_tone_curve {
            Some(curve) if monochrome => LabStyle { tone_curve: curve.clone(), channel_curves: None, tonal_character_override: None, ..style.clone() },
            _ => style.clone(),
        });
        let camera = match self.origin { Origin::Camera { to_srgb, .. } => to_srgb.map(|matrix| matrix.map(f64::from)), Origin::File { .. } => None };
        let mut recipe = Recipe {
            settings,
            is_color: film.kind == FilmKind::Color,
            mask_tuning: film.mask_tuning,
            color_matrix: combine(film.color_matrix, camera),
            tonal_character: film.tonal_character,
            lab_saturation_bias: lab.as_ref().map_or(0.0, |lab| lab.saturation_bias),
            lab_temperature_bias: lab.as_ref().map_or(0.0, |lab| lab.temperature_bias),
            lab_tonal_character_override: lab.as_ref().and_then(|lab| lab.tonal_character_override),
            lab_style_channel_curves: lab.as_ref().and_then(|lab| lab.channel_curves.clone()),
            lab_style_tone_curve: lab.map(|lab| lab.tone_curve),
            input_profile_id: self.profile(),
            profile_id: Some(film.id.clone()),
            film_type: film.film_type,
            flare_floor: Some(measured.flare),
            light_source_bias: Some(*light_source_bias),
            estimated_film_base_sample: measured.film_base,
            estimated_density_balance: measured.density_balance,
            cube_lut: lut.as_ref().map(|(shape, _)| *shape),
            ..Recipe::default()
        };
        recipe.residual_base_offset = recipe.residual_base(&measured.medium.data);
        recipe.highlight_density_estimate = highlights(&recipe, look.table(), &measured.small.data)?;
        Ok(recipe)
    }

    /// The settings a new scan opens with.
    fn settings(&self, measured: &Measured, look: &Look) -> Settings {
        let mut settings = look.film.default_settings.clone();
        if look.built_in && (matches!(self.origin, Origin::Camera { .. }) || measured.density_balance.is_some()) {
            (settings.red_balance, settings.green_balance, settings.blue_balance) = (1.0, 1.0, 1.0);
        }
        let fits = look.built_in && look.lut.is_none() && look.film.film_type == Film::Negative;
        if let Some(old) = look.fitted_tone.or(fits.then(StartupTone::default)) {
            let new = measured.tone.startup_tone;
            let change = |new: Option<f64>, old: Option<f64>| new.unwrap_or(0.0) - old.unwrap_or(0.0);
            settings.exposure = (settings.exposure - old.exposure + new.exposure).clamp(-100.0, 100.0);
            settings.black_point = (settings.black_point - old.black_point + new.black_point).clamp(0.0, 80.0);
            settings.contrast = (settings.contrast + change(new.contrast, old.contrast)).clamp(-100.0, 100.0);
            settings.saturation = (settings.saturation + change(new.saturation, old.saturation)).clamp(0.0, 200.0);
        }
        settings
    }

    /// The whole picture in 16-bit sRGB, turned clockwise by `turns` quarters.
    /// `report` gets how much of it is done, from 0 to 1.
    pub fn convert(&self, recipe: &Recipe, look: &Look, turns: u8, report: &(dyn Fn(f64) + Sync)) -> Result<Vec<u16>, CoreError> {
        let turns = turns % 4;
        let (width, height) = if turns % 2 == 0 { (self.width, self.height) } else { (self.height, self.width) };
        let resolved = recipe.resolve();
        conversion_of(&resolved, look.table())?;
        let reach = resolved.spatial.reach();
        let rows = BAND.max(reach);
        let stride = width * 3;
        let done = AtomicUsize::new(0);
        let mut output = vec![0u16; stride * height];
        output.par_chunks_mut(rows * stride).enumerate().for_each_init(|| conversion_of(&resolved, look.table()), |conversion, (index, output)| {
            let Ok(conversion) = conversion else { return };
            let (first, count) = (index * rows, output.len() / stride);
            // Sharpening and noise reduction look at the rows around.
            let (above, below) = (reach.min(first), reach.min(height - first - count));
            let mut band = vec![0f32; (above + count + below) * stride];
            quarter_turn(self.data, self.width, self.height, turns, [0, 0, width], first - above, &mut band);
            conversion.run(&mut band, 3);
            resolved.spatial.apply(&mut band, width, 3);
            for (code, value) in output.iter_mut().zip(&band[above * stride..]) { *code = (*value as f64 * 65535.0 + 0.5) as u16; }
            report((done.fetch_add(count, Ordering::Relaxed) + count) as f64 / height as f64);
        });
        Ok(output)
    }
}

impl Look { fn table(&self) -> &[f32] { self.lut.as_ref().map_or(&[], |(_, table)| table) } }

impl Picture {
    fn tone(&self, film_base: Option<FilmBase>, profile: &InputProfile) -> measure::Tone {
        let step = ((((self.width * self.height) as f64 / 60_000.0).sqrt() + 0.5) as usize).max(1);
        let grid: Vec<u16> = self.data.chunks_exact(self.width * 4).step_by(step)
            .flat_map(|row| row.chunks_exact(4).step_by(step).flat_map(|pixel| [pixel[0], pixel[1], pixel[2]].map(u16::from))).collect();
        measure::tone(&Samples { even: &[], grid: &grid, columns: self.width.div_ceil(step), rows: self.height.div_ceil(step), white: 255.0 }, film_base, profile)
    }
}

fn conversion_of(resolved: &Resolved, lut: &[f32]) -> Result<Conversion, CoreError> {
    Conversion::new(&resolved.parameters, &resolved.curves, lut).ok_or(CoreError::BadLut)
}

/// The film's own matrix acts on what the camera's gives.
fn combine(film: Option<ColorMatrix>, camera: Option<ColorMatrix>) -> Option<ColorMatrix> {
    let (Some(film), Some(camera)) = (film, camera) else { return camera.or(film) };
    Some(std::array::from_fn(|index| {
        let (row, column) = (index / 3 * 3, index % 3);
        film[row] * camera[column] + film[row + 1] * camera[3 + column] + film[row + 2] * camera[6 + column]
    }))
}

/// Share of the converted picture that is nearly white, before it is protected.
fn highlights(recipe: &Recipe, lut: &[f32], picture: &[u8]) -> Result<f64, CoreError> {
    let mut plain = recipe.clone();
    plain.settings.highlight_protection = 0.0;
    plain.settings.sharpen.enabled = false;
    plain.settings.noise_reduction.enabled = false;
    plain.highlight_density_estimate = 0.0;
    if let Some(tuning) = &mut plain.mask_tuning { tuning.highlight_protection_bias = 0.0; }
    let mut converted = picture.to_vec();
    conversion_of(&plain.resolve(), lut)?.run_bytes(&mut converted, &mut Vec::new());
    let mut counts = [0.0; 1024];
    measure::count_tones(&converted, &mut counts);
    let sum = |counts: &[f64]| counts.iter().sum::<f64>();
    Ok(sum(&counts[768 + 240..]) / sum(&counts[768..]).max(1.0))
}
