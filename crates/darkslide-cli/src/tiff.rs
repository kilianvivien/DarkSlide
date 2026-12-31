//! Reads the TIFF files scanner software and photo editors write, as
//! `src/utils/tiff.ts` does for the app, and writes the converted picture as
//! `src/utils/exportEncoder.ts` does. Files are untrusted: every length is
//! checked before it is used.

use std::io::{self, Read, Write};

use rayon::prelude::*;

use crate::error::Error;

/// As in the app, `MAX_IMAGE_PIXELS` and `MAX_IMAGE_DIMENSION`.
const MAX_PIXELS: usize = 120_000_000;
const MAX_SIDE: usize = 18_000;
/// More pictures in one file than any scanner writes.
const MAX_PICTURES: usize = 64;

#[derive(Debug, Clone, PartialEq)]
pub struct Tiff {
    pub width: usize,
    pub height: usize,
    /// RGB. 8-bit values are spread over the 16 bits.
    pub data: Vec<u16>,
    /// As in EXIF.
    pub orientation: Option<u16>,
    pub icc: Option<Vec<u8>>,
}

fn unsupported(message: &str) -> Error { Error::Unsupported(message.into()) }
fn cut_short() -> Error { Error::Damaged("This TIFF file is damaged or incomplete.".into()) }

/// Refuses what the app refuses.
pub fn fits(width: usize, height: usize) -> Result<(), Error> {
    if width.saturating_mul(height) <= MAX_PIXELS && width <= MAX_SIDE && height <= MAX_SIDE { return Ok(()); }
    Err(unsupported(&format!("This scan is too large: {width} × {height} pixels. The limit is {} megapixels and {MAX_SIDE} pixels per side.", MAX_PIXELS / 1_000_000)))
}

struct File<'a> { bytes: &'a [u8], big_endian: bool }

impl<'a> File<'a> {
    fn slice(&self, at: usize, length: usize) -> Result<&'a [u8], Error> {
        at.checked_add(length).and_then(|end| self.bytes.get(at..end)).ok_or_else(cut_short)
    }
    fn short(&self, at: usize) -> Result<u16, Error> {
        let bytes = self.slice(at, 2)?.try_into().map_err(|_| cut_short())?;
        Ok(if self.big_endian { u16::from_be_bytes(bytes) } else { u16::from_le_bytes(bytes) })
    }
    fn long(&self, at: usize) -> Result<u32, Error> {
        let bytes = self.slice(at, 4)?.try_into().map_err(|_| cut_short())?;
        Ok(if self.big_endian { u32::from_be_bytes(bytes) } else { u32::from_le_bytes(bytes) })
    }
}

/// One picture of the file: where its tags are.
struct Tags<'a> { file: &'a File<'a>, at: usize, count: usize }

impl<'a> Tags<'a> {
    /// The type of a tag, how many values it has and where they are.
    fn find(&self, tag: u16) -> Result<Option<(u16, usize, usize)>, Error> {
        for index in 0..self.count {
            let entry = self.at + 2 + index * 12;
            if self.file.short(entry)? != tag { continue; }
            let (kind, count) = (self.file.short(entry + 2)?, self.file.long(entry + 4)? as usize);
            let size = match kind { 3 => 2, 4 => 4, _ => 1 };
            let inside = count.checked_mul(size).is_some_and(|length| length <= 4);
            return Ok(Some((kind, count, if inside { entry + 8 } else { self.file.long(entry + 8)? as usize })));
        }
        Ok(None)
    }
    fn numbers(&self, tag: u16) -> Result<Vec<usize>, Error> {
        let Some((kind, count, at)) = self.find(tag)? else { return Ok(Vec::new()) };
        let size = match kind { 1 | 7 => 1, 3 => 2, 4 => 4, _ => return Err(cut_short()) };
        let bytes = self.file.slice(at, count.checked_mul(size).ok_or_else(cut_short)?)?;
        (0..count).map(|index| match size {
            1 => Ok(bytes[index] as usize),
            2 => self.file.short(at + index * 2).map(usize::from),
            _ => self.file.long(at + index * 4).map(|value| value as usize),
        }).collect()
    }
    fn number(&self, tag: u16) -> Result<Option<usize>, Error> {
        // Only the first one is needed, and a damaged count must not cost time.
        let Some((kind, 1.., at)) = self.find(tag)? else { return Ok(None) };
        Ok(Some(match kind { 1 | 7 => self.file.slice(at, 1)?[0] as usize, 3 => self.file.short(at)? as usize, 4 => self.file.long(at)? as usize, _ => return Err(cut_short()) }))
    }
}

