//! A colour negative drawn by a formula, so that the examples need no scan:
//! orange film with a clear border, a soft landscape, dust and a berry.

pub const WIDTH: usize = 1800;
pub const HEIGHT: usize = 1200;

/// Where dust lies: x, y and radius in pixels.
const DUST: [(f64, f64, f64); 4] = [(520.0, 330.0, 5.0), (1240.0, 260.0, 6.0), (760.0, 700.0, 4.0), (1400.0, 820.0, 5.0)];

/// 16-bit RGB, encoded as sRGB.
pub fn negative() -> Vec<u16> {
    let mut noise = 1u32;
    (0..WIDTH * HEIGHT).flat_map(|index| {
        let (x, y) = ((index % WIDTH) as f64, (index / WIDTH) as f64);
        let inside = x > 90.0 && x < WIDTH as f64 - 90.0 && y > 70.0 && y < HEIGHT as f64 - 70.0;
        // Bright sky, darker ground. A bright place is dense on a negative.
        let scene = if !inside { 0.0 } else { 0.35 + 0.5 / (1.0 + ((y - 600.0) / 90.0).exp()) + 0.08 * (x / 210.0).sin() * (y / 170.0).cos() };
        // Dust stops light in all three layers alike.
        let dust: f64 = DUST.iter().map(|(cx, cy, radius)| 0.5 / (1.0 + (((x - cx).hypot(y - cy) - radius) * 3.0).exp())).sum();
        // A small coloured thing in the picture: it could be dust, but dust is grey.
        let berry = 0.5 / (1.0 + (((x - 1100.0).hypot(y - 950.0) - 5.0) * 3.0).exp());
        noise ^= noise << 13; noise ^= noise >> 17; noise ^= noise << 5;
        let grain = (noise as f64 / u32::MAX as f64 - 0.5) * 0.012;
        [(0.12, 1.0, 0.6), (0.42, 1.12, 1.0), (0.72, 1.25, 1.0)].map(|(base, contrast, color)| {
            let light = 10f64.powf(-(base + scene * contrast + dust + berry * color + grain)).clamp(0.0, 1.0);
            let code = if light <= 0.0031308 { light * 12.92 } else { 1.055 * light.powf(1.0 / 2.4) - 0.055 };
            (code * 65535.0 + 0.5) as u16
        })
    }).collect()
}
