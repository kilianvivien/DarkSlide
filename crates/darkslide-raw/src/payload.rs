//! A scan as bytes, for the interface. JSON would turn a 24 MP picture into 72
//! million numbers to write and parse. Keep in sync with src/utils/rawImport.ts.
//!
//! ```text
//!   0..8    magic "DSRIPC01"
//!   8..10   version (u16)
//!  10..12   bits per sample (u16, always 16)
//!  12..16   width (u32)
//!  16..20   height (u32)
//!  20..22   EXIF orientation (u16, 0 = none)
//!  22       transfer (u8, 0 = sRGB)
//!  23       colour space (u8, 0 = sRGB, 1 = camera-native RGB, sRGB-encoded)
//!  24..32   sample count (u64, width * height * 3)
//!  32..68   camera RGB -> linear sRGB matrix (9 x f32, row-major; zero when
//!           the samples are already sRGB), applied after inversion
//!  68..72   focal length in mm (f32, 0 = unknown)
//!  72..76   aperture as an f-number (f32, 0 = unknown)
//!  76..140  lens name (UTF-8, filled up with zeros)
//! 140..204  camera maker and model (UTF-8, filled up with zeros)
//! 204..     RGB samples (u16 little-endian)
//! ```

use std::borrow::Cow;

use crate::RawScan;

const MAGIC: &[u8; 8] = b"DSRIPC01";
const VERSION: u16 = 4;
const NAME_BYTES: usize = 64;
pub const HEADER_BYTES: usize = 76 + 2 * NAME_BYTES;

pub fn header(scan: &RawScan) -> Result<Vec<u8>, String> {
    let expected = u64::from(scan.width).checked_mul(u64::from(scan.height)).and_then(|value| value.checked_mul(3))
        .ok_or("RAW dimensions overflowed.")?;
    if scan.data.len() as u64 != expected {
        return Err(format!("RAW decode produced {} samples for a {}x{} image.", scan.data.len(), scan.width, scan.height));
    }
    let mut bytes = Vec::with_capacity(HEADER_BYTES);
    bytes.extend_from_slice(MAGIC);
    bytes.extend_from_slice(&VERSION.to_le_bytes());
    bytes.extend_from_slice(&16_u16.to_le_bytes());
    bytes.extend_from_slice(&scan.width.to_le_bytes());
    bytes.extend_from_slice(&scan.height.to_le_bytes());
    bytes.extend_from_slice(&scan.orientation.unwrap_or(0).to_le_bytes());
    bytes.push(0);
    bytes.push(u8::from(scan.camera_to_srgb.is_some()));
    bytes.extend_from_slice(&expected.to_le_bytes());
    let optics = [scan.optics.focal_length.unwrap_or(0.0), scan.optics.aperture.unwrap_or(0.0)];
    for value in scan.camera_to_srgb.unwrap_or([0.0; 9]).into_iter().chain(optics) {
        bytes.extend_from_slice(&value.to_le_bytes());
    }
    for name in [scan.optics.lens.as_deref().unwrap_or(""), &scan.camera] {
        let end = bytes.len() + NAME_BYTES;
        // Never cut in the middle of a letter.
        for letter in name.chars() {
            if bytes.len() + letter.len_utf8() > end { break; }
            bytes.extend_from_slice(letter.encode_utf8(&mut [0; 4]).as_bytes());
        }
        bytes.resize(end, 0);
    }
    Ok(bytes)
}

pub fn samples(scan: &RawScan) -> Cow<'_, [u8]> {
    if cfg!(target_endian = "little") {
        Cow::Borrowed(bytemuck::cast_slice(&scan.data))
    } else {
        Cow::Owned(scan.data.iter().flat_map(|sample| sample.to_le_bytes()).collect())
    }
}

pub fn encode(scan: &RawScan) -> Result<Vec<u8>, String> {
    let mut bytes = header(scan)?;
    bytes.extend_from_slice(&samples(scan));
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Optics;

    fn scan() -> RawScan {
        RawScan {
            width: 2,
            height: 1,
            data: vec![0, 1, 0xABCD, 65535, 256, 2],
            orientation: Some(6),
            camera_to_srgb: Some([1.5, -0.25, -0.25, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0]),
            optics: Optics { lens: Some("Micro 60 mm".into()), focal_length: Some(60.0), aperture: Some(8.0) },
            camera: "Nikon Z f".into(),
        }
    }

    #[test]
    fn encodes_pixels_with_a_versioned_little_endian_header() {
        let scan = scan();
        let bytes = encode(&scan).expect("payload");
        let float = |at: usize| f32::from_le_bytes(bytes[at..at + 4].try_into().unwrap());

        assert_eq!(&bytes[0..8], b"DSRIPC01");
        assert_eq!(u16::from_le_bytes([bytes[8], bytes[9]]), 4);
        assert_eq!(u16::from_le_bytes([bytes[10], bytes[11]]), 16);
        assert_eq!(u32::from_le_bytes(bytes[12..16].try_into().unwrap()), 2);
        assert_eq!(u32::from_le_bytes(bytes[16..20].try_into().unwrap()), 1);
        assert_eq!(u16::from_le_bytes([bytes[20], bytes[21]]), 6);
        assert_eq!(bytes[23], 1);
        assert_eq!(u64::from_le_bytes(bytes[24..32].try_into().unwrap()), 6);
        assert_eq!([float(32), float(36), float(68), float(72)], [1.5, -0.25, 60.0, 8.0]);
        assert_eq!(&bytes[76..88], b"Micro 60 mm\0");
        assert_eq!(&bytes[140..150], b"Nikon Z f\0");
        assert_eq!(bytes.len(), HEADER_BYTES + 12);
        let samples: Vec<u16> = bytes[HEADER_BYTES..].chunks_exact(2).map(|pair| u16::from_le_bytes([pair[0], pair[1]])).collect();
        assert_eq!(samples, scan.data);
    }

    #[test]
    fn a_long_lens_name_is_cut_between_letters() {
        let mut scan = scan();
        scan.optics.lens = Some("é".repeat(40));
        let bytes = header(&scan).unwrap();
        assert_eq!(std::str::from_utf8(&bytes[76..140]).unwrap(), "é".repeat(NAME_BYTES / 2));
        scan.optics.lens = Some(format!("a{}", "é".repeat(40)));
        let bytes = header(&scan).unwrap();
        assert_eq!((bytes.len(), bytes[139]), (HEADER_BYTES, 0));
        assert!(std::str::from_utf8(&bytes[76..139]).is_ok());
    }

    #[test]
    fn refuses_a_wrong_number_of_samples() {
        assert!(encode(&RawScan { width: 2, height: 2, ..scan() }).is_err());
    }
}