/// How the samples are stored.
#[derive(Clone, Copy)]
struct Layout { wide: bool, samples: usize, compression: usize, predictor: bool, big_endian: bool }

/// Part of the picture: a strip, or a tile. `samples` counts one plane only
/// when the colours are stored apart.
struct Chunk { left: usize, width: usize, rows: usize, samples: usize, plane: usize, offset: usize, length: usize }

fn unpack(bytes: &[u8], compression: usize, expected: usize) -> Result<Vec<u8>, Error> {
    let mut output = Vec::with_capacity(expected);
    match compression {
        1 => output.extend_from_slice(bytes.get(..expected).ok_or_else(cut_short)?),
        5 => {
            // One more byte than asked for is never read, whatever the file says.
            output.resize(expected, 0);
            let mut decoder = weezl::decode::Decoder::with_tiff_size_switch(weezl::BitOrder::Msb, 8);
            let (mut read, mut written) = (0, 0);
            while written < expected {
                let step = decoder.decode_bytes(&bytes[read..], &mut output[written..]);
                read += step.consumed_in;
                written += step.consumed_out;
                match step.status {
                    Ok(weezl::LzwStatus::Ok) if step.consumed_in + step.consumed_out > 0 => {}
                    _ => break,
                }
            }
            output.truncate(written);
        }
        8 | 32946 => { flate2::read::ZlibDecoder::new(bytes).take(expected as u64).read_to_end(&mut output).map_err(|_| cut_short())?; }
        32773 => {
            let mut at = 0;
            while output.len() < expected {
                let head = *bytes.get(at).ok_or_else(cut_short)? as i8;
                at += 1;
                if head >= 0 {
                    let count = head as usize + 1;
                    output.extend_from_slice(bytes.get(at..at + count).ok_or_else(cut_short)?);
                    at += count;
                } else if head != -128 {
                    let value = *bytes.get(at).ok_or_else(cut_short)?;
                    output.extend(std::iter::repeat_n(value, 1 + head.unsigned_abs() as usize));
                    at += 1;
                }
            }
            output.truncate(expected);
        }
        _ => return Err(unsupported("This TIFF file is compressed in a way DarkSlide does not read. Save it uncompressed, or with LZW or ZIP compression.")),
    }
    if output.len() < expected { return Err(cut_short()); }
    Ok(output)
}

impl Layout {
    fn read(&self, file: &File, chunk: &Chunk) -> Result<Vec<u16>, Error> {
        let row = chunk.width * chunk.samples;
        let expected = row * chunk.rows * if self.wide { 2 } else { 1 };
        // The last strip of some files says it is longer than the file.
        let end = chunk.offset.saturating_add(chunk.length).min(file.bytes.len());
        let bytes = unpack(file.bytes.get(chunk.offset..end).ok_or_else(cut_short)?, self.compression, expected)?;
        let mut codes: Vec<u16> = if !self.wide { bytes.iter().map(|byte| *byte as u16).collect() }
            else if self.big_endian { bytes.chunks_exact(2).map(|pair| u16::from_be_bytes([pair[0], pair[1]])).collect() }
            else { bytes.chunks_exact(2).map(|pair| u16::from_le_bytes([pair[0], pair[1]])).collect() };
        if self.predictor {
            let mask = if self.wide { 0xffff } else { 0xff };
            for row in codes.chunks_exact_mut(row) {
                for index in chunk.samples..row.len() { row[index] = row[index].wrapping_add(row[index - chunk.samples]) & mask; }
            }
        }
        Ok(codes)
    }
}

