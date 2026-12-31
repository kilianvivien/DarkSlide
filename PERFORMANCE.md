# Imaging performance improvements

This change updates Rawler to 0.8, Tauri and its matching plugins to 2.12,
React to 19.3, and Vite to 8.3. The Vite browser target remains the previous
ES2020/Chrome 87/Safari 14 floor. CI uses Node 24. Rust requires 1.90 or newer.
The lockfiles are part of the change; image 0.25 and UTIF 3.1 remain in place.

## Changes

- Native RAW decode reuses one mapped source and decoder for image and metadata.
  It avoids the old metadata analyzer's dummy decode and whole-file hash.
  Camera-native encoding uses Rayon; little-endian IPC packing copies contiguous
  u16 bytes without serializing individual samples.
- On desktop, ordinary RAW imports send a 68-byte header, reduced previews,
  sampled pixels and a scanner trace. Rust retains the original scan in a
  300 MiB least-recently-used cache. One larger scan can occupy it alone.
  A sleeping frame retains its path and correction snapshot. Reads check
  file size and modification time before reusing the scan.
- At full resolution the worker requests a turned rectangle for the screen,
  GPU export tiles, pickers and dust review. Levelling and 8-bit repairs
  still use a temporary RGBA canvas to match WebKit interpolation, alpha and
  repair order. Resized and LUT-based high-depth exports receive transformed
  float rows in bands of at most 256 before worker conversion.
- The full RAW transport remains available for calibration, legacy analysis,
  missing native measurements, scans up to 2048 pixels on the long side and
  scans over the 60 MP worker high-depth limit. An unavailable native command
  can also trigger a worker fallback.
- The interface describes a conversion once, as a recipe in JSON: settings,
  film, lab style, analysis and colour spaces. `Recipe::resolve` in Rust turns it
  into the 93 numbers and curve tables that the desktop app, the browser and the
  WebGPU shader all use. The main thread loads the same module when the app opens.
- Rust does the whole conversion, LUTs, embedded ICC profiles, noise reduction,
  sharpening and histogram included. There is no TypeScript version. Without
  WebAssembly the app says so. Large WASM instances are released after export
  because linear memory cannot shrink.
- Without WebGPU the desktop worker sends RGBA previews and the recipe to Rust.
- Tone edits reuse immutable preview pixels and the GPU source upload. Worker
  epochs, document identities, geometry, and dust marks invalidate the relevant
  caches. Dust repair survives tone changes; analysis caches evict oldest entries.
- 16-bit PNG output streams compressed scanlines; TIFF output quantizes bounded
  row strips into Blob parts. Native folder saves use binary IPC rather than a
  JSON array of every byte. JPEG and 8-bit PNG retain browser-native encoding.
- Settings and batch dialogs load on first use and remain mounted afterward.
  Production main JavaScript is approximately 903 KB, with separate 47 KB settings
  and 31 KB batch chunks. The Rust core is a separate WASM asset of 918 KB (301 KB gzip).

## TIFF correctness

The supplied Pixelmator TIFF scans contain 8-bit Display P3 RGB with an embedded
profile. The old pipeline transformed the orange negative into sRGB before
inverting it. Out-of-gamut negative channels could clip at that stage, producing
an artificial blue band. Color negatives from Display P3 now invert in their
source primaries and transform the positive into the requested output profile.
Film-base sampling, analysis, TypeScript, Rust, and GPU parameters follow that
same order. sRGB/RAW, slides, LUT conversions, and monochrome profiles retain
their previous behavior.

The automatic base guard also detects a P3 estimate that suppresses two channels
across most of the frame while a surviving third channel hides the failure.
It falls back to the existing conservative bright-percentile reference rather
than changing a manually selected base or color balance. Img596 demonstrates
this case. The flag's flattened red was resolved by the user's lower contrast;
the contrast controls and defaults are unchanged.

The minaret TIFF still benefits from manual white balance and tone corrections.
Its rendered 8-bit source cannot be expected to match the camera-native NEF
exactly. This change does not apply a scan-specific color preset or claim to
recover data clipped while the TIFF was created.

## Desktop RAW engine, 1.4.0

