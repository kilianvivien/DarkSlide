# darkslide

DarkSlide's engine as a command, without the app.

```sh
cargo build --release -p darkslide-cli
target/release/darkslide convert scan.nef -o picture.tif --dust
target/release/darkslide inspect scan.nef > scan.json
target/release/darkslide films
```

`convert` writes the finished picture, `inspect` prints the film base and the dust
marks as JSON, `films` lists the names `--preset` knows. `--preset` also takes a
`.darkslide` file saved in the app. Without it a scan is read as a colour negative.
The options are in `darkslide --help`.

The crate is private (`publish = false`) and not part of the DarkSlide downloads.

## Files

| | |
|---|---|
| RAW | Checked with losslessly compressed NEF files from a Nikon Z f. Other cameras that `rawler` knows should work, but were not checked. Nikon High Efficiency files are refused. |
| TIFF | 8 or 16 bits, RGB or greyscale; strips or tiles; uncompressed, LZW, ZIP or PackBits. |
| Not supported | JPEG, PNG and WebP (use the app), BigTIFF, 32-bit, palette and CMYK TIFF. |
| Limits | 500 MB, 120 megapixels and 18 000 pixels per side, as in the app. |
| Result | Uncompressed 16-bit TIFF in sRGB, with a profile, turned upright. |

A TIFF with several pictures gives its largest one. Infrared and opacity are left
out. A colour profile that is not understood is read as sRGB, with a note.

## Your files are safe

- The scan is opened for reading only. It cannot be the output, not even with
  `--force` or through a link.
- An existing file is replaced only with `--force`.
- The picture is written beside its place and moved there when complete. A failure
  leaves nothing behind; stopping the command can leave a hidden `.part` file.

| Code | Meaning |
|---|---|
| 0 | Done |
| 1 | A file cannot be read or written |
| 2 | Wrong command |
| 3 | Unsupported file |
| 4 | Damaged file |
| 5 | The output exists, or is the scan itself |

## The JSON of `inspect`

- `width` and `height` are those of the scan as stored. `quarterTurns` is how often
  `convert` turns it clockwise.
- `filmBase.sample` goes from 0 to 255 in the scan's own colours. `source` says
  where it was found and `confidence` how sure that is. `filmBase` is null when
  nothing usable was found.
- `dust.repair` holds the marks `--dust` repairs, `dust.review` the doubtful ones
  with the reason. Places are shares of the width and height before turning.

## Compared with the app

For a RAW or a 16-bit TIFF the file is the same, byte for byte, as the app's whole
frame with the same film, preset and dust repairs. This was checked in December
2026 against the desktop app on macOS: five NEF files and two TIFF files, each
plain, with dust repair, with three films, and with three saved presets that hold a
lab style, a light source, sharpening, noise reduction and a LUT.

For an 8-bit TIFF the app works and saves in 8 bits, and this command in 16. Seen
in 8 bits the two differ by at most 1 of 255, and by up to 20 inside a few repaired
marks. The browser version makes its small previews of a TIFF differently and may
measure it slightly differently. Windows and Linux were not checked.

What the app does and this command does not:

- It converts the whole scan: no automatic crop, no levelling. The framing saved in
  a preset is ignored.
- It uses no flat field.
- It reads one scan at a time, so it shares nothing across a roll and cannot tell
  dust on the scanner from dust on the film.
- Edits made in the app are not read.
