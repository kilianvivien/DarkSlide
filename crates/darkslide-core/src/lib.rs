//! What DarkSlide does with pixels, for the desktop app and the browser alike.
//! No files, no network, no camera formats and no Tauri: callers bring the
//! pixels and take the result.

mod conversion;
pub mod dust_search;
pub mod film_base;
mod parallel;
mod pixels;
pub mod preview;
// Used by the desktop engine only. The browser keeps the TypeScript versions.
pub mod repair;
pub mod scan_trace;
pub mod spatial;

pub use conversion::{flat_field, quarter_turn, transform, Conversion};
pub use pixels::{Channels, CoreError, Pixels, Sample};
