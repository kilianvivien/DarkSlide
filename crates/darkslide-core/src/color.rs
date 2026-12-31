//! Colour spaces: how each one stores light, and the way from one to another.
//! These values must stay those of `colorProfiles.ts`, which reads and writes
//! ICC profiles, and of `tiledRender.wgsl`.

use serde::{Deserialize, Serialize};

use crate::math::pow;

pub(crate) type Matrix = [f64; 9];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ColorSpace { #[default] Srgb, DisplayP3, AdobeRgb, Linear }

/// How the stored values follow the light.
#[derive(Debug, Clone, Copy, PartialEq, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum Transfer { Srgb, Gamma { gamma: f64 } }

/// Of a scan: one of ours, or read from the ICC profile in the file.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(untagged)]
pub enum InputProfile {
    Known(ColorSpace),
    #[serde(rename_all = "camelCase")]
    Parsed { to_xyz_d65: Matrix, trc: Transfer },
}

impl Default for InputProfile { fn default() -> Self { Self::Known(ColorSpace::Srgb) } }
impl From<ColorSpace> for InputProfile { fn from(space: ColorSpace) -> Self { Self::Known(space) } }

const SRGB_TO_XYZ: Matrix = [0.4124564, 0.3575761, 0.1804375, 0.2126729, 0.7151522, 0.0721750, 0.0193339, 0.1191920, 0.9503041];
const XYZ_TO_SRGB: Matrix = [3.2404542, -1.5371385, -0.4985314, -0.9692660, 1.8760108, 0.0415560, 0.0556434, -0.2040259, 1.0572252];

impl ColorSpace {
    pub(crate) fn transfer(self) -> Transfer {
        match self {
            Self::Srgb | Self::DisplayP3 => Transfer::Srgb,
            Self::AdobeRgb => Transfer::Gamma { gamma: 2.19921875 },
            Self::Linear => Transfer::Gamma { gamma: 1.0 },
        }
    }
    /// Light to XYZ under D65.
    pub fn to_xyz(self) -> [f64; 9] {
        match self {
            Self::Srgb | Self::Linear => SRGB_TO_XYZ,
            Self::DisplayP3 => [0.48657095, 0.26566769, 0.19821729, 0.22897456, 0.69173852, 0.07928691, 0.0, 0.04511338, 1.04394437],
            Self::AdobeRgb => [0.5767309, 0.1855540, 0.1881852, 0.2973769, 0.6273491, 0.0752741, 0.0270343, 0.0706872, 0.9911085],
        }
    }
    fn from_xyz(self) -> Matrix {
        match self {
            Self::Srgb | Self::Linear => XYZ_TO_SRGB,
            Self::DisplayP3 => [2.49349691, -0.93138362, -0.40271078, -0.82948897, 1.76266406, 0.02362469, 0.03584583, -0.07617239, 0.95688452],
            Self::AdobeRgb => [2.0413690, -0.5649464, -0.3446944, -0.9692660, 1.8760108, 0.0415560, 0.0134474, -0.1183897, 1.0154096],
        }
    }
}

impl InputProfile {
    pub(crate) fn transfer(&self) -> Transfer {
        match self { Self::Known(space) => space.transfer(), Self::Parsed { trc, .. } => *trc }
    }
    pub(crate) fn is(&self, space: ColorSpace) -> bool { *self == Self::Known(space) }
    /// Light in this space to light in another.
    pub(crate) fn matrix_to(&self, space: ColorSpace) -> Matrix {
        if self.is(space) { return [1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0]; }
        let (left, right) = (space.from_xyz(), match self { Self::Known(from) => from.to_xyz(), Self::Parsed { to_xyz_d65, .. } => *to_xyz_d65 });
        std::array::from_fn(|i| {
            let (row, column) = (i / 3 * 3, i % 3);
            left[row] * right[column] + left[row + 1] * right[3 + column] + left[row + 2] * right[6 + column]
        })
    }
    pub(crate) fn convert(&self, color: [f64; 3], space: ColorSpace) -> [f64; 3] {
        if self.is(space) { return color.map(|v| v.clamp(0.0, 1.0)); }
        let light = color.map(|v| self.transfer().decode(v));
        let m = self.matrix_to(space);
        std::array::from_fn(|row| space.transfer().encode(m[row * 3] * light[0] + m[row * 3 + 1] * light[1] + m[row * 3 + 2] * light[2]).clamp(0.0, 1.0))
    }
}

impl Transfer {
    /// As the conversion and the shader take it: 0 for sRGB, or the gamma.
    pub(crate) fn mode(self) -> f64 { match self { Self::Srgb => 0.0, Self::Gamma { gamma } => gamma } }
    /// A stored value to light.
    pub fn decode(self, value: f64) -> f64 {
        let v = value.clamp(0.0, 1.0);
        match self {
            Self::Gamma { gamma } => pow(v, gamma),
            Self::Srgb if v <= 0.04045 => v / 12.92,
            Self::Srgb => pow((v + 0.055) / 1.055, 2.4),
        }
    }
    pub(crate) fn encode(self, value: f64) -> f64 {
        let v = value.clamp(0.0, 1.0);
        match self {
            Self::Gamma { gamma } => pow(v, 1.0 / gamma),
            Self::Srgb if v <= 0.0031308 => v * 12.92,
            Self::Srgb => 1.055 * pow(v, 1.0 / 2.4) - 0.055,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn white_stays_white_and_codes_come_back() {
        for from in [ColorSpace::Srgb, ColorSpace::DisplayP3, ColorSpace::AdobeRgb, ColorSpace::Linear] {
            for to in [ColorSpace::Srgb, ColorSpace::DisplayP3, ColorSpace::AdobeRgb, ColorSpace::Linear] {
                for v in InputProfile::from(from).convert([1.0; 3], to) { assert!((v - 1.0).abs() < 2e-3, "{from:?} {to:?} {v}"); }
            }
            for i in 0..=20 {
                let v = i as f64 / 20.0;
                assert!((from.transfer().encode(from.transfer().decode(v)) - v).abs() < 1e-6);
            }
        }
    }
}
