//! Pictures as the callers hold them, checked once when they come in.

use std::fmt;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CoreError {
    /// A width or height of zero.
    Empty,
    /// More samples than an address can count.
    TooLarge,
    WrongLength { expected: usize, actual: usize },
    /// Not one finite density per code.
    BadTable,
    BadDustRequest,
}

impl fmt::Display for CoreError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Empty => write!(f, "The picture has no pixels."),
            Self::TooLarge => write!(f, "The picture is too large."),
            Self::WrongLength { expected, actual } => write!(f, "The picture should have {expected} samples, not {actual}."),
            Self::BadTable => write!(f, "The density table is not valid."),
            Self::BadDustRequest => write!(f, "The dust search request is not valid."),
        }
    }
}

impl std::error::Error for CoreError {}

/// One value of one colour.
pub trait Sample: Copy + Send + Sync + 'static {
    /// How many values there are, and so the length of a density table.
    const CODES: usize;
    fn code(self) -> usize;
}

impl Sample for u8 {
    const CODES: usize = 256;
    #[inline(always)]
    fn code(self) -> usize { self as usize }
}

impl Sample for u16 {
    const CODES: usize = 65536;
    #[inline(always)]
    fn code(self) -> usize { self as usize }
}

/// Opacity is carried along and never read.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Channels { Rgb = 3, Rgba = 4 }

/// A picture whose length fits its size.
#[derive(Debug, Clone, Copy)]
pub struct Pixels<'a, T> { data: &'a [T], width: usize, height: usize, channels: Channels }

impl<'a, T: Sample> Pixels<'a, T> {
    pub fn new(data: &'a [T], width: usize, height: usize, channels: Channels) -> Result<Self, CoreError> {
        if width == 0 || height == 0 { return Err(CoreError::Empty); }
        let expected = width.checked_mul(height).and_then(|count| count.checked_mul(channels as usize)).ok_or(CoreError::TooLarge)?;
        if data.len() != expected { return Err(CoreError::WrongLength { expected, actual: data.len() }); }
        Ok(Pixels { data, width, height, channels })
    }

    pub fn width(&self) -> usize { self.width }
    pub fn height(&self) -> usize { self.height }

    /// The codes of one pixel.
    #[inline(always)]
    pub(crate) fn at(&self, x: usize, y: usize) -> [usize; 3] {
        let pixel = &self.data[(y * self.width + x) * self.channels as usize..][..3];
        [pixel[0].code(), pixel[1].code(), pixel[2].code()]
    }

    /// The codes of `count` pixels of a row, from `x` on.
    #[inline(always)]
    pub(crate) fn run(&self, x: usize, y: usize, count: usize) -> impl Iterator<Item = [usize; 3]> + 'a {
        let stride = self.channels as usize;
        self.data[(y * self.width + x) * stride..][..count * stride].chunks_exact(stride)
            .map(|pixel| [pixel[0].code(), pixel[1].code(), pixel[2].code()])
    }
}

pub(crate) fn check_table<T: Sample>(table: &[f32]) -> Result<(), CoreError> {
    if table.len() == T::CODES && table.iter().all(|value| value.is_finite()) { Ok(()) } else { Err(CoreError::BadTable) }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_picture_must_fit_its_size() {
        assert!(Pixels::new(&[0u8; 3], 1, 1, Channels::Rgb).is_ok());
        assert!(Pixels::new(&[0u16; 7 * 3 * 4], 7, 3, Channels::Rgba).is_ok());
        assert_eq!(Pixels::new(&[0u8; 0], 0, 5, Channels::Rgb).unwrap_err(), CoreError::Empty);
        for length in [0, 62, 64, 84] {
            assert_eq!(Pixels::new(&vec![0u16; length], 7, 3, Channels::Rgb).unwrap_err(), CoreError::WrongLength { expected: 63, actual: length });
        }
    }

    #[test]
    fn sizes_that_overflow_are_refused() {
        for (width, height) in [(usize::MAX, 2), (usize::MAX / 3, 2), (usize::MAX / 2, 1), (1 << (usize::BITS / 2), 1 << (usize::BITS / 2))] {
            assert_eq!(Pixels::new(&[0u8; 12], width, height, Channels::Rgb).unwrap_err(), CoreError::TooLarge);
        }
    }

    #[test]
    fn opacity_is_skipped() {
        let picture = [1u8, 2, 3, 99, 4, 5, 6, 99];
        let pixels = Pixels::new(&picture, 1, 2, Channels::Rgba).unwrap();
        assert_eq!(pixels.at(0, 1), [4, 5, 6]);
        assert_eq!(pixels.run(0, 0, 1).collect::<Vec<_>>(), [[1, 2, 3]]);
    }
}