pub fn decode(bytes: &[u8]) -> Result<Tiff, Error> {
    let big_endian = match bytes.get(..4) {
        Some([b'I', b'I', 42, 0]) => false,
        Some([b'M', b'M', 0, 42]) => true,
        Some([b'I', b'I', 43, 0] | [b'M', b'M', 0, 43]) => return Err(unsupported("BigTIFF files are not supported. Save the scan as an ordinary TIFF.")),
        _ => return Err(unsupported("This is not a TIFF file.")),
    };
    let file = File { bytes, big_endian };
    // Scanner software often stores a small picture first: take the largest.
    let (mut at, mut best) = (file.long(4)? as usize, None);
    for _ in 0..MAX_PICTURES {
        if at == 0 { break; }
        let Ok(count) = file.short(at) else { break };
        let tags = Tags { file: &file, at, count: count as usize };
        if let (Ok(Some(width)), Ok(Some(height))) = (tags.number(256), tags.number(257)) {
            let area = width.saturating_mul(height);
            if area > 0 && best.as_ref().is_none_or(|(_, _, _, largest)| area > *largest) { best = Some((tags, width, height, area)); }
        }
        let Ok(next) = file.long(at + 2 + count as usize * 12) else { break };
        at = next as usize;
    }
    let Some((tags, width, height, _)) = best else { return Err(cut_short()) };
    fits(width, height)?;

    let bits = tags.numbers(258)?;
    let samples = tags.number(277)?.unwrap_or(bits.len().max(1));
    let photometric = tags.number(262)?.unwrap_or(2);
    let colors = if photometric == 2 { 3 } else { 1 };
    let format = tags.number(339)?.unwrap_or(1);
    if bits.iter().any(|bits| *bits > 16) || format == 3 { return Err(unsupported("32-bit TIFF files are not supported. Save the scan as a 16-bit TIFF.")); }
    let same = bits.first().is_some_and(|first| (*first == 8 || *first == 16) && bits.iter().all(|bits| bits == first));
    if !same || photometric > 2 || format == 2 || !(colors..=8).contains(&samples) {
        return Err(unsupported("This kind of TIFF is not supported. Save the scan as an 8- or 16-bit RGB or greyscale TIFF."));
    }
    let predictor = tags.number(317)?.unwrap_or(1);
    if predictor > 2 { return Err(unsupported("This TIFF file is compressed in a way DarkSlide does not read. Save it uncompressed, or with LZW or ZIP compression.")); }
    let wide = bits[0] == 16;
    let layout = Layout { wide, samples, compression: tags.number(259)?.unwrap_or(1), predictor: predictor == 2, big_endian };

    let planar = samples > 1 && tags.number(284)?.unwrap_or(1) == 2;
    let tile = tags.number(322)?.zip(tags.number(323)?);
    let [offsets, lengths] = if tile.is_some() { [324, 325] } else { [273, 279] }.map(|tag| tags.numbers(tag));
    let (offsets, lengths) = (offsets?, lengths?);
    let (chunk_width, chunk_rows) = tile.unwrap_or((width, tags.number(278)?.unwrap_or(height).min(height)));
    // A tile may reach over the edge of the picture, but not by much.
    if chunk_width == 0 || chunk_rows == 0 || chunk_width > MAX_SIDE + 1024 || chunk_rows > MAX_SIDE + 1024 { return Err(cut_short()); }
    let (across, down) = (width.div_ceil(chunk_width), height.div_ceil(chunk_rows));
    // Infrared and opacity are left out.
    let planes = if planar { colors } else { 1 };
    // Old files leave out the length of a single uncompressed strip.
    let single = lengths.is_empty() && offsets.len() == 1 && layout.compression == 1;
    if offsets.len() < across * down * planes || !single && lengths.len() < across * down * planes { return Err(cut_short()); }

    let stride = width * 3;
    let mut data = vec![0u16; stride * height];
    let (scale, invert) = (if wide { 1 } else { 257 }, if photometric == 0 { 0xffff } else { 0 });
    data.par_chunks_mut(stride * chunk_rows).enumerate().try_for_each(|(band, output)| {
        for plane in 0..planes {
            for column in 0..across {
                let index = (plane * down + band) * across + column;
                let (left, top) = (column * chunk_width, band * chunk_rows);
                let chunk = Chunk {
                    left, width: chunk_width, rows: if tile.is_some() { chunk_rows } else { chunk_rows.min(height - top) },
                    samples: if planar { 1 } else { layout.samples }, plane,
                    offset: offsets[index], length: if single { usize::MAX } else { lengths[index] },
                };
                let codes = layout.read(&file, &chunk)?;
                let columns = chunk.width.min(width - chunk.left);
                for (row, output) in output.chunks_exact_mut(stride).enumerate() {
                    let input = &codes[row * chunk.width * chunk.samples..];
                    for x in 0..columns {
                        let pixel = &mut output[(chunk.left + x) * 3..][..3];
                        let code = |channel: usize| (input[x * chunk.samples + channel] * scale) ^ invert;
                        if planar && colors == 3 { pixel[chunk.plane] = code(0); }
                        else if colors == 3 { for (channel, value) in pixel.iter_mut().enumerate() { *value = code(channel); } }
                        else { pixel.fill(code(0)); }
                    }
                }
            }
        }
        Ok::<(), Error>(())
    })?;

    let icc = match tags.find(34675)? { Some((_, length, at)) if length > 4 => file.slice(at, length).ok().map(<[u8]>::to_vec), _ => None };
    Ok(Tiff { width, height, data, orientation: tags.number(274).ok().flatten().map(|value| value as u16), icc })
}

