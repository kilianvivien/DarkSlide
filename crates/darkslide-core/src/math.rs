//! The few functions whose last digit depends on who wrote them. Taken from one
//! place, so that the desktop app and the browser get the same numbers. They
//! are also those JavaScript gave up to 1.4.

pub use libm::{atan2, cos, exp, log10, log2, pow, sin};

/// `Math.hypot`, as both V8 and JavaScriptCore compute it.
pub fn hypot(x: f64, y: f64) -> f64 {
    let most = x.abs().max(y.abs());
    if most == 0.0 { return 0.0; }
    let (a, b) = (x / most, y / most);
    (a * a + b * b).sqrt() * most
}

/// `Math.round`: halves go up.
pub fn round(value: f64) -> f64 { (value + 0.5).floor() }
