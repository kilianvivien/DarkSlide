//! Conversion of pixels, and moving them around. All color calculations use f64,
//! as the TypeScript did; only rasters and tables round to f32. The numbers in
//! `p` are those of `Recipe::resolve`.

use crate::recipe::{Recipe, PARAMETERS};

#[inline(always)]
fn clamp(v: f64) -> f64 { v.clamp(0.0, 1.0) }
fn decode(v: f64, gamma: f64) -> f64 {
    if gamma > 0.0 { v.powf(gamma) }
    else if v <= 0.04045 { v / 12.92 }
    else { ((v + 0.055) / 1.055).powf(2.4) }
}
fn encode(v: f64, gamma: f64) -> f64 {
    if gamma > 0.0 { v.powf(1.0 / gamma) }
    else if v <= 0.0031308 { v * 12.92 }
    else { 1.055 * v.powf(1.0 / 2.4) - 0.055 }
}
#[inline(always)]
fn gray(c: [f64; 3]) -> f64 { 0.299 * c[0] + 0.587 * c[1] + 0.114 * c[2] }
#[inline(always)]
fn matrix(c: [f64; 3], p: &[f64], offset: usize) -> [f64; 3] {
    std::array::from_fn(|row| {
        let i = offset + row * 4;
        p[i] * c[0] + p[i + 1] * c[1] + p[i + 2] * c[2]
    })
}
#[inline(always)]
fn contrast(v: f64, k: f64) -> f64 {
    let stretched = k * (v - 0.5) + 0.5;
    if k <= 1.0 { return stretched; }
    let floor = 0.5 - 0.5 * k;
    let toe = (-2.0 * floor).min(0.5);
    if stretched >= toe { stretched }
    else if stretched <= floor { 0.0 }
    else { toe * ((stretched - floor) / (toe - floor)).powf((toe - floor) / toe) }
}
#[inline(always)]
fn shoulder(v: f64, protection: f64, rolloff: f64) -> f64 {
    let threshold = 200.0 / 255.0;
    if v <= threshold { return v; }
    if protection <= 0.0 { return v.min(1.0); }
    let s = (v - threshold) / (1.0 - threshold);
    if s <= 1.0 { threshold + s * (1.0 - threshold) * (1.0 - protection * s.powf(rolloff)) }
    else {
        let top = threshold + (1.0 - threshold) * (1.0 - protection);
        let slope = ((1.0 - threshold) * (1.0 - protection * (1.0 + rolloff))).max(0.0);
        (top + slope * (s - 1.0)).min(1.0)
    }
}
#[inline(always)]
fn tone(c: [f64; 3], p: &[f64]) -> [f64; 3] {
    let t = c.map(|v| {
        let mut n = contrast((v - p[18]) / (p[19] - p[18]).max(1.0 / 255.0), p[5]);
        if n < 0.25 && p[28] > 0.0 {
            let t = 1.0 - n / 0.25;
            n += (0.25 - n) * p[28].clamp(0.0, 1.0) * t * t;
        }
        if p[29] != 0.0 {
            let weight = (1.0 - 4.0 * (n - 0.5) * (n - 0.5)).max(0.0);
            n = 0.5 + (n - 0.5) * (1.0 + p[29].clamp(-1.0, 1.0) * weight);
        }
        if p[21] > 0.0 && n < 0.5 { n = 0.5 * clamp(n / 0.5).powf(1.0 - p[21] * 0.6); }
        (n + p[22]).max(0.0)
    });
    let peak = t.into_iter().fold(f64::NEG_INFINITY, f64::max);
    if peak <= 200.0 / 255.0 { return t; }
    let protection = (p[20] / 100.0).clamp(0.0, 0.95);
    let rolloff = (p[23] * (1.0 + clamp(p[30]) * 0.5)).max(0.05);
    let s = t.map(|v| shoulder(v, protection, rolloff));
    let target_gray = gray(s);
    let target_chroma = s.into_iter().fold(f64::NEG_INFINITY, f64::max) - s.into_iter().fold(f64::INFINITY, f64::min);
    let scale = shoulder(peak, protection, rolloff) / peak;
    let hue = t.map(|v| v * scale);
    let hue_gray = gray(hue);
    let d = hue.map(|v| v - hue_gray);
    let max = d.into_iter().fold(f64::NEG_INFINITY, f64::max);
    let min = d.into_iter().fold(f64::INFINITY, f64::min);
    let chroma = max - min;
    if chroma <= 0.0 { return [target_gray; 3]; }
    let mut keep = target_chroma / chroma;
    if max > 0.0 { keep = keep.min((1.0 - target_gray) / max); }
    if min < 0.0 { keep = keep.min(target_gray / -min); }
    d.map(|v| target_gray + v * keep.max(0.0))
}

