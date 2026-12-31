//! From what was chosen and measured to the numbers a conversion runs on. The
//! desktop engine, the browser and the shader all take them from here.

use serde::{Deserialize, Deserializer, Serialize};

use crate::color::{ColorSpace, InputProfile, Transfer};
use crate::films::DENSITY;
use crate::math::{log10, pow};
use crate::spatial::Spatial;

/// 3 by 3, row by row.
pub type ColorMatrix = [f64; 9];
pub type Triple = [f64; 3];

/// Entries per channel of the curve tables.
pub const CURVE_TABLE_SIZE: usize = 4096;
pub const PARAMETERS: usize = 93;

pub(crate) const DENSITY_EPSILON: f64 = 1e-6;
/// How far a measured balance may move the thin end of red and of blue. A frame
/// dominated by one colour (a sky) biases both. Tuned on real NEFs (Kodak Gold,
/// CineStill 400D): red needs up to 0.12 (at 0.05 the 400D frame's shadows went
/// red). Blue is capped tighter: its thin band is the one a warm-shadowed,
/// sky-heavy frame skews most, and a 400D frame measuring +0.12 rendered its
/// shadows blue where +0.06 matched the photographer's own correction. Gold
/// frames measure under 0.04 in blue.
pub(crate) const MAX_OFFSET_RED: f64 = 0.12;
pub(crate) const MAX_OFFSET_BLUE: f64 = 0.06;

const SLIDER_LIMIT: f64 = 100.0;
/// Temperature and tint act on light, like another lamp. At 40 units per stop
/// the midtones move as much as they did when sliders added to the picture, so
/// presets keep their look.
const WHITE_BALANCE_UNITS_PER_STOP: f64 = 40.0;
/// 100 is four stops.
pub(crate) const EXPOSURE_UNITS_PER_STOP: f64 = 25.0;

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct Rgb { pub r: f64, pub g: f64, pub b: f64 }

impl Rgb { pub(crate) fn codes(self) -> Triple { [self.r, self.g, self.b] } }
impl From<Triple> for Rgb { fn from([r, g, b]: Triple) -> Self { Rgb { r, g, b } } }

#[derive(Debug, Clone, Copy, PartialEq, Deserialize)]
pub struct CurvePoint { pub x: f64, pub y: f64 }
pub type Curve = Vec<CurvePoint>;

/// Curves of a lab style, for the channels that have one.
#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
pub struct CurveSet { pub r: Option<Curve>, pub g: Option<Curve>, pub b: Option<Curve> }

#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct Curves { pub rgb: Curve, pub red: Curve, pub green: Curve, pub blue: Curve }

impl Default for Curves {
    fn default() -> Self {
        let straight = || vec![CurvePoint { x: 0.0, y: 0.0 }, CurvePoint { x: 255.0, y: 255.0 }];
        Curves { rgb: straight(), red: straight(), green: straight(), blue: straight() }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum BalanceSource { AutoHistogram, CameraMeasured, FilmStockPreset, Manual, ClampRejected }

/// Brings the contrast of the dye layers in line with green.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DensityBalance {
    #[serde(default = "not_a_number")]
    pub scale_r: f64,
    #[serde(default = "not_a_number")]
    pub scale_g: f64,
    #[serde(default = "not_a_number")]
    pub scale_b: f64,
    pub source: BalanceSource,
    /// Measured only: what lines the thin end of red and blue up with green
    /// after scaling, relative to the film base it was measured on.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub offset_r: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub offset_b: Option<f64>,
}

impl DensityBalance {
    pub(crate) fn neutral(source: BalanceSource) -> Self {
        DensityBalance { scale_r: 1.0, scale_g: 1.0, scale_b: 1.0, source, offset_r: None, offset_b: None }
    }
    pub(crate) fn scales(&self) -> Triple { [self.scale_r, self.scale_g, self.scale_b] }
}

/// JSON has none, so the interface leaves it out.
fn not_a_number() -> f64 { f64::NAN }

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum BaseEvidence { OuterBorder, FrameRebate, InFrame, LowConfidence, Manual, Roll }

/// The clear film base, in codes from 0 to 255.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FilmBase {
    pub sample: Rgb,
    pub source: BaseEvidence,
    pub confidence: f64,
    pub rejected_candidates: f64,
    /// A guard replaced what was found.
    pub clamped: bool,
}

