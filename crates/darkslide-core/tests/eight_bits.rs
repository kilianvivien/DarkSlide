//! An 8-bit picture with opacity must be read exactly like the 16-bit one that
//! holds the same tones: 8-bit code `c` is 16-bit code `c * 257`.
use darkslide_core::dust_search::{find, Bounds, Evidence, Mark, Mode, Options, Source};
use darkslide_core::{film_base, scan_trace, Channels, CoreError, Pixels};

const WIDTH: usize = 611;
const HEIGHT: usize = 407;

/// A strip of clear film above a picture with grain, a speck and a hair.
fn scan() -> (Vec<u8>, Vec<u16>) {
    let mut state = 7u32;
    let mut bytes = Vec::new();
    for at in 0..WIDTH * HEIGHT {
        let (x, y) = ((at % WIDTH) as f64, (at / WIDTH) as f64);
        state = state.wrapping_mul(1664525).wrapping_add(1013904223);
        let grain = (state >> 30) as f64;
        let picture = 110.0 + 40.0 * (x / 90.0).sin() * (y / 70.0).cos() + grain;
        let dust = (x - 300.0).hypot(y - 220.0) < 3.5 || ((y - 150.0 - x * 0.2).abs() < 1.2 && (400.0..520.0).contains(&x));
        let tone = if y < 45.0 { 215.0 } else if dust { picture * 0.45 } else { picture };
        bytes.extend([tone, tone * 0.7, tone * 0.5, 255.0].map(|value| value as u8));
    }
    let words = bytes.chunks_exact(4).flat_map(|pixel| [pixel[0], pixel[1], pixel[2]].map(|code| code as u16 * 257)).collect();
    (bytes, words)
}

fn table(codes: usize) -> Vec<f32> {
    (0..codes).map(|code| -(code as f64 / (codes - 1) as f64).max(1e-4).log10() as f32).collect()
}

#[test]
fn both_depths_give_the_same_numbers() {
    let (bytes, words) = scan();
    let (byte_table, word_table) = (table(256), table(65536));
    let eight = Pixels::new(&bytes, WIDTH, HEIGHT, Channels::Rgba).unwrap();
    let sixteen = Pixels::new(&words, WIDTH, HEIGHT, Channels::Rgb).unwrap();

    let base = film_base::measure(&eight, &byte_table).unwrap();
    assert!(base.is_some());
    assert_eq!(base, film_base::measure(&sixteen, &word_table).unwrap());
    assert_eq!(scan_trace::trace(&eight, &byte_table).unwrap(), scan_trace::trace(&sixteen, &word_table).unwrap());

    let options = Options { base: None, is_slide: false, max_radius: 8.0, mode: Mode::Both, soft: true, bounds: Bounds { x: 0, y: 0, width: WIDTH, height: HEIGHT } };
    let marks = |found: darkslide_core::dust_search::Findings| {
        let proposals: Vec<Vec<f64>> = found.proposals.iter().map(|item| {
            let mut numbers = match &item.mark {
                Mark::Spot { cx, cy, radius } => vec![*cx, *cy, *radius],
                Mark::Path { points, radius, width_along_path } => points.iter().flat_map(|p| [p.x, p.y]).chain([*radius]).chain(width_along_path.iter().copied()).collect(),
            };
            match &item.evidence {
                Evidence::Spot(e) => numbers.extend([e.signal, e.colour, e.surroundings, e.uneven, e.rough, e.texture, e.sharpness]),
                Evidence::Line(e) => numbers.extend([e.signal, e.coverage, e.colour, e.imbalance, e.rough, e.sharpness, e.length, e.bend]),
            }
            numbers
        }).collect();
        (proposals, found.soft.len())
    };
    let from_bytes = marks(find(&Source::new(eight, &byte_table, None).unwrap(), &options, &|_, _| {}).unwrap());
    let from_words = marks(find(&Source::new(sixteen, &word_table, None).unwrap(), &options, &|_, _| {}).unwrap());
    assert!(!from_bytes.0.is_empty());
    assert_eq!(from_bytes, from_words);
}

#[test]
fn a_table_for_the_other_depth_is_refused() {
    let bytes = [0u8; 3];
    let pixel = Pixels::new(&bytes, 1, 1, Channels::Rgb).unwrap();
    assert_eq!(film_base::measure(&pixel, &table(65536)).unwrap_err(), CoreError::BadTable);
    assert_eq!(film_base::measure(&pixel, &[f32::NAN; 256]).unwrap_err(), CoreError::BadTable);
    assert!(Source::new(pixel, &table(65536), None).is_err());
    assert_eq!(film_base::measure(&pixel, &table(256)).unwrap(), None);
}
