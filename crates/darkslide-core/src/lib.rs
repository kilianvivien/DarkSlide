//! What DarkSlide does with pixels, for the desktop app and the browser alike.
//! No files, no network, no camera formats and no Tauri: callers bring the
//! pixels and take the result.

mod conversion;
mod density;
pub mod dust_judge;
pub mod dust_search;
pub mod film_base;
mod math;
mod parallel;
mod pixels;
pub mod preview;
pub mod repair;
pub mod scanner_dust;
// Used by the desktop engine only. The browser keeps the TypeScript version.
pub mod spatial;

pub use conversion::{flat_field, quarter_turn, transform, Conversion};
pub use pixels::{Channels, CoreError, Pixels, Sample};
