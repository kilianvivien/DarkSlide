//! Which colour space an ICC profile describes: by name first, then by its
//! matrix and curves. The same rules as `parseInputIccProfile` in
//! `src/utils/colorProfiles.ts`; the tolerances must stay equal.

use darkslide_core::recipe::ColorMatrix as Matrix;
use darkslide_core::{ColorSpace, InputProfile, Transfer};

const CURVE_SAMPLES: usize = 64;
const CURVE_TOLERANCE: f64 = 1.5 / 255.0;
const MATRIX_TOLERANCE: f64 = 0.02;
const GAMMA_TOLERANCE: f64 = 0.03;
const ADOBE_GAMMA: f64 = 2.19921875;
const D50: [f64; 3] = [0.9642, 1.0, 0.8249];
const D65: [f64; 3] = [0.95047, 1.0, 1.08883];
const BRADFORD: Matrix = [0.8951, 0.2664, -0.1614, -0.7502, 1.7135, 0.0367, 0.0389, -0.0685, 1.0296];
const BRADFORD_INVERSE: Matrix = [0.9869929, -0.1470543, 0.1599627, 0.4323053, 0.5183603, 0.0492912, -0.0085287, 0.0400428, 0.9684867];

fn product(a: &Matrix, b: &Matrix) -> Matrix {
    std::array::from_fn(|i| (0..3).map(|k| a[i / 3 * 3 + k] * b[k * 3 + i % 3]).sum())
}

fn long(bytes: &[u8], at: usize) -> Option<u32> { Some(u32::from_be_bytes(bytes.get(at..at.checked_add(4)?)?.try_into().ok()?)) }
fn short(bytes: &[u8], at: usize) -> Option<u16> { Some(u16::from_be_bytes(bytes.get(at..at.checked_add(2)?)?.try_into().ok()?)) }
fn fixed(bytes: &[u8], at: usize) -> Option<f64> { Some(long(bytes, at)? as i32 as f64 / 65536.0) }

fn tag<'a>(icc: &'a [u8], name: &[u8; 4]) -> Option<&'a [u8]> {
    if icc.get(36..40)? != b"acsp" { return None; }
    let count = long(icc, 128)? as usize;
    if count == 0 || count > 128 { return None; }
    let entry = (0..count).map(|index| 132 + index * 12).find(|at| icc.get(*at..at + 4) == Some(name))?;
    let at = long(icc, entry + 4)? as usize;
    icc.get(at..at.checked_add(long(icc, entry + 8)? as usize)?)
}

fn named(icc: &[u8]) -> Option<ColorSpace> {
    // Names are also stored as UTF-16, so gaps do not count.
    let compact: Vec<u8> = icc.iter().filter(|byte| byte.is_ascii_alphanumeric()).map(u8::to_ascii_lowercase).collect();
    let has = |name: &str| compact.windows(name.len()).any(|part| part == name.as_bytes());
    if has("displayp3") || has("dcip3") { Some(ColorSpace::DisplayP3) }
    else if has("adobergb") { Some(ColorSpace::AdobeRgb) }
    else if has("srgb") || has("iec6196621") { Some(ColorSpace::Srgb) }
    else { None }
}

fn colorant(tag: &[u8]) -> Option<[f64; 3]> {
    if tag.get(..4)? != b"XYZ " { return None; }
    Some([fixed(tag, 8)?, fixed(tag, 12)?, fixed(tag, 16)?])
}