/// Edits and callers of before 1.3 have a bare sample, without a confidence.
/// It counts as a sound estimate.
#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(untagged)]
enum KnownBase { Estimate(FilmBase), Sample(Rgb) }

fn film_base<'de, D: Deserializer<'de>>(value: D) -> Result<Option<FilmBase>, D::Error> {
    Ok(Option::<KnownBase>::deserialize(value)?.map(|known| match known {
        KnownBase::Estimate(estimate) => estimate,
        KnownBase::Sample(sample) => FilmBase { sample, source: BaseEvidence::OuterBorder, confidence: 1.0, rejected_candidates: 0.0, clamped: false },
    }))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SampleSource { Manual, Roll }

#[derive(Debug, Clone, Copy, PartialEq, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct BlackAndWhite { pub enabled: bool, pub red_mix: f64, pub green_mix: f64, pub blue_mix: f64, pub tone: f64 }

#[derive(Debug, Clone, Copy, PartialEq, Deserialize)]
#[serde(default)]
pub struct Sharpen { pub enabled: bool, pub radius: f64, pub amount: f64 }
impl Default for Sharpen { fn default() -> Self { Sharpen { enabled: false, radius: 1.0, amount: 50.0 } } }

#[derive(Debug, Clone, Copy, PartialEq, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct NoiseReduction { pub enabled: bool, pub luminance_strength: f64 }

/// The part of `ConversionSettings` that changes pixels. What is missing has
/// its default; geometry and dust are handled elsewhere.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    pub tone_enabled: bool,
    pub tone_range_enabled: bool,
    pub white_balance_enabled: bool,
    pub color_controls_enabled: bool,
    pub density_balance: Option<DensityBalance>,
    pub exposure: f64,
    pub contrast: f64,
    pub saturation: f64,
    pub shadow_recovery: f64,
    pub midtone_contrast: f64,
    pub flare_correction: f64,
    pub temperature: f64,
    pub tint: f64,
    pub red_balance: f64,
    pub green_balance: f64,
    pub blue_balance: f64,
    pub black_point: f64,
    pub white_point: f64,
    pub highlight_protection: f64,
    pub curves: Curves,
    pub film_base_sample: Option<Rgb>,
    pub film_base_sample_source: Option<SampleSource>,
    /// The colour space the sample was picked in.
    pub film_base_sample_profile_id: Option<ColorSpace>,
    pub residual_base_correction: bool,
    pub black_and_white: BlackAndWhite,
    pub sharpen: Sharpen,
    pub noise_reduction: NoiseReduction,
}

