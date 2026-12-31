//! What is known about films and labs, from the files in `data/`. The interface
//! reads the same files, in `src/constants.ts`.

use std::collections::HashMap;
use std::sync::LazyLock;

use serde::Deserialize;

use crate::recipe::{ColorMatrix, Curve, CurveSet, Film, LabTone, MaskTuning, Settings, TonalCharacter, Triple};

/// Contrast of the red and blue dye layers against green.
#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StockBalance { pub scale_r: f64, pub scale_g: f64, pub scale_b: f64 }

/// Confidence gates for the clear film base.
#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BaseConfidence { pub accept: f64, pub reject: f64, pub max_crushed_fraction: f64 }

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Density {
    pub positive_gamma: f64,
    pub film_base_confidence: BaseConfidence,
    pub stock_balance: HashMap<String, StockBalance>,
}

pub(crate) static DENSITY: LazyLock<Density> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../data/film-density.json")).expect("the film density file is part of the program")
});

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FilmKind { Color, Bw }

/// A film stock. Ids are stored in presets and edits.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FilmProfile {
    pub id: String,
    pub name: String,
    #[serde(rename = "type")]
    pub kind: FilmKind,
    #[serde(default)]
    pub film_type: Film,
    pub default_settings: Settings,
    pub mask_tuning: Option<MaskTuning>,
    pub color_matrix: Option<ColorMatrix>,
    pub tonal_character: Option<TonalCharacter>,
}

/// The look of a lab scanner.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LabStyle {
    pub id: String,
    pub name: String,
    pub tone_curve: Curve,
    pub channel_curves: Option<CurveSet>,
    pub tonal_character_override: Option<LabTone>,
    pub saturation_bias: f64,
    pub temperature_bias: f64,
    /// Instead of the curves above on a black-and-white picture.
    pub black_and_white_tone_curve: Option<Curve>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Films {
    pub version: u32,
    pub default_settings: Settings,
    pub profiles: Vec<FilmProfile>,
    pub lab_styles: Vec<LabStyle>,
    /// As they were in 1.3, for the edits made with them.
    pub legacy_lab_styles: Vec<LabStyle>,
}

pub fn films() -> &'static Films {
    static FILMS: LazyLock<Films> = LazyLock::new(|| {
        serde_json::from_str(include_str!("../data/film-profiles.json")).expect("the film profile file is part of the program")
    });
    &FILMS
}

/// A lamp or panel a film was scanned on.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LightSource { pub id: String, pub name: String, pub spectral_bias: Triple }

pub fn light_sources() -> &'static [LightSource] {
    static SOURCES: LazyLock<Vec<LightSource>> = LazyLock::new(|| {
        serde_json::from_str(include_str!("../data/light-sources.json")).expect("the light source file is part of the program")
    });
    &SOURCES
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_files_can_be_read_and_agree_with_the_defaults() {
        let films = films();
        assert_eq!(films.version, 1);
        assert_eq!(films.default_settings, Settings::default());
        assert_eq!((films.lab_styles.len(), films.legacy_lab_styles.len()), (5, 4));
        let portra = films.profiles.iter().find(|profile| profile.id == "portra-400").unwrap();
        assert_eq!(portra.color_matrix.unwrap()[0], 1.15);
        assert_eq!(portra.default_settings.white_point, Settings::default().white_point);
        assert_eq!((light_sources().len(), light_sources()[0].spectral_bias), (10, [1.0; 3]));
        for id in DENSITY.stock_balance.keys() {
            assert!(films.profiles.iter().any(|profile| profile.id == *id && profile.kind == FilmKind::Color), "{id}");
        }
    }
}
