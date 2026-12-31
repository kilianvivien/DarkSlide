//! TIFF files in the forms scanner software writes them, built byte by byte.

use std::io::Write;

use darkslide_cli::tiff::{decode, encode};

const WIDTH: usize = 5;
const HEIGHT: usize = 4;

fn code(x: usize, y: usize, channel: usize) -> u16 { (x * 9001 + y * 3307 + channel * 12007 + 77) as u16 }

#[derive(Clone, Copy, Default)]
struct Form { big: bool, narrow: bool, compression: u32, predictor: bool, planar: bool, tile: bool, samples: usize, thumbnail: bool }

fn lzw(bytes: &[u8]) -> Vec<u8> { weezl::encode::Encoder::with_tiff_size_switch(weezl::BitOrder::Msb, 8).encode(bytes).unwrap() }
fn zip(bytes: &[u8]) -> Vec<u8> { let mut encoder = flate2::write::ZlibEncoder::new(Vec::new(), Default::default()); encoder.write_all(bytes).unwrap(); encoder.finish().unwrap() }
fn packed(bytes: &[u8]) -> Vec<u8> { bytes.chunks(128).flat_map(|part| [&[part.len() as u8 - 1], part].concat()).collect() }

fn build(form: Form) -> Vec<u8> {
    let short = |v: u16| if form.big { v.to_be_bytes() } else { v.to_le_bytes() };
    let long = |v: u32| if form.big { v.to_be_bytes() } else { v.to_le_bytes() };
    let (chunk_width, chunk_rows) = if form.tile { (16, 16) } else { (WIDTH, 3) };
    let (planes, samples) = if form.planar { (form.samples, 1) } else { (1, form.samples) };
    let mut file = if form.big { b"MM\0*".to_vec() } else { b"II*\0".to_vec() };
    file.extend(long(0));
    let (mut offsets, mut lengths) = (Vec::new(), Vec::new());
    for plane in 0..planes {
        for top in (0..HEIGHT).step_by(chunk_rows) {
            let rows = if form.tile { chunk_rows } else { chunk_rows.min(HEIGHT - top) };
            let mut bytes = Vec::new();
            for y in top..top + rows {
                let row: Vec<u16> = (0..chunk_width * samples).map(|i| {
                    let value = code(i / samples, y, plane + i % samples);
                    if form.narrow { value >> 8 } else { value }
                }).collect();
                for i in 0..row.len() {
                    let value = if form.predictor && i >= samples { row[i].wrapping_sub(row[i - samples]) } else { row[i] };
                    if form.narrow { bytes.push(value as u8) } else { bytes.extend(short(value)) }
                }
            }
            let bytes = match form.compression { 5 => lzw(&bytes), 8 | 32946 => zip(&bytes), 32773 => packed(&bytes), _ => bytes };
            offsets.push(file.len() as u32);
            lengths.push(bytes.len() as u32);
            file.extend(bytes);
        }
    }
    let list = |file: &mut Vec<u8>, values: &[u32]| {
        if let [only] = values { return *only; }
        let at = file.len() as u32;
        for value in values { file.extend(long(*value)); }
        at
    };
    let bits = file.len() as u32;
    for _ in 0..form.samples { file.extend(short(if form.narrow { 8 } else { 16 })); }
    let (at, sizes) = (list(&mut file, &offsets), list(&mut file, &lengths));
    let [place, size] = if form.tile { [324, 325] } else { [273, 279] };
    let mut tags = vec![
        (256, 4, 1, WIDTH as u32), (257, 4, 1, HEIGHT as u32), (258, 3, form.samples as u32, bits), (259, 4, 1, form.compression.max(1)), (262, 4, 1, if form.samples >= 3 { 2 } else { 1 }),
        (274, 4, 1, 6), (277, 4, 1, form.samples as u32), (284, 4, 1, if form.planar { 2 } else { 1 }), (317, 4, 1, if form.predictor { 2 } else { 1 }),
        (place, 4, offsets.len() as u32, at), (size, 4, lengths.len() as u32, sizes),
    ];
    // One value of 16 bits is stored inside its tag.
    if form.samples == 1 { tags[2] = (258, 4, 1, if form.narrow { 8 } else { 16 }); }
    if form.tile { tags.extend([(322, 4, 1, chunk_width as u32), (323, 4, 1, chunk_rows as u32)]); } else { tags.push((278, 4, 1, chunk_rows as u32)); }
    let mut directory = |tags: &[(u16, u16, u32, u32)], next: u32| {
        let at = file.len() as u32;
        file.extend(short(tags.len() as u16));
        for (tag, kind, count, value) in tags { file.extend(short(*tag)); file.extend(short(*kind)); file.extend(long(*count)); file.extend(long(*value)); }
        file.extend(long(next));
        at
    };
    let mut first = directory(&tags, 0);
    if form.thumbnail { first = directory(&[(256, 4, 1, 2), (257, 4, 1, 1)], first); }
    file[4..8].copy_from_slice(&long(first));
    file
}

fn expected(form: Form) -> Vec<u16> {
    (0..WIDTH * HEIGHT * 3).map(|i| {
        let value = code(i / 3 % WIDTH, i / 3 / WIDTH, if form.samples >= 3 { i % 3 } else { 0 });
        if form.narrow { (value >> 8) * 257 } else { value }
    }).collect()
}

#[test]
fn every_common_form_gives_the_same_picture() {
    let plain = Form { samples: 3, ..Form::default() };
    for big in [false, true] {
        for narrow in [false, true] {
            for compression in [1, 5, 8, 32946, 32773] {
                for (predictor, planar, tile) in [(false, false, false), (true, false, false), (false, true, false), (true, false, true), (true, true, true)] {
                    for samples in [1, 3, 4] {
                        let form = Form { big, narrow, compression, predictor, planar: planar && samples > 1, tile, samples, thumbnail: predictor };
                        let picture = decode(&build(form)).unwrap();
                        assert_eq!((picture.width, picture.height, picture.orientation), (WIDTH, HEIGHT, Some(6)));
                        assert!(picture.data == expected(form), "{big} {narrow} {compression} {predictor} {planar} {tile} {samples}");
                    }
                }
            }
        }
    }
    let mut own = Vec::new();
    encode(&mut own, &expected(plain), WIDTH, HEIGHT).unwrap();
    let back = decode(&own).unwrap();
    assert!(back.data == expected(plain) && back.icc.is_some());
}

/// Damaged files end in an error or in a picture of the size they say, never in a crash.
#[test]
fn damaged_files_are_survived() {
    for compression in [1, 5, 8, 32773] {
        let whole = build(Form { samples: 3, compression, predictor: true, ..Form::default() });
        // Only what follows the last tag can be missed without harm.
        for length in 0..whole.len() { assert!(decode(&whole[..length]).is_err() || length >= whole.len() - 4, "{compression} {length}"); }
        for at in 0..whole.len() {
            for value in [0, 1, 0x7f, 0xff] {
                let mut damaged = whole.clone();
                damaged[at] = value;
                if let Ok(picture) = decode(&damaged) { assert_eq!(picture.data.len(), picture.width * picture.height * 3); }
            }
        }
    }
}
