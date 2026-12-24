# DarkSlide 1.4.0 maintenance review

## Candidates for removal

This list is for Kilian to review before any deletions. The search covered the application, workers, tests, scripts, evaluation tools, desktop crate, examples and image kernels. A missing static reference is a reason to investigate. It cannot rule out a consumer outside this repository.

| Area | Candidates | Finding |
| --- | --- | --- |
| Entire modules | `src/components/DocumentThumbnail.tsx`, `src/hooks/useHistory.ts`, `src/utils/srgbIccProfile.ts` | No imports found. Check the filmstrip, per-tab history and embedded ICC profiles before removing them. |
| UI | `formatMemoryBadge`, `getMemoryBadgeTone`, `confirmDuplicateImport`, `SHORTCUT_ALT_MODIFIER`, `formatShortcut` | No callers found in the app or tests. |
| Conversion and storage | `CUBE_LUT_EXTENSION`, `QUICK_EXPORT_PRESET_LIMIT`, `readUint16Be`, `shouldUseDirectRawFilmBase`, `imageMetadata.__testExports` | No outside references found. Preserve the underlying preset limit and metadata helpers. |
| Module visibility | `buildProcessingParameters`, `mergeQuickExportPresets`, `createCropCacheKey`, `setBoundedCacheEntry`, `hasEmbeddedCropOrRotation`, `getQuarterTurns` | Used within their defining modules. Consider making them private. Keep the implementations. |
| Dependencies | `@testing-library/dom` | No direct production import. React Testing Library and user-event require it as a peer. Consider moving it to devDependencies. |
| Settings | None confirmed | Every ConversionSettings field has a reference. Persisted keys need a compatibility check even if the UI no longer writes them. |
| Rust | None confirmed | No unreferenced public functions identified in the desktop crate or kernels. Count IPC commands, examples and WASM bindings as consumers. Both release test builds passed. |

Keep `legacyAnalysis.ts`, the classic RAW decoder and `LEGACY_LAB_STYLE_PROFILES` for saved 1.3 edits. The TypeScript conversion path still handles parsed ICC profiles, cube LUTs and unavailable WASM. The native preview also falls back to it after an error.