const TABLE_STEPS: f64 = 65536.0;

/// A smooth function sampled 65536 times per unit, each point computed the
/// first time it is needed. Reading between two points is off by less than
/// 1e-7, which is what storing the result as f32 costs anyway. Values outside
/// the given range, where the curve is too steep or too rare, are computed.
struct Table { points: Vec<f64>, low: f64, high: f64 }
impl Table {
    fn new(low: f64, high: f64) -> Self {
        Table { points: vec![f64::NAN; (high * TABLE_STEPS) as usize + 2], low, high }
    }
    #[inline(always)]
    fn point(&mut self, i: usize, f: impl Fn(f64) -> f64) -> f64 {
        if self.points[i].is_nan() { self.points[i] = f(i as f64 / TABLE_STEPS); }
        self.points[i]
    }
    #[inline(always)]
    fn read(&mut self, v: f64, f: impl Fn(f64) -> f64 + Copy) -> f64 {
        if !(v >= self.low && v <= self.high) { return f(v); }
        let t = v * TABLE_STEPS;
        let i = t as usize;
        let a = self.point(i, f);
        a + (self.point(i + 1, f) - a) * (t - i as f64)
    }
}

/// One channel of the inversion, or of a slide's correction to its base.
fn invert_code(v: f64, i: usize, p: &[f64]) -> f64 {
    let mode = if p[4] != 0.0 { p[49] } else { p[50] };
    let v = clamp(v - p[32 + i] * p[35]);
    let v = if p[64 + i] == 1.0 { v } else { clamp(encode(decode(v, mode) / p[64 + i].max(0.05), mode)) };
    let v = if p[11] != 0.0 {
        let t = decode(v, mode).clamp(1e-6, 1.0);
        let density = (-t.log10() - p[76 + i]).max(0.0) * p[80 + i];
        clamp(1.0 - 10.0_f64.powf(-density / p[72 + i].max(0.01)))
    } else {
        let positive = if p[3] == 0.0 { 1.0 - v } else { v };
        let sample = p[8 + i].clamp(1.0 / 255.0, 1.0);
        clamp((positive - (1.0 - sample)) / sample.max(1.0 / 255.0))
    };
    (v - p[68 + i]).max(0.0)
}

/// Everything up to the first step that mixes the channels.
fn invert_channel(v: f64, i: usize, p: &[f64]) -> f64 {
    let v = invert_code(v, i, p);
    if p[4] != 0.0 { decode(clamp(v), p[49]) } else { v }
}

/// Reads a `.cube` table between its points. Red runs fastest. What lies
/// outside the values it covers gets the colour at its edge.
pub fn sample_lut(data: &[f32], size: usize, domain_min: [f64; 3], domain_max: [f64; 3], color: [f64; 3]) -> [f64; 3] {
    let last = size - 1;
    let at: [f64; 3] = std::array::from_fn(|i| clamp((color[i] - domain_min[i]) / (domain_max[i] - domain_min[i])) * last as f64);
    let low = at.map(|v| (v.floor() as usize).min(last));
    let high = low.map(|v| (v + 1).min(last));
    let f: [f64; 3] = std::array::from_fn(|i| at[i] - low[i] as f64);
    let mix = |a: f64, b: f64, t: f64| a * (1.0 - t) + b * t;
    std::array::from_fn(|c| {
        let point = |r: usize, g: usize, b: usize| data[(r + g * size + b * size * size) * 3 + c] as f64;
        let row = |g: usize, b: usize| mix(point(low[0], g, b), point(high[0], g, b), f[0]);
        let plane = |b: usize| mix(row(low[1], b), row(high[1], b), f[1]);
        mix(plane(low[2]), plane(high[2]), f[2])
    })
}

struct Tables {
    // Indexed by 16-bit code: unrotated scans hold nothing but those.
    inverted: [Vec<f64>; 3],
    decode_input: Table,
    decode_output: Table,
    encode_output: Table,
}