impl Default for Settings {
    fn default() -> Self {
        Settings {
            tone_enabled: true, tone_range_enabled: true, white_balance_enabled: true, color_controls_enabled: true,
            density_balance: None, exposure: 0.0, contrast: 10.0, saturation: 100.0, shadow_recovery: 0.0, midtone_contrast: 0.0,
            flare_correction: 50.0, temperature: 0.0, tint: 0.0, red_balance: 1.0, green_balance: 1.0, blue_balance: 1.0,
            black_point: 8.0, white_point: 245.0, highlight_protection: 20.0, curves: Curves::default(), film_base_sample: None,
            film_base_sample_source: None, film_base_sample_profile_id: None, residual_base_correction: true,
            black_and_white: BlackAndWhite::default(), sharpen: Sharpen::default(), noise_reduction: NoiseReduction::default(),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Film { #[default] Negative, Slide }

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Comparison { #[default] Processed, Original }

/// Calibration of a film stock on top of the settings.
#[derive(Debug, Clone, Copy, PartialEq, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct MaskTuning { pub highlight_protection_bias: f64, pub black_point_bias: f64 }

#[derive(Debug, Clone, Copy, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TonalCharacter { pub shadow_lift: f64, pub highlight_rolloff: f64, pub midtone_anchor: f64 }
impl Default for TonalCharacter { fn default() -> Self { TonalCharacter { shadow_lift: 0.0, highlight_rolloff: 0.5, midtone_anchor: 0.0 } } }

/// What a lab style changes of it.
#[derive(Debug, Clone, Copy, PartialEq, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct LabTone { pub shadow_lift: Option<f64>, pub highlight_rolloff: Option<f64>, pub midtone_anchor: Option<f64> }

/// The size of a `.cube` table and the values it covers. The table travels
/// apart from the recipe.
#[derive(Debug, Clone, Copy, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LutShape { pub size: usize, pub domain_min: Triple, pub domain_max: Triple }

/// Everything that decides how a scan is converted: `ConversionRecipe` in
/// `imagePipeline.ts`.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Recipe {
    pub settings: Settings,
    pub is_color: bool,
    pub comparison_mode: Comparison,
    pub mask_tuning: Option<MaskTuning>,
    pub color_matrix: Option<ColorMatrix>,
    pub tonal_character: Option<TonalCharacter>,
    pub lab_style_tone_curve: Option<Curve>,
    pub lab_style_channel_curves: Option<CurveSet>,
    pub lab_tonal_character_override: Option<LabTone>,
    pub lab_saturation_bias: f64,
    pub lab_temperature_bias: f64,
    /// Share of the converted picture that is nearly white.
    pub highlight_density_estimate: f64,
    pub input_profile_id: InputProfile,
    pub output_profile_id: ColorSpace,
    pub profile_id: Option<String>,
    pub film_type: Film,
    pub residual_base_offset: Option<Triple>,
    pub flare_floor: Option<Triple>,
    pub light_source_bias: Option<Triple>,
    #[serde(deserialize_with = "film_base")]
    pub estimated_film_base_sample: Option<FilmBase>,
    pub estimated_density_balance: Option<DensityBalance>,
    /// It does the inversion itself, and so replaces that whole stage.
    pub cube_lut: Option<LutShape>,
}

/// Where the film base of a conversion came from.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum BaseSource { ManualPicker, Roll, FrameRebate, AutoEstimatedBorder, AutoEstimatedInFrame, ConservativeFallback, None }

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(untagged)]
pub enum ScaleSource { Balance(BalanceSource), Neutral(NeutralScale) }
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum NeutralScale { Neutral }

/// How density above the film base becomes a positive, and on what evidence:
/// `DensityInversionParams` in `imagePipeline.ts`.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DensityInversion {
    pub enabled: bool,
    pub gamma: Triple,
    /// Density of clear film, in the colour space of the inversion.
    pub base_density: Triple,
    pub density_scale: Triple,
    pub base_sample_source: BaseSource,
    pub density_scale_source: ScaleSource,
    /// 1 for a picked base, 0 without any.
    pub base_confidence: f64,
    /// A conservative reference had to be used, or a measurement was refused.
    pub low_confidence: bool,
}

const NO_INVERSION: DensityInversion = DensityInversion {
    enabled: false, gamma: [1.0; 3], base_density: [0.0; 3], density_scale: [1.0; 3], base_sample_source: BaseSource::None,
    density_scale_source: ScaleSource::Neutral(NeutralScale::Neutral), base_confidence: 0.0, low_confidence: false,
};

/// What a conversion runs on. The table of a LUT comes on top.
#[derive(Debug, Clone)]
pub struct Resolved {
    pub parameters: [f64; PARAMETERS],
    /// Red, green and blue, one after the other.
    pub curves: Vec<f32>,
    pub spatial: Spatial,
    pub density: DensityInversion,
}

fn flare_corrected(value: f64, floor: f64, strength: f64) -> f64 { (value - floor * strength).max(0.0) }

/// Undoes the colour of the lamp. It acts on light, not on stored codes.
fn light_corrected(value: f64, bias: f64, transfer: Transfer) -> f64 {
    if bias == 1.0 { value.clamp(0.0, 1.0) } else { transfer.encode(transfer.decode(value) / bias.max(0.05)) }
}

pub(crate) fn density_of(code: f64, transfer: Transfer) -> f64 { -log10(transfer.decode(code).clamp(DENSITY_EPSILON, 1.0)) }

/// The balance to convert with. One measured on this scan beats a stock preset,
/// also one carried in the settings, but never what the user set themselves.
pub(crate) fn choose_balance(is_color: bool, profile_id: Option<&str>, measured: Option<DensityBalance>, explicit: Option<DensityBalance>) -> DensityBalance {
    if !is_color { return DensityBalance::neutral(BalanceSource::FilmStockPreset); }
    let camera = measured.filter(|balance| balance.source == BalanceSource::CameraMeasured);
    if let Some(explicit) = explicit {
        let usable = explicit.scales().iter().all(|scale| scale.is_finite() && *scale > 0.0);
        if usable && !(camera.is_some() && explicit.source == BalanceSource::FilmStockPreset) { return explicit; }
    }
    if let Some(camera) = camera { return camera; }
    if let Some(stock) = profile_id.and_then(|id| DENSITY.stock_balance.get(id)) {
        return DensityBalance { scale_r: stock.scale_r, scale_g: stock.scale_g, scale_b: stock.scale_b, ..DensityBalance::neutral(BalanceSource::FilmStockPreset) };
    }
    // Without either there is no evidence to tilt the channels.
    measured.unwrap_or(DensityBalance::neutral(BalanceSource::AutoHistogram))
}

fn curve_value(points: &[CurvePoint], x: f64) -> f64 {
    let (Some(first), Some(last)) = (points.first(), points.last()) else { return x };
    for pair in points.windows(2) {
        if x >= pair[0].x && x <= pair[1].x {
            let span = pair[1].x - pair[0].x;
            let t = (x - pair[0].x) / if span == 0.0 { 1.0 } else { span };
            return pair[0].y + t * (pair[1].y - pair[0].y);
        }
    }
    if points.len() > 1 && x < first.x { first.y } else { last.y }
}

fn on_curve(points: Option<&Curve>, value: f64) -> f64 {
    let value = value.clamp(0.0, 1.0);
    points.map_or(value, |points| (curve_value(points, value * 255.0) / 255.0).clamp(0.0, 1.0))
}

/// A gain per channel that keeps the brightness of a neutral. A positive
/// temperature warms, a positive tint adds green.
fn white_balance_gains(temperature: f64, tint: f64) -> Triple {
    let temperature = temperature.clamp(-2.0 * SLIDER_LIMIT, 2.0 * SLIDER_LIMIT) / WHITE_BALANCE_UNITS_PER_STOP;
    let tint = tint.clamp(-SLIDER_LIMIT, SLIDER_LIMIT) / WHITE_BALANCE_UNITS_PER_STOP;
    let gains = [pow(2.0, temperature), pow(2.0, tint), pow(2.0, -temperature)];
    let luminance = 0.2126 * gains[0] + 0.7152 * gains[1] + 0.0722 * gains[2];
    gains.map(|gain| gain / luminance)
}

impl Settings {
    /// As a conversion applies them. A group that is switched off counts as
    /// neutral. The film stock's own calibration stays: only what the user
    /// changed is taken away.
    fn effective(&self, tuning: Option<MaskTuning>) -> Settings {
        let mut next = self.clone();
        if !self.tone_enabled {
            next.exposure = 0.0; next.contrast = 0.0; next.highlight_protection = 0.0; next.shadow_recovery = 0.0; next.midtone_contrast = 0.0;
        }
        if !self.tone_range_enabled { next.black_point = 0.0; next.white_point = 255.0; }
        if !self.white_balance_enabled { next.temperature = 0.0; next.tint = 0.0; }
        if !self.color_controls_enabled { next.saturation = 100.0; next.red_balance = 1.0; next.green_balance = 1.0; next.blue_balance = 1.0; }
        if let Some(tuning) = tuning {
            next.highlight_protection = (next.highlight_protection + tuning.highlight_protection_bias * 100.0).clamp(0.0, 100.0);
            next.black_point = (next.black_point + tuning.black_point_bias * 100.0).clamp(0.0, 80.0);
        }
        next
    }
}

impl Recipe {
    /// Display P3 negatives stay in their own primaries until they are inverted:
    /// taking an orange mask to sRGB first can make blue negative and clip it
    /// for good. Slides and LUTs keep their order.
    pub fn inversion_space(&self) -> ColorSpace {
        if self.input_profile_id.is(ColorSpace::DisplayP3) && self.film_type == Film::Negative && self.is_color && self.cube_lut.is_none() { ColorSpace::DisplayP3 }
        else { self.output_profile_id }
    }

    pub fn density_inversion(&self) -> DensityInversion {
        if self.film_type != Film::Negative { return NO_INVERSION; }
        let settings = &self.settings;
        let space = self.inversion_space();
        let transfer = space.transfer();
        let bias = self.light_source_bias.unwrap_or([1.0; 3]);
        let floor = self.flare_floor.unwrap_or([0.0; 3]).map(|v| v / 255.0);
        let strength = settings.flare_correction / 100.0;
        // The base takes the same way as the pixels, so that it lands at zero.
        let corrected = |sample: Triple| -> Triple {
            std::array::from_fn(|c| light_corrected(flare_corrected(sample[c] / 255.0, floor[c], strength), bias[c], transfer))
        };
        let densities = |sample: Triple| corrected(sample).map(|v| density_of(v, transfer));
        let converted = |sample: Rgb, from: &InputProfile| from.convert(sample.codes().map(|v| v / 255.0), space).map(|v| (v * 255.0).clamp(1.0, 255.0));

        // A picture made grey by the black-and-white mix counts too: otherwise
        // such a scan would miss every safety below.
        let monochrome = !self.is_color || settings.black_and_white.enabled;
        let estimate = self.estimated_film_base_sample.map(|estimate| (converted(estimate.sample, &self.input_profile_id), estimate));
        let manual = settings.film_base_sample.map(|sample| match settings.film_base_sample_profile_id {
            Some(picked_in) => converted(sample, &picked_in.into()),
            None => sample.codes(),
        });
        let mut base_density = manual.or(estimate.map(|(sample, _)| sample)).map_or([0.0; 3], densities);

        let confidence = &DENSITY.film_base_confidence;
        let used_estimate = estimate.filter(|_| manual.is_none());
        if let Some((sample, estimate)) = used_estimate.filter(|_| monochrome) {
            // Black-and-white film has no mask, so a colour of its base comes from
            // the lamp or the camera. An uncertain base counts as grey, a
            // certain one goes halfway. A base the user picked stays as it is.
            let c = corrected(sample);
            let grey = density_of((255.0 * (0.299 * c[0] + 0.587 * c[1] + 0.114 * c[2]) / 255.0).max(0.0), transfer);
            base_density = if estimate.confidence < confidence.accept { [grey; 3] } else { base_density.map(|v| v * 0.5 + grey * 0.5) };
        }

        let has_scales = self.is_color && !monochrome;
        let balance = choose_balance(has_scales, self.profile_id.as_deref(), self.estimated_density_balance, settings.density_balance);
        if let (BalanceSource::CameraMeasured, Some((sample, _))) = (balance.source, estimate) {
            // The thin end is lined up by moving where density zero is:
            // (D - base) * scale + offset == (D - (base - offset / scale)) * scale.
            // Offsets belong to the estimated base, so a picked one needs others.
            let measured_on = manual.map(|_| densities(sample));
            let green = base_density[1];
            for (c, offset, most) in [(0, balance.offset_r, MAX_OFFSET_RED), (2, balance.offset_b, MAX_OFFSET_BLUE)] {
                let Some(mut offset) = offset.filter(|offset| offset.is_finite()) else { continue };
                let scale = balance.scales()[c];
                if let Some(known) = measured_on { offset += scale * (base_density[c] - known[c]) - (green - known[1]); }
                base_density[c] -= offset.clamp(-most, most) / scale.max(DENSITY_EPSILON);
            }
        }

        let (base_sample_source, base_confidence, unsure) = match (manual, used_estimate) {
            (Some(_), _) if settings.film_base_sample_source == Some(SampleSource::Roll) => (BaseSource::Roll, 1.0, false),
            (Some(_), _) => (BaseSource::ManualPicker, 1.0, false),
            (None, Some((_, estimate))) => {
                let refused = estimate.source == BaseEvidence::LowConfidence;
                // Too weak to trust, but still bright, so it is kept as the
                // reference that does the least harm.
                let source = if refused || estimate.confidence < confidence.reject { BaseSource::ConservativeFallback } else {
                    match estimate.source {
                        BaseEvidence::Roll => BaseSource::Roll,
                        BaseEvidence::FrameRebate => BaseSource::FrameRebate,
                        BaseEvidence::InFrame => BaseSource::AutoEstimatedInFrame,
                        BaseEvidence::Manual => BaseSource::ManualPicker,
                        BaseEvidence::OuterBorder | BaseEvidence::LowConfidence => BaseSource::AutoEstimatedBorder,
                    }
                };
                (source, estimate.confidence, refused || estimate.confidence < confidence.accept)
            }
            (None, None) => (BaseSource::None, 0.0, false),
        };
        DensityInversion {
            enabled: true,
            gamma: [DENSITY.positive_gamma; 3],
            base_density,
            density_scale: balance.scales(),
            base_sample_source,
            density_scale_source: if has_scales { ScaleSource::Balance(balance.source) } else { ScaleSource::Neutral(NeutralScale::Neutral) },
            base_confidence,
            low_confidence: unsure || (has_scales && balance.source == BalanceSource::ClampRejected),
        }
    }

    /// Lab and user curves in one table per channel. Only the final picture is
    /// rounded: rounding between two steep curves would change the look.
    fn curve_tables(&self) -> Vec<f32> {
        let curves = &self.settings.curves;
        let lab = self.lab_style_channel_curves.clone().unwrap_or_default();
        let master: Vec<f64> = (0..CURVE_TABLE_SIZE).map(|i| {
            on_curve(Some(&curves.rgb), on_curve(self.lab_style_tone_curve.as_ref(), i as f64 / (CURVE_TABLE_SIZE - 1) as f64))
        }).collect();
        [(&curves.red, &lab.r), (&curves.green, &lab.g), (&curves.blue, &lab.b)].into_iter()
            .flat_map(|(curve, lab)| master.iter().map(move |value| on_curve(Some(curve), on_curve(lab.as_ref(), *value)) as f32))
            .collect()
    }

    pub fn resolve(&self) -> Resolved {
        let s = self.settings.effective(self.mask_tuning);
        let lab = self.lab_tonal_character_override.unwrap_or_default();
        let film = self.tonal_character.unwrap_or_default();
        let space = self.inversion_space();
        let density = self.density_inversion();
        // Exposure alone on a grey picture.
        let exposure = pow(2.0, s.exposure / EXPOSURE_UNITS_PER_STOP);
        let gains = if !self.is_color || s.black_and_white.enabled { [exposure; 3] }
            else { white_balance_gains(s.temperature + self.lab_temperature_bias, s.tint).map(|gain| gain * exposure) };
        let contrast = s.contrast.clamp(-255.0, 258.0);
        let base = s.film_base_sample.map_or([1.0; 3], |sample| sample.codes().map(|v| (v / 255.0).clamp(1.0 / 255.0, 1.0)));
        let lut = self.cube_lut.unwrap_or(LutShape { size: 0, domain_min: [0.0; 3], domain_max: [1.0; 3] });
        let flag = |on: bool| if on { 1.0 } else { 0.0 };

        // The layout of `Uniforms` in tiledRender.wgsl, in groups of four.
        let mut p = [0.0; PARAMETERS];
        p[..8].copy_from_slice(&[
            flag(self.comparison_mode == Comparison::Processed), flag(self.is_color), flag(s.black_and_white.enabled), flag(self.film_type == Film::Slide),
            flag(space != self.output_profile_id),
            ((259.0 * (contrast + 255.0)) / (255.0 * (259.0 - contrast).max(1.0))).clamp(0.05, 20.0),
            ((s.saturation + self.lab_saturation_bias) / 100.0).clamp(0.0, 2.0),
            gains[1],
        ]);
        p[8..11].copy_from_slice(&base);
        p[11] = flag(density.enabled);
        p[12..15].copy_from_slice(&[s.red_balance, s.green_balance, s.blue_balance]);
        p[16..31].copy_from_slice(&[
            gains[0], gains[2], s.black_point / 255.0, s.white_point / 255.0,
            s.highlight_protection, lab.shadow_lift.unwrap_or(film.shadow_lift), lab.midtone_anchor.unwrap_or(film.midtone_anchor),
            lab.highlight_rolloff.unwrap_or(film.highlight_rolloff),
            s.black_and_white.red_mix / 100.0, s.black_and_white.green_mix / 100.0, s.black_and_white.blue_mix / 100.0, s.black_and_white.tone / 100.0,
            s.shadow_recovery / 100.0, s.midtone_contrast / 100.0, self.highlight_density_estimate.clamp(0.0, 1.0),
        ]);
        p[32..35].copy_from_slice(&self.flare_floor.unwrap_or([0.0; 3]).map(|v| v / 255.0));
        p[35] = s.flare_correction / 100.0;
        let identity = [1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0];
        for (start, matrix) in [(36, self.color_matrix.unwrap_or(identity)), (52, self.input_profile_id.matrix_to(self.output_profile_id))] {
            for row in 0..3 { p[start + row * 4..][..3].copy_from_slice(&matrix[row * 3..][..3]); }
        }
        p[48] = flag(self.color_matrix.is_some());
        p[49] = self.input_profile_id.transfer().mode();
        p[50] = self.output_profile_id.transfer().mode();
        for (start, values) in [
            (64, self.light_source_bias.unwrap_or([1.0; 3])), (68, self.residual_base_offset.unwrap_or([0.0; 3])),
            (72, density.gamma), (76, density.base_density), (80, density.density_scale), (85, lut.domain_min), (88, lut.domain_max),
        ] { p[start..start + 3].copy_from_slice(&values); }
        p[84] = lut.size as f64;
        p[92] = flag(!self.input_profile_id.is(self.output_profile_id));

        Resolved {
            parameters: p,
            curves: self.curve_tables(),
            spatial: if self.comparison_mode == Comparison::Original { Spatial::default() } else { Spatial {
                noise_reduction: if s.noise_reduction.enabled { s.noise_reduction.luminance_strength.max(0.0) } else { 0.0 },
                sharpen_radius: s.sharpen.radius,
                sharpen_amount: if s.sharpen.enabled { s.sharpen.amount.max(0.0) } else { 0.0 },
            } },
            density,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn recipe(json: &str) -> Recipe { serde_json::from_str(json).unwrap() }

    #[test]
    fn a_missing_choice_has_its_default_and_strangers_are_ignored() {
        let resolved = recipe(r#"{"isColor":true,"settings":{"contrast":0,"crop":{"x":0},"somethingNew":[1]}}"#).resolve();
        let p = resolved.parameters;
        assert_eq!((p[0], p[1], p[5], p[6], p[7]), (1.0, 1.0, 1.0, 1.0, 1.0));
        assert_eq!((p[18] * 255.0, p[19] * 255.0), (8.0, 245.0));
        assert_eq!(resolved.density.base_sample_source, BaseSource::None);
        assert_eq!(resolved.spatial.reach(), 0);
        assert_eq!((resolved.curves[0], resolved.curves[CURVE_TABLE_SIZE - 1]), (0.0, 1.0));
    }

    #[test]
    fn what_was_measured_beats_a_stock_but_not_the_user() {
        let choose = |extra: &str| recipe(&format!(
            r#"{{"isColor":true,"profileId":"portra-400","estimatedDensityBalance":{{"scaleR":1.4,"scaleG":1,"scaleB":0.8,"source":"camera-measured"}}{extra}}}"#
        )).density_inversion().density_scale;
        assert_eq!(choose(""), [1.4, 1.0, 0.8]);
        assert_eq!(choose(r#","settings":{"densityBalance":{"scaleR":1,"scaleG":1,"scaleB":0.62,"source":"film-stock-preset"}}"#), [1.4, 1.0, 0.8]);
        assert_eq!(choose(r#","settings":{"densityBalance":{"scaleR":1.1,"scaleG":1,"scaleB":0.7,"source":"manual"}}"#), [1.1, 1.0, 0.7]);
        assert_eq!(choose(r#","settings":{"densityBalance":{"scaleG":1,"scaleB":0.7,"source":"manual"}}"#), [1.4, 1.0, 0.8]);
    }

    #[test]
    fn curves_hold_their_ends_and_survive_double_points() {
        let points = [(20.0, 40.0), (100.0, 100.0), (100.0, 120.0), (200.0, 180.0)].map(|(x, y)| CurvePoint { x, y });
        assert_eq!([0.0, 60.0, 100.0, 150.0, 255.0].map(|x| curve_value(&points, x)), [40.0, 70.0, 100.0, 150.0, 180.0]);
        assert_eq!((curve_value(&[], 7.0), curve_value(&points[..1], 7.0)), (7.0, 40.0));
    }
}