Measured on the development Mac in a separate Tauri build. The baseline was
`da2f4ac`. Each trial exported eight 24 MP negatives twice with automatic
crop and dust repair to 16-bit TIFF. Memory is the combined peak across the
app and WebKit. All 16 files matched byte for byte.

| Trial | Two passes | Peak MB |
| --- | ---: | ---: |
| Baseline | 15.97 s | 2035 |
| Header and overview | 14.74 s | 1469 |
| One decode ahead, all preview levels | 11.68 s | 1662 |
| One decode ahead, only batch analysis levels | 10.83 s | 1448 |

A repeat with the final region and recovery changes took 11.36 seconds and
peaked at 1558 MB. The last trial transfers only the 512 and 1024 levels for files without an
open tab. Normal tabs retain the display pyramid. The desktop comparison on
one rotated, cropped frame covered levelled and unlevelled views, both
pickers, both dust close-ups, legacy analysis, JPEG, 8-bit TIFF, resized
16-bit TIFF and a LUT export. Each matched its own baseline with GPU
rendering enabled and disabled. On six sleeping frames with the next scan decoded ahead, a 2048-pixel
render took 189–209 ms when the worker repeated calibration and 87–106 ms
when it reused the saved calibration. All six matched the preview, crop and
dust results from before sleep. Timings cover the client render call after
prefetch, excluding display presentation.

### 36-frame desktop check, 24 December 2026

The isolated macOS build exported 36 RAW files with automatic crop and dust
repair to 16-bit TIFF twice per launch. All 144 files matched the corresponding
first-pass output byte for byte.

| Launch | First pass | Immediate repeat | Combined peak |
| --- | ---: | ---: | ---: |
| 1 | 27.23 s | 178.45 s | 1,564 MB |
| 2 | 26.18 s | 72.73 s | 1,554 MB |

Both launches met the 3 GB memory target. Only the first passes met the
60-second time target. During a separate background reproduction, macOS
scheduled all native CPU time at background priority. Performance-core use
fell from 74% to zero. Bringing the window forward restored normal speed.

### Export activity and worker improvements

On macOS, a user-initiated activity covers the entire batch, including
preparation and the gaps between files. Nested exports share the activity.
The last release ends it, and reloading the main webview resets it. The
activity allows idle system sleep. WebKit keeps its default scheduling policy.

The worker now sorts only the accepted density samples in double precision
and measures the fallback film base only if the first estimate crushes the
image. Batch processing no longer renders a display preview just to obtain
a highlight estimate. Auto analysis and export both measure highlights from
the same fixed preview with the appropriate settings.

| Isolated desktop trial, 36 frames | First pass | Immediate repeat |
| --- | ---: | ---: |
| 4447685, foreground | 25.63 s | 25.64 s |
| Native activity alone, hidden, experimental build | 26.65 s | 49.15 s |
| Activity and worker changes, hidden | 23.75 s | 40.21 s |
| Activity and worker changes, foreground | 23.10 s | 23.60 s |

All 144 updated TIFFs matched the corresponding 4447685 foreground files
byte for byte. The hidden run retained performance-core access throughout.
WebKit analysis still slowed on the repeat. Its median density-balance time
went from 25 to 102 ms per frame, excluding the first four frames of each
pass. These trials used lightweight CPU sampling. The earlier memory
measurements used a separate footprint sampler.

## Measured results

Measurements on the repository's real scans on the development Mac:

| Work | Previous/reference | Updated | Result |
| --- | ---: | ---: | --- |
| Img1875 NEF native decode + binary packing, warm runs | 527–538 ms | 252–256 ms | about 2.1× faster |
| Img1647 NEF native decode + binary packing, warm runs | — | 255–256 ms | second real-file check |
| 24 MP Img1875 float color pipeline, Node TypeScript vs WASM | 8.28 s | 6.35 s | 1.30× faster, maximum sample error 0 |
| Img1875 TIFF decode | — | 356 ms | ICC recognized as Display P3 |

