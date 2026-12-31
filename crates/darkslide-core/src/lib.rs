//! What DarkSlide does with pixels, for the desktop app and the browser alike.
//! No files, no network, no camera formats and no Tauri: callers bring the
//! pixels and take the result.

mod color;
mod conversion;
mod density;
pub mod develop;
pub mod dust_judge;
pub mod dust_search;
pub mod film_base;
pub mod films;
pub mod frame;
pub mod horizon;
mod math;
pub mod measure;
mod parallel;
mod pixels;
pub mod preview;
pub mod recipe;
pub mod repair;
pub mod scanner_dust;
pub mod spatial;

pub use color::{ColorSpace, InputProfile, Transfer};
pub use conversion::{flat_field, quarter_turn, sample_lut, transform, Conversion};
pub use pixels::{Channels, CoreError, Pixels, Sample};