/// One conversion's parameters with its tables. A raster arrives in many
/// batches, so the tables are kept from one batch to the next.
pub struct Conversion {
    params: [f64; PARAMETERS],
    curves: Vec<f32>,
    /// Empty without a LUT.
    lut: Vec<f32>,
    tables: Tables,
}

// Below this the inversion can be too steep to read between two codes.
const FIRST_SMOOTH_CODE: usize = 1024;
/// Of the points along one side of a LUT.
const LUT_SIZES: std::ops::RangeInclusive<usize> = 2..=129;

impl Conversion {
    /// `lut` is the table that belongs to the size in `params`.
    pub fn new(params: &[f64], curves: &[f32], lut: &[f32]) -> Option<Self> {
        if curves.len() % 3 != 0 || curves.len() < 6 { return None; }
        let params: [f64; PARAMETERS] = params.try_into().ok()?;
        let size = params[84] as usize;
        if size == 0 && !lut.is_empty() || size != 0 && (!LUT_SIZES.contains(&size) || lut.len() != size * size * size * 3) { return None; }
        Some(Conversion {
            params,
            curves: curves.to_vec(),
            lut: lut.to_vec(),
            tables: Tables {
                inverted: std::array::from_fn(|_| vec![f64::NAN; if params[0] != 0.0 && size == 0 { 65536 } else { 0 }]),
                decode_input: Table::new(0.0, 1.0),
                decode_output: Table::new(0.0, 2.0),
                encode_output: Table::new(1.0 / 256.0, 4.0),
            },
        })
    }

    pub fn matches(&self, params: &[f64], curves: &[f32], lut: &[f32]) -> bool { self.params == params && self.curves == curves && self.lut == lut }

    #[inline(always)]
    fn invert(inverted: &mut [Vec<f64>; 3], p: &[f64], v: f64, i: usize) -> f64 {
        let position = v * 65535.0;
        let table = &mut inverted[i];
        let mut at = |code: usize| {
            if table[code].is_nan() { table[code] = invert_channel((code as f64 / 65535.0) as f32 as f64, i, p); }
            table[code]
        };
        let nearest = (position + 0.5) as usize;
        if (nearest as f64 / 65535.0) as f32 as f64 == v { return at(nearest); }
        let code = position as usize;
        if code < FIRST_SMOOTH_CODE || code >= 65535 { return invert_channel(v, i, p); }
        let a = at(code);
        a + (at(code + 1) - a) * (position - code as f64)
    }

    /// The first half: the positive in the output space, with its channels
    /// balanced, before any tone. Nothing is clipped here.
    #[inline(always)]
    fn positive(p: &[f64; PARAMETERS], lut: &[f32], tables: &mut Tables, color: [f64; 3]) -> [f64; 3] {
        let Tables { inverted, decode_input, encode_output, .. } = tables;
        let mut c = color.map(clamp);
        if p[92] != 0.0 && p[4] == 0.0 {
            c = matrix(c.map(|v| decode_input.read(v, |v| decode(v, p[49]))), p, 52)
                .map(|v| clamp(encode_output.read(clamp(v), |v| encode(v, p[50]))));
        }
        if p[0] == 0.0 { return c; }
        if p[84] != 0.0 { c = sample_lut(lut, p[84] as usize, [p[85], p[86], p[87]], [p[88], p[89], p[90]], c); }
        // Written out: as a closure it became a call per channel, a quarter slower.
        else { c = [Self::invert(inverted, p, c[0], 0), Self::invert(inverted, p, c[1], 1), Self::invert(inverted, p, c[2], 2)]; }
        if p[4] != 0.0 {
            c = matrix(c, p, 52).map(|v| clamp(encode_output.read(clamp(v), |v| encode(v, p[50]))));
        }
        if p[48] != 0.0 { c = matrix(c, p, 36); }
        if p[1] != 0.0 { c = [c[0] * p[12], c[1] * p[13], c[2] * p[14]]; }
        c
    }

