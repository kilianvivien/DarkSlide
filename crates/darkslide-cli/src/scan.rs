//! Opens a scan the way the app does.

use std::path::Path;

use darkslide_core::develop::{mirror, Origin, Scan};
use darkslide_core::{ColorSpace, InputProfile};
use darkslide_raw::{ReadOptions, Source};

use crate::error::Error;
use crate::{icc, tiff};

/// As in the app, `MAX_FILE_SIZE_BYTES`.
const MAX_BYTES: u64 = 500 * 1024 * 1024;

pub struct OpenScan {
    pub width: usize,
    pub height: usize,
    /// Mirrored if the file asks for it, not turned.
    pub data: Vec<u16>,
    pub origin: Origin,
    /// Quarter turns clockwise that set the picture upright.
    pub turns: u8,
    /// Maker and model, of a RAW.
    pub camera: Option<String>,
    /// Something the user should know about the result.
    pub warning: Option<&'static str>,
}

impl OpenScan {
    pub fn scan(&self) -> Result<Scan<'_>, Error> { Ok(Scan::new(&self.data, self.width, self.height, &self.origin)?) }
}

pub fn open(path: &Path) -> Result<OpenScan, Error> {
    let name = path.display();
    let failed = |error: std::io::Error| Error::File(format!("{name} cannot be read: {error}"));
    // Opened for reading only, here and in the decoders.
    let details = std::fs::File::open(path).and_then(|file| file.metadata()).map_err(failed)?;
    if !details.is_file() { return Err(Error::File(format!("{name} is not a file."))); }
    if details.len() > MAX_BYTES { return Err(Error::Unsupported(format!("{name} is larger than {} MB.", MAX_BYTES / 1024 / 1024))); }
    let extension = path.extension().map(|extension| extension.to_string_lossy().to_ascii_lowercase()).unwrap_or_default();
    match extension.as_str() {
        "tif" | "tiff" => from_tiff(tiff::decode(&std::fs::read(path).map_err(failed)?)?),
        "jpg" | "jpeg" | "png" | "webp" | "heic" | "avif" => {
            Err(Error::Unsupported(format!("The command line reads RAW and TIFF files, not {}. Open {name} in the app.", extension.to_uppercase())))
        }
        _ => from_raw(path),
    }
}

fn from_raw(path: &Path) -> Result<OpenScan, Error> {
    let raw = darkslide_raw::read(Source::Path(path), ReadOptions::default())?;
    tiff::fits(raw.width as usize, raw.height as usize)?;
    let origin = Origin::Camera { to_srgb: raw.camera_to_srgb, mirrored: is_mirrored(raw.orientation) };
    Ok(upright(raw.width as usize, raw.height as usize, raw.data, raw.orientation, OpenScan {
        width: 0, height: 0, data: Vec::new(), origin, turns: 0, camera: Some(raw.camera).filter(|camera| !camera.is_empty()), warning: None,
    }))
}

fn from_tiff(tiff: tiff::Tiff) -> Result<OpenScan, Error> {
    let known = tiff.icc.as_deref().map(icc::identify);
    let warning = matches!(known, Some(None)).then_some("The colour profile in this file is not understood. It was read as sRGB.");
    let profile = known.flatten().unwrap_or(InputProfile::Known(ColorSpace::Srgb));
    Ok(upright(tiff.width, tiff.height, tiff.data, tiff.orientation, OpenScan {
        width: 0, height: 0, data: Vec::new(), origin: Origin::File { profile }, turns: 0, camera: None, warning,
    }))
}

fn is_mirrored(orientation: Option<u16>) -> bool { matches!(orientation, Some(2 | 4 | 5 | 7)) }

/// As `mirrorFromExifOrientation` and `rotationFromExifOrientation` in `rawImport.ts`.
fn upright(width: usize, height: usize, mut data: Vec<u16>, orientation: Option<u16>, scan: OpenScan) -> OpenScan {
    if is_mirrored(orientation) { mirror(&mut data, width); }
    let turns = match orientation { Some(6 | 7) => 1, Some(3 | 4) => 2, Some(5 | 8) => 3, _ => 0 };
    OpenScan { width, height, data, turns, ..scan }
}
