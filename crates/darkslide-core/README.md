# darkslide-core

What DarkSlide does with pixels: finding the film base, converting a negative,
finding and repairing dust, cropping, levelling. The desktop app, the browser and
the `darkslide` command run this same code. It opens no files, uses no network and
knows no camera formats: callers bring pixels and take the result.

The crate is private (`publish = false`). Its functions may change with any
version of DarkSlide.

## Examples

They draw their own negative, so they need no scan.

```sh
cargo run --release -p darkslide-core --example convert
cargo run --release -p darkslide-core --example list_doubtful_marks
cargo run --release -p darkslide-core --example repair_chosen_marks
```

`develop` is the way in for a whole scan. It takes the steps the app takes when it
opens one: `Scan::measure`, `Scan::find_dust`, `repair`, `Scan::recipe`,
`Scan::convert`. The other modules hold the single steps.

## What goes in and out

| | |
|---|---|
| Pictures | RGB with 16 bits. The single steps also take 8 bits and RGBA; opacity is carried along, never used. |
| Scan colours | sRGB, Display P3, Adobe RGB, linear sRGB, or a matrix with the sRGB curve or a plain gamma. |
| Result | `develop` gives sRGB. A `Recipe` can also ask for Display P3 or Adobe RGB. |
| Film | Colour and black-and-white negatives, and slides. |
| Places of marks | Shares of the width and height of the scan as stored. Radii are shares of its diagonal. |

A length that does not fit its size, a size of zero and an incomplete LUT are
errors (`CoreError`), not crashes.

## Tolerances

- The desktop app, the command and the browser use the same math functions
  (`libm`), so the same samples give the same measurements and marks.
- The number of cores never changes a result. The `parallel` feature only makes
  it faster.
- `tests/conversion-1.4.0.json` holds conversions recorded with DarkSlide 1.4.0.
  Results may differ from it by at most the tolerance written in
  `tests/conversion.rs`. The file is never recorded again to make a test pass.
- WebGPU computes with 32-bit numbers. Its previews may differ by 1 of 255.
- Only macOS on Apple silicon has been checked with real scans.

## Known limits

- `develop` converts the whole scan. It does not crop, level or resize, and does
  not use flat fields. Those are in `frame`, `horizon`, `preview` and
  `flat_field`.
- Dust on the scanner is found by comparing several scans (`scanner_dust`).
  `develop` looks at one, so it cannot find it.
- Dust search works best on sharp scans. What it is unsure about is in
  `DustReport::review`, and should not be repaired without asking.