/// A tone curve at `CURVE_SAMPLES` + 1 even steps.
fn curve(tag: &[u8]) -> Option<Vec<f64>> {
    let at = |curve: &dyn Fn(f64) -> f64| (0..=CURVE_SAMPLES).map(|index| curve(index as f64 / CURVE_SAMPLES as f64)).collect();
    match tag.get(..4)? {
        b"curv" => match long(tag, 8)? as usize {
            0 => Some(at(&|x| x)),
            1 => {
                let gamma = short(tag, 12).filter(|raw| *raw != 0)? as f64 / 256.0;
                Some(at(&|x| x.powf(gamma)))
            }
            count => {
                let table: Vec<f64> = tag.get(12..12usize.checked_add(count.checked_mul(2)?)?)?.chunks_exact(2).map(|pair| u16::from_be_bytes([pair[0], pair[1]]) as f64 / 65535.0).collect();
                Some(at(&|x| {
                    let position = x * (count - 1) as f64;
                    let lower = position as usize;
                    table[lower] + (table[(lower + 1).min(count - 1)] - table[lower]) * (position - lower as f64)
                }))
            }
        },
        b"para" => {
            let kind = short(tag, 8)?;
            let count = *[1, 3, 4, 5, 7].get(kind as usize)?;
            let mut p = [0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 0.0];
            for (index, value) in p.iter_mut().enumerate().take(count) { *value = fixed(tag, 12 + index * 4)?; }
            let [g, a, b, c, d, e, f] = p;
            let power = |x: f64| if a * x + b > 0.0 { (a * x + b).powf(g) } else { 0.0 };
            Some(match kind {
                0 => at(&|x| x.powf(g)),
                1 => at(&|x| if x >= -b / a { power(x) } else { 0.0 }),
                2 => at(&|x| if x >= -b / a { power(x) + c } else { c }),
                3 => at(&|x| if x >= d { power(x) } else { c * x }),
                _ => at(&|x| if x >= d { power(x) + e } else { c * x + f }),
            })
        }
        _ => None,
    }
}

/// The sRGB curve or a plain gamma, when one of them fits.
fn transfer(curve: &[f64]) -> Option<Transfer> {
    if curve.iter().any(|value| !value.is_finite()) { return None; }
    let x = |index: usize| index as f64 / CURVE_SAMPLES as f64;
    let fits = |other: &dyn Fn(f64) -> f64| curve.iter().enumerate().all(|(index, value)| (value - other(x(index))).abs() <= CURVE_TOLERANCE);
    if fits(&|x| Transfer::Srgb.decode(x)) { return Some(Transfer::Srgb); }
    let (mut top, mut bottom) = (0.0, 0.0);
    for (index, value) in curve.iter().enumerate().take(CURVE_SAMPLES).filter(|(index, value)| x(*index) >= 0.05 && **value > 0.0) {
        top += x(index).ln() * value.ln();
        bottom += x(index).ln().powi(2);
    }
    let gamma = top / bottom;
    ((0.2..=6.0).contains(&gamma) && fits(&|x| x.powf(gamma))).then_some(Transfer::Gamma { gamma })
}

fn near(transfer: Transfer, gamma: f64) -> bool { matches!(transfer, Transfer::Gamma { gamma: own } if (own - gamma).abs() <= GAMMA_TOLERANCE) }

