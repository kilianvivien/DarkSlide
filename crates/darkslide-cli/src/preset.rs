//! A look by name: one of the app's films, or a `.darkslide` file saved from it.

use std::path::Path;

use darkslide_core::develop::Look;
use darkslide_core::films::{films, light_sources, FilmProfile};
use darkslide_core::measure::StartupTone;
use darkslide_core::recipe::LutShape;
use serde::Deserialize;

use crate::error::Error;

/// The film a scan opens with when nothing is chosen.
pub const DEFAULT_FILM: &str = "generic-color";
/// As `CUBE_LUT_MIN_SIZE` and `CUBE_LUT_MAX_SIZE` in `cubeLut.ts`.
const LUT_SIZES: std::ops::RangeInclusive<usize> = 2..=129;

/// What a preset has besides its film.
#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct Extras {
    lab_style_id: Option<String>,
    light_source_id: Option<String>,
    lut: Option<StoredLut>,
    default_settings: Fitted,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct Fitted { fitted_tone: Option<StartupTone> }

#[derive(Deserialize)]
struct StoredLut { #[serde(flatten)] shape: LutShape, encoding: String, offset: f64, scale: f64, data: String }

fn from_base64(text: &str) -> Option<Vec<u8>> {
    let text = text.trim_end_matches('=');
    let mut bytes = Vec::with_capacity(text.len() * 3 / 4);
    let (mut held, mut bits) = (0u32, 0);
    for letter in text.bytes() {
        let value = match letter { b'A'..=b'Z' => letter - b'A', b'a'..=b'z' => letter - b'a' + 26, b'0'..=b'9' => letter - b'0' + 52, b'+' => 62, b'/' => 63, _ => return None };
        held = (held << 6 | value as u32) & 0xffff;
        bits += 6;
        if bits >= 8 { bits -= 8; bytes.push((held >> bits) as u8); }
    }
    Some(bytes)
}

impl StoredLut {
    fn read(self) -> Option<(LutShape, Vec<f32>)> {
        let LutShape { size, domain_min, domain_max } = self.shape;
        let sound = LUT_SIZES.contains(&size) && self.encoding == "uint16-base64" && self.scale > 0.0 && self.scale.is_finite() && self.offset.is_finite()
            && domain_min.iter().zip(&domain_max).all(|(min, max)| max > min);
        let bytes = from_base64(&self.data).filter(|bytes| sound && bytes.len() == size * size * size * 6)?;
        let value = |pair: &[u8]| (u16::from_le_bytes([pair[0], pair[1]]) as f64 / 65535.0 * self.scale + self.offset) as f32;
        Some((self.shape, bytes.chunks_exact(2).map(value).collect()))
    }
}

/// `name` is the id of a film or the path of a `.darkslide` file.
pub fn load(name: &str) -> Result<Look, Error> {
    if let Some(film) = films().profiles.iter().find(|film| film.id == name) { return Ok(Look::built_in(film)); }
    let path = Path::new(name);
    if path.extension().is_none() && !path.exists() {
        return Err(Error::Usage(format!("There is no film called “{name}”. `darkslide films` lists them; a saved preset needs its file, ending in .darkslide.")));
    }
    let text = std::fs::read_to_string(path).map_err(|error| Error::File(format!("The preset {name} cannot be read: {error}")))?;
    parse(&text).map_err(|why| Error::Unsupported(format!("{name} is not a preset this version can read: {why}")))
}

fn parse(text: &str) -> Result<Look, String> {
    let mut file: serde_json::Value = serde_json::from_str(text).map_err(|error| error.to_string())?;
    if file.get("presets").is_some() { return Err("it is a backup of several presets. Export the one you want from the app.".into()); }
    let profile = file.get_mut("profile").map(serde_json::Value::take).ok_or("it holds no preset.")?;
    let extras = Extras::deserialize(&profile).map_err(|error| error.to_string())?;
    let film: FilmProfile = serde_json::from_value(profile).map_err(|error| error.to_string())?;
    let lab_style = extras.lab_style_id.map(|id| {
        films().lab_styles.iter().chain(&films().legacy_lab_styles).find(|style| style.id == id).cloned().ok_or(format!("its lab style “{id}” is unknown."))
    }).transpose()?;
    let light_source_bias = extras.light_source_id.map(|id| {
        light_sources().iter().find(|source| source.id == id).map(|source| source.spectral_bias).ok_or(format!("its light source “{id}” is unknown."))
    }).transpose()?.unwrap_or([1.0; 3]);
    let lut = extras.lut.map(|lut| lut.read().ok_or("its LUT is damaged.")).transpose()?;
    let built_in = films().profiles.iter().any(|known| known.id == film.id);
    Ok(Look { film, built_in, fitted_tone: extras.default_settings.fitted_tone, lab_style, light_source_bias, lut })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_saved_preset_keeps_its_film_lab_lamp_and_lut() {
        let codes: Vec<u8> = (0..24u16).flat_map(|index| if index % 2 == 0 { [0, 0] } else { [255, 255] }).collect();
        assert_eq!(from_base64("AAD//w=="), Some(codes[..4].to_vec()));
        let preset = serde_json::json!({ "darkslideVersion": "1.0.0", "profile": {
            "id": "mine", "version": 1, "name": "Mine", "type": "color", "description": "", "isCustom": true,
            "defaultSettings": { "exposure": 12, "fittedTone": { "exposure": 0, "blackPoint": 0 }, "crop": { "x": 0 } },
            "labStyleId": "lab-noritsu-2", "lightSourceId": "cs-lite-cool",
            "lut": { "size": 2, "domainMin": [0, 0, 0], "domainMax": [1, 1, 1], "encoding": "uint16-base64", "offset": 0, "scale": 1, "data": "AAD//wAA//8AAP//AAD//wAA//8AAP//AAD//wAA//8AAP//AAD//wAA//8AAP//" },
        } });
        let look = parse(&preset.to_string()).unwrap();
        assert_eq!((look.film.default_settings.exposure, look.built_in, look.fitted_tone), (12.0, false, Some(StartupTone::default())));
        assert_eq!((look.lab_style.unwrap().id.as_str(), look.light_source_bias), ("lab-noritsu-2", [0.82, 0.87, 1.0]));
        assert_eq!(look.lut.unwrap().1[..4], [0.0, 1.0, 0.0, 1.0]);
    }

    #[test]
    fn what_is_not_a_preset_is_refused() {
        for text in ["", "{}", r#"{"presets":[]}"#, r#"{"profile":{"id":"x"}}"#] { assert!(parse(text).is_err(), "{text}"); }
        assert_eq!(load("no-such-film").unwrap_err().exit_code(), 2);
        assert_eq!(load("missing.darkslide").unwrap_err().exit_code(), 1);
    }
}