    /// The first half alone on 8-bit RGBA, for what is measured on a positive.
    /// In codes, not rounded and not clipped.
    pub fn positives(&mut self, pixels: &[u8]) -> Vec<f64> {
        let Conversion { params, lut, tables, .. } = self;
        pixels.chunks_exact(4).flat_map(|pixel| {
            let [r, g, b] = Self::positive(params, lut, tables, [pixel[0], pixel[1], pixel[2]].map(|code| code as f64 / 255.0));
            [r * 255.0, g * 255.0, b * 255.0, pixel[3] as f64]
        }).collect()
    }

    pub fn run(&mut self, pixels: &mut [f32], channels: usize) -> bool {
        if !(3..=4).contains(&channels) || pixels.len() % channels != 0 { return false; }
        let Conversion { params: p, curves, lut, tables } = self;
        let size = curves.len() / 3;
        for pixel in pixels.chunks_exact_mut(channels) {
            let mut c = Self::positive(p, lut, tables, [pixel[0] as f64, pixel[1] as f64, pixel[2] as f64]);
            if p[0] != 0.0 {
                let Tables { decode_output, encode_output, .. } = tables;
                if p[1] == 0.0 || p[2] != 0.0 {
                    let g = gray(c);
                    let bw = if p[1] != 0.0 { clamp(g + (c[0] - g) * p[24] + (c[1] - g) * p[25] + (c[2] - g) * p[26]) } else { g };
                    c = [bw; 3];
                }
                let gains = [p[16], p[7], p[17]];
                c = std::array::from_fn(|i| {
                    if gains[i] == 1.0 { c[i] } else {
                        let linear = decode_output.read(c[i].abs(), |v| decode(v, p[50])).copysign(c[i]) * gains[i];
                        encode_output.read(linear.abs(), |v| encode(v, p[50])).copysign(linear)
                    }
                });
                c = tone(c, p);
                let g = gray(c);
                if p[1] != 0.0 && p[2] == 0.0 { c = c.map(|v| g + (v - g) * p[6]); }
                else {
                    let tint = if p[27] >= 0.0 { [1.08, 0.96, 0.82] } else { [0.84, 0.93, 1.08] };
                    c = tint.map(|v| g + (g * v - g) * p[27].abs().clamp(0.0, 1.0));
                }
                c = std::array::from_fn(|i| {
                    let t = clamp(c[i]) * (size - 1) as f64;
                    let lower = t.floor() as usize;
                    let upper = (lower + 1).min(size - 1);
                    let a = curves[i * size + lower] as f64;
                    a + (curves[i * size + upper] as f64 - a) * (t - lower as f64)
                });
            }
            for i in 0..3 { pixel[i] = clamp(c[i]) as f32; }
        }
        true
    }
}

impl Conversion {
    /// The same on 8-bit RGBA. `batch` is only there to be used again.
    pub fn run_bytes(&mut self, pixels: &mut [u8], batch: &mut Vec<f32>) {
        batch.clear();
        batch.extend(pixels.iter().map(|v| (*v as f64 / 255.0) as f32));
        self.run(batch, 4);
        for (rgba, converted) in pixels.chunks_exact_mut(4).zip(batch.chunks_exact(4)) {
            for c in 0..3 { rgba[c] = (converted[c] as f64 * 255.0 + 0.5) as u8; }
        }
    }
}

impl Recipe {
    /// What clear film still shows once it is inverted, per channel: the darkest
    /// percent of the picture, 8-bit RGBA. None where nothing should come off.
    pub fn residual_base(&self, pixels: &[u8]) -> Option<[f64; 3]> {
        use crate::recipe::{BalanceSource, Film, ScaleSource};
        if !self.is_color || self.film_type != Film::Negative || !self.settings.residual_base_correction { return None; }
        let recipe = Recipe { residual_base_offset: None, cube_lut: None, ..self.clone() };
        let resolved = recipe.resolve();
        // The offsets of a measured balance line up every thin end already. This
        // would only take them away again (it cancelled a 400D frame's blue
        // offset and left it about 25% yellow).
        let has_offsets = self.estimated_density_balance.is_some_and(|balance| balance.offset_r.is_some() || balance.offset_b.is_some());
        if resolved.density.density_scale_source == ScaleSource::Balance(BalanceSource::CameraMeasured) && has_offsets { return None; }
        let space = recipe.inversion_space();
        let step = (pixels.len() / 4 / 50_000).max(1);
        let mut channels: [Vec<f64>; 3] = Default::default();
        for pixel in pixels.chunks_exact(4).step_by(step) {
            let c = recipe.input_profile_id.convert([pixel[0], pixel[1], pixel[2]].map(|code| code as f64 / 255.0), space);
            for i in 0..3 { channels[i].push(invert_code(c[i], i, &resolved.parameters)); }
        }
        if channels[0].len() < 64 { return None; }
        Some(channels.map(|mut values| {
            let index = (values.len() as f64 * 0.01) as usize;
            *values.select_nth_unstable_by(index, f64::total_cmp).1
        }))
    }
}