The native comparison combines the pipeline changes and the Rawler upgrade;
it does not isolate the upgrade alone. The old implementation was reproduced
in a temporary Rawler 0.7.2 crate with current compatible transitive dependencies.
RAW demosaic samples intentionally differ: Rawler 0.8 fixes PPG artifact math.
Approximately 36.4% of sensor RGB samples differ, with mean absolute difference
98.2 out of 65535. Dimensions and orientation agree. A zero-error claim applies
to TypeScript/WASM processing of the *same* decoded input, not old/new demosaic.
These stage timings are not whole-app latency predictions.

## Reproduce

The generated WASM asset is checked in so normal web builds do not need Cargo.
After changing the Rust kernels, rebuild and run parity tests:

```sh
rustup target add wasm32-unknown-unknown
cargo install wasm-bindgen-cli --version 0.2.130 --locked
npm run build:kernels
npm run test -- src/utils/imageKernels.test.ts
cargo test --locked -p darkslide-core
cargo test --locked -p darkslide-core --all-features
```

CI rebuilds the kernels before type checking and JavaScript tests so source and
binary cannot silently drift. The core depends on `libm`, `serde` and `serde_json`, and on `rayon` for the desktop.
Rust is one workspace: `darkslide-core` (pixels), `darkslide-raw` (camera files),
`darkslide-wasm` (the browser module), `darkslide-raw-wasm` (the browser's RAW reader) and `src-tauri` (the desktop app). All are
built into `target/` at the root.

To measure native RAW stages and save the exact worker payload:

```sh
cargo run --locked --release -p darkslide \
  --example raw_performance -- Resources/Realscans/Img1875.nef /tmp/darkslide-Img1875.rawipc
```

To compare the full-resolution reference and Rust processing and inspect TIFF
metadata, run the opt-in test (skipped in the normal suite):

```sh
DARKSLIDE_PERFORMANCE_RAW=/tmp/darkslide-Img1875.rawipc \
DARKSLIDE_PERFORMANCE_TIFF=Resources/Realscans/Img1875.tiff \
npm run test -- --reporter=verbose src/utils/performance.test.ts
```

The regular tests cover 16-bit flat-field parity, built-in input/output profiles,
negative/slide and B&W processing, geometry edges, PNG decompression and TIFF
byte parity, RAW ownership/recovery, transfer fallback, dust cache invalidation,
and GPU upload reuse. Verify the native app too: import a real NEF, adjust tone,
and export 16-bit TIFF/PNG; browser mocks cannot validate WebKit IPC behavior.

## Verification in this checkout

Type checking, ESLint, 923 JavaScript tests (plus one intentionally skipped
opt-in benchmark), 12 native tests, two kernel tests, production web build, and
macOS app bundling passed. The rebuilt desktop app imported Img1875.nef and
saved a 6048 × 4032 TIFF with 16 bits per channel and a 516-byte ICC profile.
Automatic native folder saving has unit coverage; its separate desktop UI
smoke check was not completed before the requested wrap-up.

## Native 16-bit exports

In the desktop app, 16-bit TIFF and PNG exports of RAWs are made in Rust. A
24 MP TIFF takes 0.25 to 0.31 s instead of 0.84 s, a PNG 0.45 s instead of
4.5 s (M4 Pro, saving not included). `npm run bench:export` compares both ways
sample by sample on the bench scans.

## Second pass

Run `npm run bench:speed` to time the heavy stages on a synthetic 24 MP
negative. It needs no scans and prints a hash of every result, so a change that
should not alter pixels can be checked by comparing hashes.

| Stage, 6048 × 4032 | Before | After | Result |
| --- | ---: | ---: | --- |
| 16-bit export: colour conversion (WASM) | 16.9 s | 2.8 s | within one 16-bit step |
| 16-bit export: unrotated or quarter-turn geometry | 1054 ms | 209 ms | identical unrotated |
| 16-bit export: TIFF encoding | 999 ms | 768 ms | identical |
| 16-bit export: PNG encoding | 5.2 s | 4.5 s | identical pixels |
| Import: 16-bit to 8-bit preview | 708 ms | 129 ms | identical |
| Import: 16-bit TIFF decode | 1252 ms | 509 ms | identical |
| RAW demosaic, synthetic mosaic | 910 ms | 645 ms | identical |
| Preview without a GPU, 2048 px | 2037 ms | 366 ms | identical |

Measured on a 4-core Linux container with Node 22, best of up to three runs.
Real scans and the desktop app on macOS have not been measured yet.

- The conversion computed several powers and logarithms per sample. Up to the
  colour matrix each channel depends only on its own 16-bit code, so each result
  is now computed once and looked up. Later transfer curves are read from tables
  with 65536 steps per unit. Over 144 combinations of settings and colour spaces
  the largest difference was 0.55 of a 16-bit step, and at most 0.13% of samples
  rounded to the neighbouring code.
- Quarter turns copy samples instead of resampling them. This also removes black
  pixels that rounding left along the edges of 16-bit exports turned by 90, 180
  or 270 degrees.
- The demosaic filters whole rows at a time, which lets the compiler use vector
  instructions. The order of additions per pixel is unchanged.

## Third pass

Measured on an M4 Pro. Repair times are from Node, the rest from Chrome, on a
real 24 MP scan unless noted. The desktop app has not been measured yet.
For whole 16-bit exports, "before" already includes the faster conversion, so
the full gain is about 1.6 s larger.

| Work, 6048 × 4032 | Before | After | Pixels |
| --- | ---: | ---: | --- |
| Conversion, 16-bit | 1.97 s | 0.37 s | identical |
| Conversion with noise reduction and sharpening | 3.2 s | 0.6 s | identical |
| Repair, 12 long diagonal scratches (synthetic) | 24.8 s | 2.8 s | identical |
| Repair, 150 mixed marks (synthetic) | 885 ms | 417 ms | identical |
| Whole 16-bit TIFF export | about 1.8 s | 1.0 s | |
| Whole 16-bit PNG export | about 4.6 s | 3.4 s | |
| Whole JPEG export with a GPU | about 2.8 s | 0.4 s | |

- Full-size conversion is cut into bands and spread over up to six helper
  workers (`conversionPool.ts`). They run the same code as before, so LUT and
  ICC exports gain too. A band carries the extra rows that sharpening and noise
  reduction read. Without helpers, the image worker converts alone.
- Hair repair visits only pixels near the hair, not its whole bounding box.
- Metadata and color profile are added to the head of a JPEG or PNG without
  copying the pixels, and a profile the encoder wrote is not embedded again.
- An image converted on the GPU is compressed in the worker, not on the
  interface thread.
- The worker reports its steps while it works. The app shows them with a real
  progress bar, and a request that still reports no longer times out.

## Opening a whole roll

36 RAW files of 24 MP opened together in the desktop app, on a 24 GB Mac.
Figures are `footprint` values. The old combined values are sums per process,
and peaks of different processes need not fall at the same moment.

| | Before | After |
| --- | ---: | ---: |
| Rust process, settled / peak | 5.9 / 8.3 GB | 0.06 / 1.0 GB |
| Web content, settled / peak | 6.1 / 7.7 GB | 1.8 / 2.7 GB |
| All together, settled | about 12 GB | about 2 GB |
| All together, highest moment | not measured | about 3.6 GB |
| Frames that stay open | 8 | 40 |

- Only the last frames used keep their full-size pixels (3 by default, the
  "Memory Usage" setting). The others sleep: they keep their edits, analysis and
  a small picture, and read their file again when needed. Waking a frame takes
  about 0.7 s, and its kept picture shows at once. The stored film base and
  balance are applied again, never measured again. Preview, 16-bit TIFF and
  8-bit PNG were identical before and after sleeping, with crop, tilt and repair.
- The content security policy did not allow Tauri's own `ipc:` address. Tauri
  then silently sent every RAW as text, about 512 MB for each file, with copies
  on both sides. `connect-src` now allows it, and a test guards the setting.
- macOS kept large freed buffers inside the Rust process. Buffers of 1 MB and
  more now go straight back to the system (`large_buffers.rs`).
- One RAW is decoded at a time. A decode already uses every core.
- A contact sheet converts its frames one by one.

## Film base and dust in Rust

Measured in a desktop build on an M4 Pro, 8 frames of 24 MP, second of two runs.

| | Before | After |
| --- | ---: | ---: |
| Film base search | 424 ms | 6 ms |
| Dust search | 834 ms | 45 ms |
| RAW to first preview | 1.0 to 1.4 s | 0.7 s |
| Roll, per frame: open, crop, dust, 16-bit TIFF | 2.2 s | 1.0 s |

- The desktop app measures both on the RAW it has just decoded, on every core
  (`film_base.rs`, `dust_search.rs`).
- All 16 exported files are the same byte for byte. `npm run bench:analysis`
  compares every number of 8 searches on each bench scan.
- In 1.4 the browser, TIFF scans and any failure in Rust used TypeScript. Since
  1.5 they run the same Rust, see below.

## Film base and dust in Rust, in the browser too

Median over the 24 bench scans of 24 MP, one core, in Node on an M4 Pro.

| | TypeScript | WebAssembly |
| --- | ---: | ---: |
| Film base search | 236 ms | 46 ms |
| Trace for scanner dust | 88 ms | 30 ms |
| Dust search, first and next ones | 1280 ms | 440 and 276 ms |
| Repair of about 15 marks | 69 ms | 33 ms |

- From the button to the marks on screen a search takes 0.8 s in Chromium, Firefox
  and WebKit, and at most 1.9 s on a 120 MP JPEG.
- Marks, verdicts and repaired pixels are those of 1.4.0 on every scan, in 16 bits,
  reduced to 8 bits and as a JPEG. So are 16 exports of a packaged desktop build.
- The film base and the trace read a scan a few rows at a time, and a repair only
  the part around its mark. Only a dust search copies the whole scan; the memory
  is given back afterwards.
- The module the browser loads grew from 53 to 463 KB (165 KB compressed).

## Previews of a RAW in Rust

- Rust makes the smaller pictures of a RAW (`crates/darkslide-core/src/preview.rs`), in
  about 18 ms with the transfer. The worker runs the same code as WebAssembly
  when Rust cannot, and gives the same pixels.
- Up to 1024 px they equal WebKit's own on every pixel, so crop, flare, film
  base and tone are unchanged on the 24 bench scans. Larger ones, for the
  screen, are rounded instead of cut off: at most 1 in 255 apart for 93 to 99% of
  values, depending on the scan.
- Peak memory is 0.1 to 0.3 GB higher while the full pixels still go to the web
  view as well.

## Everything the import reads from a RAW, in one answer

- `read_overview` returns the smaller pictures, about 110,000 sampled pixels and
  the trace for scanner dust, in about 27 ms with the transfer. The import no
  longer measures anything on the full pixels.
- Channel balance and starting tone only ever read those samples
  (`src/utils/scanSamples.ts`). Rust picks them; the measuring itself stays in
  TypeScript, once, for every kind of file.
- Opening a RAW in the worker takes 130 ms instead of 180, so about 0.63 s to the
  first preview instead of 0.68.
- Same results on the 24 bench scans, and 16 roll exports the same byte for byte.

## Release checks for 1.4.0

Every pull request runs `npm run bench:quick`. It checks the Rust kernels, conversion consistency and scanner dust, then compares WebGPU and WASM on the 24 bundled sample tiles. Chrome must be available. The comparison fails above one code value of difference.

Before tagging a release, run `npm run bench:release` from the project root on the machine with the private negatives in `Resources/Bench/scans`. It rebuilds WASM, verifies each scan against the manifest, runs the film bench, and checks native analysis and export against the reference implementations. The scan bench reuses the local decoded cache. Refresh it after decoder changes. Read the report in `Resources/Bench/results/release-<version>/report.html` and review the quality metrics before shipping.

Commit the generated `evaluation/bench/release-check.json` with the tested sources. Run `node evaluation/bench/release.mjs --verify` to check the record without access to the private files. The release workflow checks the version, scan count and source digest before creating or updating a release. This guards against a stale run. CI relies on the local report because the private scans stay on the test machine. Keep the negatives, full reports and rendered images private.

The desktop roll test remains separate. Run it on an otherwise idle machine. File batches with automatic spot detection read three additional files before the first export to establish the four-frame reference for stationary dust. Only the small traces are kept after each file closes. A batch with fewer than four files or only scratch detection skips this extra work.

## A RAW in the browser

Measured on 31 December 2026 on an M4 Pro with 24 MP lossless NEFs.

The demosaic now reads the sensor row by row and makes the picture in bands. The
output is the same bit for bit on 24 scans. On the desktop, developing went from
about 230 to 145 ms, and peak memory from 1005 to 321 MB.

The browser runs the same reader as WebAssembly, on one core:

| | Chromium 161 | Firefox 157 | WebKit 27.2 |
| --- | --- | --- | --- |
| Read the file | 2.2 s | 2.3 s | 2.0 s |
| First preview (1024 px) | 2.9 s | 3.0 s | 2.6 s |
| Reader's WebAssembly memory | 358 MB | 358 MB | 358 MB |

- On all 24 scans (run in Node) samples are at most 1 of 65,535 away from the
  desktop's; memory was 349 to 363 MB.
- For one scan, in each engine, the exported 16-bit TIFF is at most 17 of 65,535
  away, and no 256 px tile differs on average.
- The browser needs a table for the sRGB curve: WebAssembly has no power
  function, and the replacement took almost half the time.
- Each file is read in a worker that is then ended, so its memory comes back.

## A roll in the browser

Measured on 31 December 2026 on an M4 Pro with 24 GB, with 24 MP lossless NEFs.
Memory is the resident memory of all the browser's processes, in MB.

At rest, with every frame at full size and with one:

| Open RAWs | Chromium 161 | Firefox 157 | WebKit 27.2 |
| --- | --- | --- | --- |
| 1 | 1021 | 1659 | 1310 |
| 2 | 1376 | 2052 | 2705 |
| 4 | 2139 | 2710 | 3490 |
| 8 | 3185 | 3835 | 4905 |
| 8, one at full size | 1492 | 1869 | 3864 |

Each engine ran its rows one after the other in one browser, and WebKit gives
little memory back in between. Its last row grew by 74 MB from its own start.

So a browser keeps one frame at full size and opens at most 8 RAWs; further files
wait in a queue. The others sleep: they keep their edits, their analysis and the
pictures up to 1024 px, which also make the contact sheet. A sleeping frame's
sheet and 16-bit export are the same, byte for byte, as when it was awake.

A 36-frame roll with a broken file in the middle, all three engines at once:

| | Chromium 161 | Firefox 157 | WebKit 27.2 |
| --- | --- | --- | --- |
| Opened two at a time | 128 s, up to 1420 MB | 149 s, up to 2470 MB | 103 s, up to 2743 MB |
| Convert Files, JPEG | 140 s, up to 1673 MB | 158 s, up to 2654 MB | 116 s, up to 3943 MB |

All 36 came out in order, none missing or double. The broken file was reported and
did not stop the rest, and a retry made no finished file again.

WebKit here is Playwright's build. In Safari 27.3.1 on the same Mac, a roll was opened
and converted by hand; nothing was measured there.

Not tested: Windows, Linux, phones, and computers with less memory. The limits are a guess for those.

Reproduce with `npm run build`, then `npm run bench:roll` and
`npm run bench:browser -- memory`.

## Conversion in Rust only

Measured on 31 December 2026 with `npm run bench:speed`: a synthetic 24 MP negative,
Node 24, one thread. Every result has the same hash as before, so the pixels are equal.

| Stage | Before | After |
| --- | ---: | ---: |
| Import: density balance | 38 ms | 14 ms |
| Import: starting tone | 9 ms | 3 ms |
| 16-bit export: colour | 1370 ms | 1357 ms |
| 16-bit export: colour, noise reduction, sharpening | 2600 ms | 2033 ms |
| 8-bit preview without WebGPU, 2048 px | 182 ms | 153 ms |
| The same with noise reduction and sharpening | 404 ms | 257 ms |

Conversions with a LUT or an embedded ICC profile used TypeScript in 1.4.0 and now
read the same tables as all others. In 1,500 random edits they differ from 1.4.0 by at
most 1 of 255 in 8 bits, and by up to 3 where strong sharpening enlarges it. Linear
16-bit output differs by up to 110 of 65535 in a few dark or steep samples.
