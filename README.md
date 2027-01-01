<div align="center">
  <img src="./src-tauri/icons/icon.png" alt="DarkSlide app icon" width="112" height="112" />
  <h1>DarkSlide</h1>
  <p><strong>Bring your film negatives to life.</strong></p>
  <p>A free, open-source negative converter for your browser and desktop.<br />It measures your film, repairs the dust, and develops a whole roll on your own machine.</p>
  <p><strong><a href="https://darkslide.vercel.app">Try the web app →</a></strong> &nbsp; · &nbsp; <strong><a href="https://github.com/kilianvivien/DarkSlide/releases/latest">Download for desktop →</a></strong></p>
  <p><a href="#new-in-15">New in 1.5</a> · <a href="#features">Features</a> · <a href="#get-started">Get started</a> · <a href="#run-from-source">Run from source</a></p>
  <br />
  <img src="./.github/assets/screenshot.png" alt="DarkSlide 1.5 editor showing a converted RAW film scan, adjustment tools, histogram, and filmstrip" width="960" />
  <p><sub>A RAW camera scan of a CineStill 400D negative in the browser: turned upright, cropped and leveled automatically, with no other adjustment.</sub></p>
</div>

DarkSlide turns scanned **color and black & white film negatives** into positive images. Whether you shoot 35mm, 120, or large format, you can refine the conversion with film profiles and editing tools, repair dust and scratches, and export finished images or contact sheets.

Edits are non-destructive, and image processing stays on your machine. **No subscription. No cloud upload.**

## New in 1.5

The browser is now a real place to develop a roll, and the desktop app remembers your work.

<div align="center">
  <img src="./.github/assets/raw-auto-crop-level-1.5.0.jpg" alt="DarkSlide 1.5 running in a browser with a RAW negative open: Auto Crop has found the picture inside the film edge, and Auto proposes to level it by 0.8 degrees" width="820" />
  <p><sub>A RAW file open in the browser. Auto Crop found the picture, and Auto proposes a level from the horizon.</sub></p>
</div>

- **RAW files and whole rolls in your browser** — choose a roll once, and DarkSlide reads the files in order on your own machine and exports them in full-size 16-bit. Nothing to install, nothing uploaded.
- **Edits remembered for every scan** — on the desktop, close a finished negative and find it as you left it when you open it again, weeks later.
- **Auto Crop that finds the picture** — it follows the edge of the clear film. It is right on 61 of our 62 test scans, up from 34.
- **Automatic leveling** — one click finds the horizon and shows the result before you accept it.
- **Flat fields that match your setup** — keep one reference for each camera, lens, focal length, and aperture. Each scan gets the right one.
- **Contact sheets on paper** — lay out a roll on A4 or US Letter pages, ready to print.
- **One engine everywhere** — desktop and browser now share the same Rust code for film base, color, and dust. Your existing edits keep their look.