/// Geometry is passed in double precision and samples encoded RGB, exactly
/// as the existing non-destructive high-depth transform does.
pub fn transform(source: &[u16], width: usize, height: usize, output: &mut [f32], p: &[f64]) -> bool {
    if width == 0 || height == 0 || source.len() != width * height * 3 || p.len() != 9 { return false; }
    let target_width = p[0] as usize;
    if target_width == 0 || output.len() % (target_width * 3) != 0 { return false; }
    for (index, pixel) in output.chunks_exact_mut(3).enumerate() {
        let x = (index % target_width) as f64 + p[1] + 0.5 - p[3] / 2.0;
        let y = (index / target_width) as f64 + p[2] + p[8] + 0.5 - p[4] / 2.0;
        let sx = p[5] * x + p[6] * y + width as f64 / 2.0 - 0.5;
        let sy = -p[6] * x + p[5] * y + height as f64 / 2.0 - 0.5;
        if sx < 0.0 || sy < 0.0 || sx > (width - 1) as f64 || sy > (height - 1) as f64 { pixel.fill(0.0); continue; }
        let x0 = sx.floor() as usize; let y0 = sy.floor() as usize;
        let x1 = (x0 + 1).min(width - 1); let y1 = (y0 + 1).min(height - 1);
        let fx = sx - x0 as f64; let fy = sy - y0 as f64;
        for c in 0..3 {
            let at = |x, y| source[(y * width + x) * 3 + c] as f64 / 65535.0;
            let top = at(x0, y0) * (1.0 - fx) + at(x1, y0) * fx;
            let bottom = at(x0, y1) * (1.0 - fx) + at(x1, y1) * fx;
            pixel[c] = (top * (1.0 - fy) + bottom * fy) as f32;
        }
    }
    true
}

/// Rows of a crop from a scan turned by a multiple of 90 degrees, copied as
/// they are. `crop` is x, y and width in the turned picture.
pub fn quarter_turn(source: &[u16], width: usize, height: usize, turns: u8, crop: [usize; 3], first_row: usize, output: &mut [f32]) {
    let (w, h) = (width as isize, height as isize);
    let (first, right, down) = match turns % 4 {
        0 => (0, 1, w),
        1 => ((h - 1) * w, -w, 1),
        2 => (w * h - 1, -1, -w),
        _ => (w - 1, w, -1),
    };
    for (row, pixels) in output.chunks_exact_mut(crop[2] * 3).enumerate() {
        let start = first + (crop[1] + first_row + row) as isize * down + crop[0] as isize * right;
        for (x, pixel) in pixels.chunks_exact_mut(3).enumerate() {
            let index = (start + x as isize * right) as usize * 3;
            for c in 0..3 { pixel[c] = (source[index + c] as f64 / 65535.0) as f32; }
        }
    }
}

