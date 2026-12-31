//! Rust copy of `traceScan` in `src/utils/scannerDust.ts`: change both together,
//! then run `npm run bench:analysis`. Sums keep the order they have there, so
//! that both give the same numbers.

use crate::parallel::*;
use crate::pixels::{check_table, CoreError, Pixels, Sample};

const GRID: f64 = 1500.0;
const STRIDE: usize = 2;
const RING_INNER: usize = 7;
const RING_OUTER: usize = 12;
const DETAIL_UNIT: f64 = 0.002;
const SPREAD_UNIT: f64 = 0.001;

fn round(value: f64) -> f64 { (value + 0.5).floor() }

/// `detail`, then `spread`. `table` is the density of each code.
pub fn trace<T: Sample>(pixels: &Pixels<T>, table: &[f32]) -> Result<(Vec<i8>, Vec<u8>), CoreError> {
    check_table::<T>(table)?;
    let (width, height) = (pixels.width(), pixels.height());
    let block = round(width.max(height) as f64 / GRID).max(1.0) as usize;
    let (columns, rows) = (width / block, height / block);
    let share = 1.0 / (block * block * 3) as f64;
    // Per row, the running sum of the values and of their squares.
    let mut sums = vec![[0f64; 2]; (columns + 1) * (rows + 1)];
    let line = columns + 1;
    sums[line..].par_chunks_mut(line).enumerate().for_each(|(y, running)| {
        let mut sum = [0f64; 2];
        for x in 0..columns {
            let mut value = 0f64;
            for row in 0..block {
                for pixel in pixels.run(x * block, y * block + row, block) {
                    let [r, g, b] = pixel.map(|code| table[code] as f64);
                    value += r + g + b;
                }
            }
            value *= share;
            sum = [sum[0] + value, sum[1] + value * value];
            running[x + 1] = sum;
        }
    });
    for at in line * 2..sums.len() {
        let above = sums[at - line];
        for (value, above) in sums[at].iter_mut().zip(above) { *value += above; }
    }
    let area = |x: usize, y: usize, reach: usize, i: usize| {
        let at = |x: usize, y: usize| sums[y * line + x][i];
        at(x + reach + 1, y + reach + 1) - at(x + reach + 1, y - reach) - at(x - reach, y + reach + 1) + at(x - reach, y - reach)
    };

    let (trace_width, trace_height) = (columns / STRIDE, rows / STRIDE);
    let mut detail = vec![0i8; trace_width * trace_height];
    let mut spread = vec![255u8; trace_width * trace_height];
    let count = ((RING_OUTER * 2 + 1).pow(2) - (RING_INNER * 2 + 1).pow(2)) as f64;
    detail.par_chunks_mut(trace_width.max(1)).zip(spread.par_chunks_mut(trace_width.max(1))).enumerate().for_each(|(y, (details, spreads))| {
        let row = y * STRIDE;
        if row < RING_OUTER || row + RING_OUTER >= rows { return; }
        for x in 0..trace_width {
            let column = x * STRIDE;
            if column < RING_OUTER || column + RING_OUTER >= columns { continue; }
            let ring = |i| (area(column, row, RING_OUTER, i) - area(column, row, RING_INNER, i)) / count;
            let mean = ring(0);
            let variance = ring(1) - mean * mean;
            details[x] = round((area(column, row, 1, 0) / 9.0 - mean) / DETAIL_UNIT).clamp(-127.0, 127.0) as i8;
            spreads[x] = round(variance.max(0.0).sqrt() / SPREAD_UNIT).min(255.0) as u8;
        }
    });
    Ok((detail, spread))
}

#[cfg(test)]
mod tests {
    use super::trace;
    use crate::{Channels, Pixels};

    #[test]
    fn a_dense_speck_stands_out_and_the_rim_says_nothing() {
        let table: Vec<f32> = (0..65536).map(|code| code as f32 / 65535.0).collect();
        let mut data = vec![20000u16; 200 * 120 * 3];
        for y in 59..62 { for x in 99..102 { data[(y * 200 + x) * 3..][..3].fill(30000); } }
        let (detail, spread) = trace(&Pixels::new(&data, 200, 120, Channels::Rgb).unwrap(), &table).unwrap();
        assert_eq!(detail.len(), 100 * 60);
        assert_eq!((detail[30 * 100 + 50], spread[30 * 100 + 50]), (76, 0));
        assert_eq!((detail[30 * 100 + 25], spread[0]), (0, 255));
    }

    #[test]
    fn tiny_scans_are_safe() {
        for (width, height) in [(1, 1), (2, 1), (1, 7)] {
            let data = vec![0u16; width * height * 3];
            let (detail, spread) = trace(&Pixels::new(&data, width, height, Channels::Rgb).unwrap(), &vec![0.5; 65536]).unwrap();
            assert!(detail.is_empty() && spread.is_empty());
        }
    }
}
