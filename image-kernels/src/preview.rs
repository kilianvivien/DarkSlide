//! Smaller 8-bit pictures of a 16-bit scan, for the preview and the analyses
//! that read one. The worker runs the same code, so a preview does not depend
//! on which side made it.
//!
//! They are made the way WebKit's canvas made them. Up to 1024 pixels, each one
//! is the nearest pixel of the scan, exactly as before: crop detection, flare
//! and the film base check read those and are tuned to them. Averaging finds
//! 14 good crops on the bench instead of 17. Larger ones are for the screen and
//! are read between the four nearest pixels.

const NEAREST_UP_TO: usize = 1024;

#[derive(Clone, Copy)]
struct Between { first: usize, second: usize, share: f32 }

fn between(index: usize, source: usize, target: usize, nearest: bool) -> Between {
    let middle = (index as f64 + 0.5) * (source as f64 / target as f64);
    if nearest {
        let first = (middle as usize).min(source - 1);
        return Between { first, second: first, share: 0.0 };
    }
    let position = middle - 0.5;
    let first = (position.max(0.0) as usize).min(source - 1);
    Between { first, second: (first + 1).min(source - 1), share: (position - first as f64).clamp(0.0, 1.0) as f32 }
}

/// The source rows that rows `first..first + count` of the result need.
fn source_rows(first: usize, count: usize, height: usize, target_height: usize) -> std::ops::Range<usize> {
    between(first, height, target_height, true).first.min(between(first, height, target_height, false).first)
        ..between(first + count - 1, height, target_height, false).second + 1
}

/// Writes rows from `first_row` on, as RGBA. `source` holds the RGB rows of the
/// scan from `source_first` on; it returns false when one it needs is missing.
pub fn downscale(source: &[u16], source_first: usize, size: [usize; 2], target: [usize; 2], first_row: usize, output: &mut [u8]) -> bool {
    let ([width, height], [target_width, target_height]) = (size, target);
    if target_width == 0 || target_height == 0 || target_width > width || target_height > height || output.is_empty() || output.len() % (target_width * 4) != 0 { return false; }
    let count = output.len() / (target_width * 4);
    if first_row + count > target_height { return false; }
    let needed = source_rows(first_row, count, height, target_height);
    if needed.start < source_first || source.len() < (needed.end - source_first) * width * 3 { return false; }
    let nearest = target_width.max(target_height) <= NEAREST_UP_TO;
    let columns: Vec<Between> = (0..target_width).map(|x| between(x, width, target_width, nearest)).collect();
    for (index, pixels) in output.chunks_exact_mut(target_width * 4).enumerate() {
        let y = between(first_row + index, height, target_height, nearest);
        let row = |row: usize| &source[(row - source_first) * width * 3..][..width * 3];
        let (upper, lower) = (row(y.first), row(y.second));
        for (pixel, x) in pixels.chunks_exact_mut(4).zip(&columns) {
            for c in 0..3 {
                let along = |row: &[u16]| {
                    let (a, b) = (row[x.first * 3 + c] as f32, row[x.second * 3 + c] as f32);
                    a + (b - a) * x.share
                };
                let (a, b) = (along(upper), along(lower));
                pixel[c] = ((a + (b - a) * y.share) / 257.0 + 0.5) as u8;
            }
            pixel[3] = 255;
        }
    }
    true
}

#[cfg(test)]
mod tests {
    use super::downscale;

    /// A row whose pixels are 0, 1, 2... times `step`, made `target` wide.
    fn ramp(width: usize, target: usize, step: usize) -> Vec<u8> {
        let source: Vec<u16> = (0..width * 3).map(|i| (i / 3 * step) as u16).collect();
        let mut output = vec![0u8; target * 4];
        assert!(downscale(&source, 0, [width, 1], [target, 1], 0, &mut output));
        output.chunks_exact(4).map(|pixel| pixel[0]).collect()
    }

    #[test]
    fn small_pictures_take_the_nearest_pixel() {
        assert_eq!(ramp(12, 4, 257), [1, 4, 7, 10]);
        assert_eq!(ramp(10, 4, 257), [1, 3, 6, 8]);
    }

    #[test]
    fn large_pictures_read_between_pixels() {
        // Every second pixel of 4096 would give even or odd values only.
        assert_eq!(ramp(4096, 2048, 16)[1000], ((2000.5 * 16.0) / 257.0 + 0.5) as u8);
        assert_eq!(ramp(3072, 2048, 20)[1001], (1501.75 * 20.0 / 257.0 + 0.5) as u8);
    }

    #[test]
    fn keeps_every_code_at_full_size() {
        let source: Vec<u16> = (0..65536u32 * 3).map(|i| (i / 3) as u16).collect();
        let mut output = vec![0u8; 65536 * 4];
        assert!(downscale(&source, 0, [65536, 1], [65536, 1], 0, &mut output));
        for (code, pixel) in output.chunks_exact(4).enumerate() { assert_eq!(pixel[0] as usize, (code * 255 + 32895) >> 16); }
    }

    #[test]
    fn strips_give_the_same_picture() {
        for (size, target) in [([61, 47], [23, 18]), ([2100, 47], [1500, 18])] {
            let stride = size[0] * 3;
            let source: Vec<u16> = (0..stride * size[1]).map(|i| (i * 7919 % 65536) as u16).collect();
            let mut whole = vec![0u8; target[0] * target[1] * 4];
            assert!(downscale(&source, 0, size, target, 0, &mut whole));
            for (index, expected) in whole.chunks(target[0] * 4 * 5).enumerate() {
                let rows = super::source_rows(index * 5, expected.len() / target[0] / 4, size[1], target[1]);
                let mut strip = vec![0u8; expected.len()];
                assert!(downscale(&source[rows.start * stride..rows.end * stride], rows.start, size, target, index * 5, &mut strip));
                assert_eq!(strip, expected);
            }
        }
    }

    #[test]
    fn refuses_sizes_that_do_not_fit() {
        assert!(!downscale(&[0; 12], 0, [2, 2], [4, 4], 0, &mut [0; 64]));
        assert!(!downscale(&[0; 6], 0, [2, 2], [1, 1], 0, &mut [0; 4]));
    }
}
