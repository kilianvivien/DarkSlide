//! An 8-bit picture with opacity must be read exactly like the 16-bit one that
//! holds the same tones: 8-bit code `c` is 16-bit code `c * 257`.
use darkslide_core::dust_judge::search;
use darkslide_core::dust_search::{find, Bounds, Evidence, Level, Mark, Mode, Request, Source};
use darkslide_core::{film_base, scanner_dust, Channels, Pixels};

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

#[test]
fn both_depths_give_the_same_numbers() {
    let (bytes, words) = scan();
    let eight = Pixels::new(&bytes, WIDTH, HEIGHT, Channels::Rgba).unwrap();
    let sixteen = Pixels::new(&words, WIDTH, HEIGHT, Channels::Rgb).unwrap();

    let base = film_base::measure(&eight);
    assert!(base.is_some());
    assert_eq!(base, film_base::measure(&sixteen));
    assert_eq!(scanner_dust::trace(&eight), scanner_dust::trace(&sixteen));

    let options = Request {
        level: Level::High, film_base: None, is_slide: false, max_radius: 8.0, mode: Mode::Both,
        bounds: Bounds { x: 0, y: 0, width: WIDTH, height: HEIGHT }, view: None, scanner_dust: Vec::new(),
    };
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
    let from_bytes = marks(find(&Source::new(eight, None), &options, &|_, _| {}).unwrap());
    let from_words = marks(find(&Source::new(sixteen, None), &options, &|_, _| {}).unwrap());
    assert!(!from_bytes.0.is_empty());
    assert_eq!(from_bytes, from_words);

    let [a, b] = [search(&Source::new(eight, None), &options, &|_, _| {}).unwrap(), search(&Source::new(sixteen, None), &options, &|_, _| {}).unwrap()]
        .map(|report| format!("{report:?}"));
    assert!(a.contains("Spot"));
    assert_eq!(a, b);
}