pub fn flat_field(data: &mut [u16], p: &[f64], gains: &[f32], decode: &[f32], encode: &[u16]) -> bool {
    if p.len() != 5 || decode.len() != 65536 || encode.len() < 2 { return false; }
    let width = p[0] as usize; let height = p[1] as usize;
    let gw = p[2] as usize; let gh = p[3] as usize; let start = p[4] as usize;
    if width == 0 || height == 0 || data.len() % (width * 3) != 0 || gains.len() != (gw + 2) * (gh + 2) * 3 { return false; }
    let padded_width = gw + 2;
    let mut row_gains = vec![0.0f32; padded_width * 3];
    for (row, pixels) in data.chunks_exact_mut(width * 3).enumerate() {
        let coordinate = ((start + row) as f64 + 0.5) / height as f64 * gh as f64 + 0.5;
        let lower = (coordinate.floor() as usize).min(gh);
        let wy = (coordinate - lower as f64) as f32 as f64;
        for i in 0..row_gains.len() {
            row_gains[i] = (gains[lower * padded_width * 3 + i] as f64 * (1.0 - wy)
                + gains[(lower + 1) * padded_width * 3 + i] as f64 * wy) as f32;
        }
        for (x, pixel) in pixels.chunks_exact_mut(3).enumerate() {
            let coordinate = (x as f64 + 0.5) / width as f64 * gw as f64 + 0.5;
            let lower = (coordinate.floor() as usize).min(gw);
            let wx = (coordinate - lower as f64) as f32 as f64;
            for c in 0..3 {
                let left = row_gains[lower * 3 + c] as f64;
                let gain = left + (row_gains[(lower + 1) * 3 + c] as f64 - left) * wx;
                let linear = decode[pixel[c] as usize] as f64 * gain;
                pixel[c] = if linear >= 1.0 { 65535 } else { encode[(linear * (encode.len() - 1) as f64 + 0.5) as usize] };
            }
        }
    }
    true
}

#[cfg(test)]
mod tests {
    #[test]
    fn identity_transform_keeps_every_sensor_code() {
        let source: Vec<u16> = (0..48).map(|v| v * 1000).collect();
        let mut output = vec![0.0; source.len()];
        assert!(super::transform(&source, 4, 4, &mut output, &[4.0, 0.0, 0.0, 4.0, 4.0, 1.0, 0.0, 0.0, 0.0]));
        assert_eq!(output, source.iter().map(|v| (*v as f64 / 65535.0) as f32).collect::<Vec<_>>());
    }
    #[test]
    fn a_lut_is_read_between_its_points_and_held_at_its_edges() {
        let table: Vec<f32> = (0..8).flat_map(|i| [i & 1, i >> 1 & 1, i >> 2].map(|v| 1.0 - v as f32)).collect();
        let read = |color| super::sample_lut(&table, 2, [0.0; 3], [1.0; 3], color);
        assert_eq!(read([0.25, 0.5, 1.0]), [0.75, 0.5, 0.0]);
        assert_eq!(read([-1.0, 2.0, 0.0]), [1.0, 0.0, 1.0]);
    }
    #[test]
    fn contrast_eases_clipped_shadows_into_a_toe() {
        let near = |a: f64, b: f64| assert!((a - b).abs() < 1e-9, "{a} is not {b}");
        near(super::contrast(0.3, 1.0), 0.3);
        near(super::contrast(0.3, 0.8), 0.34);
        near(super::contrast(0.7, 1.4), 1.4 * 0.2 + 0.5);
        near(super::contrast(0.0, 1.4), 0.0);
        assert!(super::contrast(0.1, 1.4) > 0.0);
        assert!((0..100).all(|i| super::contrast(i as f64 / 100.0, 1.4) <= super::contrast((i + 1) as f64 / 100.0, 1.4)));
    }
    #[test]
    fn a_bright_highlight_is_compressed_without_changing_its_hue() {
        let mut recipe = crate::recipe::Recipe::default();
        recipe.settings.contrast = 0.0;
        recipe.settings.black_point = 0.0;
        recipe.settings.white_point = 255.0;
        recipe.settings.highlight_protection = 30.0;
        let p = recipe.resolve().parameters;
        let [r, g, b] = super::tone([1.4, 0.9, 0.5], &p);
        assert!([r, g, b].iter().all(|v| (0.0..=1.0).contains(v)));
        assert!(((g - b) / (r - b) - (0.9 - 0.5) / (1.4 - 0.5)).abs() < 1e-5);
        let [r, g, b] = super::tone([1.2; 3], &p);
        assert!((r - g).abs() < 1e-6 && (g - b).abs() < 1e-6);
    }
    #[test]
    fn invalid_buffers_fail_without_processing() {
        assert!(super::Conversion::new(&[], &[], &[]).is_none());
        let mut p = [0.0; 93];
        assert!(super::Conversion::new(&p, &[0.0; 6], &[0.0; 24]).is_none());
        p[84] = 2.0;
        assert!(super::Conversion::new(&p, &[0.0; 6], &[0.0; 23]).is_none());
        assert!(super::Conversion::new(&p, &[0.0; 6], &[0.0; 24]).is_some());
        assert!(!super::transform(&[], 0, 0, &mut [], &[]));
    }
}