/// The profile the app writes into sRGB files. `cliProfile.test.ts` compares them.
const SRGB: &[u8] = include_bytes!("../data/srgb.icc");

/// An uncompressed 16-bit RGB file with an sRGB profile, the same as the app's.
pub fn encode(output: &mut impl Write, data: &[u16], width: usize, height: usize) -> io::Result<()> {
    const TAGS: usize = 14;
    let length = data.len() * 2;
    let first = 8 + 2 + TAGS * 12 + 4;
    let extra = 6 + 8 + 8 + SRGB.len() + SRGB.len() % 2;
    let long = |value: usize| u32::try_from(value).map_err(|_| io::Error::other("the picture is too large for a TIFF file"));
    long(first + extra + length)?;
    let (bits, horizontal, vertical, profile) = (first, first + 6, first + 14, first + 22);
    let mut head = Vec::with_capacity(first + extra);
    head.extend_from_slice(b"II*\0\x08\0\0\0");
    head.extend_from_slice(&(TAGS as u16).to_le_bytes());
    for (tag, kind, count, value) in [
        (256u16, 4u16, 1, width), (257, 4, 1, height), (258, 3, 3, bits), (259, 3, 1, 1), (262, 3, 1, 2), (273, 4, 1, first + extra),
        (277, 3, 1, 3), (278, 4, 1, height), (279, 4, 1, length), (282, 5, 1, horizontal), (283, 5, 1, vertical), (284, 3, 1, 1), (296, 3, 1, 2),
        (34675, 7, SRGB.len(), profile),
    ] {
        head.extend_from_slice(&tag.to_le_bytes());
        head.extend_from_slice(&kind.to_le_bytes());
        head.extend_from_slice(&long(count)?.to_le_bytes());
        head.extend_from_slice(&long(value)?.to_le_bytes());
    }
    head.extend_from_slice(&[0; 4]);
    for _ in 0..3 { head.extend_from_slice(&16u16.to_le_bytes()); }
    for _ in 0..2 { for part in [72u32, 1] { head.extend_from_slice(&part.to_le_bytes()); } }
    head.extend_from_slice(SRGB);
    head.resize(first + extra, 0);
    output.write_all(&head)?;
    let mut bytes = Vec::with_capacity(1 << 20);
    for part in data.chunks(1 << 19) {
        bytes.clear();
        bytes.extend(part.iter().flat_map(|code| code.to_le_bytes()));
        output.write_all(&bytes)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::unpack;

    /// The example in Apple's description of PackBits.
    #[test]
    fn packbits_repeats_and_copies() {
        let packed = [0xfe, 0xaa, 0x02, 0x80, 0x00, 0x2a, 0xfd, 0xaa, 0x03, 0x80, 0x00, 0x2a, 0x22, 0xf7, 0xaa];
        let plain = [&[0xaa; 3][..], &[0x80, 0x00, 0x2a], &[0xaa; 4], &[0x80, 0x00, 0x2a, 0x22], &[0xaa; 10]].concat();
        assert_eq!(unpack(&packed, 32773, 24).unwrap(), plain);
        assert!(unpack(&packed, 32773, 25).is_err());
    }
}