Read the [1.5.0 release notes](https://github.com/kilianvivien/DarkSlide/releases/tag/v1.5.0) for everything that changed.

## Features

### Develop your scans

- **Automatic conversion** — DarkSlide finds the clear film, measures its color, and fits exposure to each negative. Refine it with a film stock profile or your own film-base sample, and see every change immediately.

  <img src="./.github/assets/tiff-color-1.3.3-vs-1.4.0.jpg" alt="The same TIFF scan opened in DarkSlide 1.3.3, with a strong green cast, and in 1.4.0, with natural colors" width="640" />

  <sub>The same TIFF scan with no adjustments: version 1.3.3 on the left, 1.4.0 and later on the right.</sub>

- **Color and tonal controls** — exposure in real stops, contrast, black and white points, highlight protection, saturation, temperature, and tint. Auto white balance offers a quick starting point.
- **Precise curves** — shape individual channels or the overall tone with draggable points, fine adjustments, and exact input/output values.
- **Black & white conversion** — use dedicated film profiles or per-channel luminance mixing to control tonal separation. DarkSlide suggests it for monochrome scans and can convert the whole roll.
- **Scanning corrections** — film-base compensation, flat-field references matched to your capture setup, light-source settings for slides, and lab styles help tailor the conversion to your scan.
- **Reusable looks** — preview film profiles by hovering over them, save custom presets, organize them in folders, and share them as `.darkslide` files. Import `.cube` LUTs for conversion or export a preset as a LUT for other editing tools.

### Frame, inspect, and repair

- **Non-destructive crop and straighten** — common film ratios, edge and corner handles, ratio lock, and leveling from the horizon or a line you draw.
- **Automatic frame detection** — find the picture from the edge of the clear film, inside rebates and sprocket holes, and keep crop sizes consistent across a roll.
- **Dust, hair, and scratch repair** — clear dust and hairs are found and repaired automatically, doubtful ones are shown one by one for you to decide, and you can paint over anything else. Inspect what was removed and undo any repair. Dust on the scanner itself is recognized by comparing the frames of a roll.
- **Finishing tools** — sharpening and noise reduction, cursor-anchored zoom and pan, and before/after comparison.
- **Live histogram** — inspect channels, luminance percentiles, clipping warnings, and a logarithmic view while editing.

### Work through a roll and export

- **Filmstrip workflow** — open up to 40 frames from files or a folder, browse numbered frame thumbnails, and select multiple frames. Folder groups keep related scans together.
- **Colors matched across the roll** — frames opened from one folder share what they reveal about the film, so frames that are hard to measure alone come out right too. Choose a reference frame, or undo it in one click.
- **Sync selected frames** — share a look or film base across a roll while preserving each frame's crop and repairs. Add film stock metadata from Roll Info.
- **Flexible exports** — export the current frame, a selection, or all open frames with their individual edits. Save JPEG, WebP, PNG, or TIFF, including 16-bit PNG and TIFF output.
- **Batch conversion** — apply one shared recipe to files you haven't opened using **File → Convert Files**. If some files fail, the rest still finish and you can retry only those.
- **Edits that stay** — the desktop app remembers the last edit of up to 1,000 scans, and brings it back when you open the file again.
- **Pick up where you left off** — after a quit or crash, the desktop app offers to reopen your last frames with their edits.
- **Contact sheets** — build a grid from open frames or unopened files, in pixels or on A4 and US Letter pages, with a live preview before export.

## Browser or desktop

| | Browser | Desktop |
|---|---|---|
| Import scans | TIFF, JPEG, PNG, WebP, and DNG, CR3, NEF, ARW, RAF, and RW2 RAW camera scans | The same formats |
| RAW files | Read one at a time, about 2 seconds each; up to 8 open, the rest wait in a queue | Read faster, on every core; up to 40 open |
| Edits | Kept while the page is open; can be saved in a settings file | Remembered for every scan |
| Editing and output | Conversion, presets, crop, repairs, batch export, contact sheets | The same editing tools and export options |
| Integration | Runs directly in your browser | Native file dialogs, external-editor integration, and automatic signed updates |

**Scanning with a camera?** Both versions convert RAW negatives in the camera's own color space, with a decoder made for film, and export them in 16-bit. For whole rolls, the desktop app is much faster and remembers your edits. RAW in the browser was tested with 24 MP Nikon NEFs in Chromium, Firefox, and Safari on a Mac with 24 GB of memory; a computer with less memory may manage fewer. Nikon High Efficiency NEFs are not supported; choose Lossless compressed.

macOS builds run natively on Apple Silicon and Intel; Windows and Linux builds are experimental.

## Get started

[Open DarkSlide in your browser](https://darkslide.vercel.app), or choose an installer from the [latest desktop release](https://github.com/kilianvivien/DarkSlide/releases/latest).

| Platform | Installer | Status |
|---|---|---|
| macOS | Universal `.dmg` | Apple Silicon and Intel; not notarized |
| Windows | `.msi` or `.exe` | Experimental, unsigned |
| Linux | `.deb` or `.AppImage` | Experimental |

Windows and Linux builds are not yet production-tested; feedback is welcome.

**Your first conversion:**

1. **Import** a scan or folder and select a frame in the filmstrip.
2. **Develop** it. DarkSlide converts it automatically; try a film profile, then adjust color, tone, crop, and any repairs.
3. **Export** the finished frame, sync the look to other frames, or create a contact sheet.

### First launch on macOS

Pre-built macOS binaries are not notarized. To open the app:

1. Move DarkSlide to your **Applications** folder and try opening it once.
2. Go to **System Settings → Privacy & Security** and click **Open Anyway**.
3. Confirm the dialog. This only needs to be done once.

From 1.3.2, the desktop app updates itself from GitHub releases; copies of 1.3.1 or earlier need one manual download.

## Run from source

Requires Node.js 20.19+ or 22.12+ (CI uses Node 24). Desktop development also requires [Rust & Cargo](https://rustup.rs/), version 1.90 or newer.

```bash
git clone https://github.com/kilianvivien/DarkSlide.git
cd DarkSlide
npm install
npm run dev           # browser app on http://localhost:3000
```

For the desktop app:

```bash
npm run tauri:dev
```

Build and validate:

```bash
npm run build         # web production build → dist/
npm run tauri:build   # desktop production build
npm run typecheck
npm run lint
npm run test
```

**Stack:** React 19, TypeScript, Vite, Tailwind CSS, and Tauri. Image processing runs in Web Workers with WebGPU acceleration and a Rust core, compiled to WebAssembly for the browser; UTIF.js and rawler handle TIFF and RAW decoding. See [PERFORMANCE.md](./PERFORMANCE.md) for measurements and kernel build instructions.

## Acknowledgements

Thanks to [tdurieux](https://github.com/tdurieux), whose fork contributed ideas and code for the editor redesign, crop and straighten tools, histogram, RAW imports, and color-accuracy tooling, and to the open-source projects that power DarkSlide:

| Project | License |
|---|---|
| [React](https://react.dev/), [Vite](https://vitejs.dev/), [Tailwind CSS](https://tailwindcss.com/), [Motion](https://motion.dev/), [UTIF.js](https://github.com/photopea/UTIF.js) | MIT |
| [Tauri](https://tauri.app/) | MIT / Apache-2.0 |
| [Lucide](https://lucide.dev/) | ISC |
| [rawler](https://github.com/dnglab/dnglab) | LGPL-2.1 ([notice, source, and license](./public/third-party-licenses.txt)) |

The 126-format test image in [evaluation/online-samples](./evaluation/online-samples/README.md) is derived from a Wikimedia Commons photograph by Bigbear213 and licensed separately under CC BY-SA 4.0.

## License

DarkSlide is licensed under [MIT](./LICENSE).