/// None when the profile is of a kind that is not understood.
pub fn identify(icc: &[u8]) -> Option<InputProfile> {
    if let Some(space) = named(icc) { return Some(space.into()); }
    let srgb = ColorSpace::Srgb.to_xyz();
    match icc.get(16..20)? {
        // One channel is used for all three, so only the curve matters.
        b"GRAY" => Some(match transfer(&curve(tag(icc, b"kTRC")?)?)? {
            Transfer::Srgb => ColorSpace::Srgb.into(),
            trc if near(trc, 1.0) => ColorSpace::Linear.into(),
            trc => InputProfile::Parsed { to_xyz_d65: srgb, trc },
        }),
        b"RGB " => {
            let [r, g, b] = [colorant(tag(icc, b"rXYZ")?)?, colorant(tag(icc, b"gXYZ")?)?, colorant(tag(icc, b"bXYZ")?)?];
            let curves = [transfer(&curve(tag(icc, b"rTRC")?)?)?, transfer(&curve(tag(icc, b"gTRC")?)?)?, transfer(&curve(tag(icc, b"bTRC")?)?)?];
            let trc = match curves {
                [Transfer::Srgb, Transfer::Srgb, Transfer::Srgb] => Transfer::Srgb,
                [Transfer::Gamma { gamma: r }, Transfer::Gamma { gamma: g }, Transfer::Gamma { gamma: b }] => {
                    if r.max(g).max(b) - r.min(g).min(b) > 2.0 * GAMMA_TOLERANCE { return None; }
                    Transfer::Gamma { gamma: (r + g + b) / 3.0 }
                }
                _ => return None,
            };
            let cone = |white: [f64; 3]| -> [f64; 3] { std::array::from_fn(|row| (0..3).map(|k| BRADFORD[row * 3 + k] * white[k]).sum()) };
            let (from, to) = (cone(D50), cone(D65));
            let scale: Matrix = std::array::from_fn(|i| if i % 4 == 0 { to[i / 4] / from[i / 4] } else { 0.0 });
            let adapted = product(&BRADFORD_INVERSE, &product(&scale, &BRADFORD));
            let matrix = product(&adapted, &std::array::from_fn(|i| [r, g, b][i % 3][i / 3]));
            if matrix.iter().any(|value| !(-0.5..=2.0).contains(value)) { return None; }
            let white = matrix[3] + matrix[4] + matrix[5];
            if white <= 0.6 || white >= 1.4 { return None; }
            let is = |space: ColorSpace| matrix.iter().zip(space.to_xyz()).all(|(a, b)| (a - b).abs() <= MATRIX_TOLERANCE);
            let plain = trc == Transfer::Srgb;
            Some(if plain && is(ColorSpace::Srgb) { ColorSpace::Srgb.into() }
                else if near(trc, 1.0) && is(ColorSpace::Srgb) { ColorSpace::Linear.into() }
                else if plain && is(ColorSpace::DisplayP3) { ColorSpace::DisplayP3.into() }
                else if near(trc, ADOBE_GAMMA) && is(ColorSpace::AdobeRgb) { ColorSpace::AdobeRgb.into() }
                else { InputProfile::Parsed { to_xyz_d65: matrix, trc } })
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A profile with the colorants and the gamma of `space`, and no name.
    fn unnamed(space: ColorSpace, gamma: f64) -> Vec<u8> {
        let m = space.to_xyz();
        // D65 back to D50, as a profile stores it.
        let cone = |white: [f64; 3]| -> [f64; 3] { std::array::from_fn(|row| (0..3).map(|k| BRADFORD[row * 3 + k] * white[k]).sum()) };
        let (from, to) = (cone(D65), cone(D50));
        let scale: Matrix = std::array::from_fn(|i| if i % 4 == 0 { to[i / 4] / from[i / 4] } else { 0.0 });
        let m = product(&product(&BRADFORD_INVERSE, &product(&scale, &BRADFORD)), &m);
        let mut icc = vec![0u8; 132 + 6 * 12];
        icc[16..20].copy_from_slice(b"RGB ");
        icc[36..40].copy_from_slice(b"acsp");
        icc[128..132].copy_from_slice(&6u32.to_be_bytes());
        for (index, name) in [b"rXYZ", b"gXYZ", b"bXYZ", b"rTRC", b"gTRC", b"bTRC"].into_iter().enumerate() {
            let data = if index < 3 {
                let mut data = b"XYZ \0\0\0\0".to_vec();
                for row in 0..3 { data.extend(((m[row * 3 + index] * 65536.0).round() as i32).to_be_bytes()); }
                data
            } else {
                let mut data = b"curv\0\0\0\0\0\0\0\x01".to_vec();
                data.extend(((gamma * 256.0).round() as u16).to_be_bytes());
                data
            };
            let (entry, at) = (132 + index * 12, icc.len() as u32);
            icc[entry..entry + 4].copy_from_slice(name);
            icc[entry + 4..entry + 8].copy_from_slice(&at.to_be_bytes());
            icc[entry + 8..entry + 12].copy_from_slice(&(data.len() as u32).to_be_bytes());
            icc.extend(data);
        }
        icc
    }

    #[test]
    fn profiles_are_known_by_name_or_by_their_numbers() {
        assert_eq!(identify(include_bytes!("../data/srgb.icc")), Some(ColorSpace::Srgb.into()));
        assert_eq!(identify(&unnamed(ColorSpace::AdobeRgb, ADOBE_GAMMA)), Some(ColorSpace::AdobeRgb.into()));
        assert_eq!(identify(&unnamed(ColorSpace::Srgb, 1.0)), Some(ColorSpace::Linear.into()));
        assert!(matches!(identify(&unnamed(ColorSpace::AdobeRgb, 1.8)), Some(InputProfile::Parsed { trc: Transfer::Gamma { gamma }, .. }) if (gamma - 1.8).abs() < 0.01));
    }

    #[test]
    fn damaged_profiles_are_not_understood() {
        let whole = unnamed(ColorSpace::AdobeRgb, 1.8);
        for length in 0..whole.len() { assert_eq!(identify(&whole[..length]), None, "{length}"); }
    }
}
