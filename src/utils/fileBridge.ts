import { withActivity } from './activityStore';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { RAW_EXTENSIONS, SUPPORTED_EXTENSIONS } from '../constants';
import type { ExportFormat } from '../types';
import { getFileExtension } from './imagePipeline';
import { trackCreateObjectURL, trackRevokeObjectURL } from './blobUrlTracker';
import { isRawExtension } from './rawImport';

const SUPPORTED_DIALOG_EXTENSIONS = SUPPORTED_EXTENSIONS.map((extension) => extension.slice(1));
const ALL_DIALOG_EXTENSIONS = [...SUPPORTED_DIALOG_EXTENSIONS, ...RAW_EXTENSIONS.map((extension) => extension.slice(1))];

const MIME_BY_EXTENSION: Record<typeof SUPPORTED_EXTENSIONS[number], string> = {
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
};

const EXPORT_FILTERS: Record<ExportFormat, { name: string; extensions: string[] }> = {
  'image/jpeg': { name: 'JPEG Image', extensions: ['jpg', 'jpeg'] },
  'image/png': { name: 'PNG Image', extensions: ['png'] },
  'image/webp': { name: 'WebP Image', extensions: ['webp'] },
  'image/tiff': { name: 'TIFF Image', extensions: ['tif', 'tiff'] },
};

const PRESET_FILTER = {
  name: 'DarkSlide Preset',
  extensions: ['darkslide'],
};

const CUBE_LUT_FILTER = {
  name: 'Cube LUT',
  extensions: ['cube'],
};

const PRESET_BACKUP_FILTER = {
  name: 'DarkSlide Preset Backup',
  extensions: ['darkslide-library'],
};

const BROWSER_DIRECTORY_PREFIX = '[browser-dir] ';

let selectedBrowserDirectoryHandle: FileSystemDirectoryHandle | null = null;

function getMimeTypeForFile(fileName: string) {
  const extension = getFileExtension(fileName) as typeof SUPPORTED_EXTENSIONS[number];
  return MIME_BY_EXTENSION[extension] ?? 'application/octet-stream';
}

function getFileName(path: string) {
  return path.split(/[\\/]/).pop() ?? 'darkslide-import';
}

function joinPath(parent: string, child: string) {
  return parent.endsWith('/') ? `${parent}${child}` : `${parent}/${child}`;
}

function isSupportedImportPath(path: string) {
  const extension = getFileExtension(path).toLowerCase();
  return SUPPORTED_EXTENSIONS.includes(extension as typeof SUPPORTED_EXTENSIONS[number])
    || RAW_EXTENSIONS.includes(extension as typeof RAW_EXTENSIONS[number]);
}

function triggerBrowserDownload(blob: Blob, filename: string) {
  const url = trackCreateObjectURL(blob);
  const link = document.createElement('a');
  link.download = filename;
  link.href = url;
  link.click();
  window.setTimeout(() => trackRevokeObjectURL(url), 1000);
}

export function isDesktopShell() {
  return isTauri();
}

export function registerBeforeUnloadGuard(hasUnsavedChanges: () => boolean) {
  const handleBeforeUnload = (event: BeforeUnloadEvent) => {
    if (!hasUnsavedChanges()) {
      return;
    }

    event.preventDefault();
    event.returnValue = '';
  };

  window.addEventListener('beforeunload', handleBeforeUnload);
  return () => {
    window.removeEventListener('beforeunload', handleBeforeUnload);
  };
}

export interface NativeOpenFileResult {
  file: File;
  path: string;
  size: number;
}

export interface OpenInExternalEditorResult {
  savedPath: string;
  destinationDirectory: string;
}

interface SaveBlobToDirectoryResult {
  savedPath: string;
}

export interface SaveExportResult {
  status: 'saved' | 'cancelled';
  path: string | null;
}

async function openDesktopFile(path: string): Promise<NativeOpenFileResult> {
  const { readFile, stat } = await import('@tauri-apps/plugin-fs');
  const fileName = getFileName(path);
  const extension = getFileExtension(fileName);

  if (isRawExtension(extension)) {
    const metadata = await stat(path);
    return {
      file: new File([], fileName, { type: 'application/octet-stream' }),
      path,
      size: typeof metadata.size === 'number' ? metadata.size : 0,
    };
  }

  const bytes = await readFile(path);
  return {
    file: new File([bytes], fileName, { type: getMimeTypeForFile(fileName) }),
    path,
    size: bytes.byteLength,
  };
}

type DesktopFileSystem = Pick<typeof import('@tauri-apps/plugin-fs'), 'readFile' | 'stat'>;

/**
 * A file reference whose bytes are read only when `arrayBuffer()` is called.
 * Multi-file and folder opens return these so a roll of large scans is not
 * held in memory all at once before the first one is processed.
 */
async function openDesktopFileReference(path: string, fileSystem: DesktopFileSystem): Promise<NativeOpenFileResult> {
  const fileName = getFileName(path);
  const extension = getFileExtension(fileName);
  let size = 0;
  try {
    const metadata = await fileSystem.stat(path);
    size = typeof metadata?.size === 'number' ? metadata.size : 0;
  } catch {
    // The size is informational; reading the file later reports real errors.
  }

  if (isRawExtension(extension)) {
    // RAW files are decoded natively from their path.
    return {
      file: new File([], fileName, { type: 'application/octet-stream' }),
      path,
      size,
    };
  }

  const file = new File([], fileName, { type: getMimeTypeForFile(fileName) });
  Object.defineProperties(file, {
    size: { configurable: true, value: size },
    arrayBuffer: {
      configurable: true,
      value: async () => {
        const bytes = await fileSystem.readFile(path);
        return bytes.slice().buffer;
      },
    },
  });

  return { file, path, size };
}

export async function openImageFile(): Promise<NativeOpenFileResult | null> {
  if (!isDesktopShell()) {
    return null;
  }

  const [{ open }] = await Promise.all([
    import('@tauri-apps/plugin-dialog'),
  ]);

  const selected = await open({
    title: 'Open Scan',
    directory: false,
    multiple: false,
    filters: [
      {
        name: 'All Supported Images',
        extensions: isDesktopShell() ? ALL_DIALOG_EXTENSIONS : SUPPORTED_DIALOG_EXTENSIONS,
      },
    ],
  });

  if (!selected || Array.isArray(selected)) {
    return null;
  }

  return openDesktopFile(selected);
}

export async function openMultipleImageFiles(): Promise<NativeOpenFileResult[]> {
  if (!isDesktopShell()) {
    return [];
  }

  const { open } = await import('@tauri-apps/plugin-dialog');
  const selected = await open({
    title: 'Open Scans',
    directory: false,
    multiple: true,
    filters: [
      {
        name: 'All Supported Images',
        extensions: isDesktopShell() ? ALL_DIALOG_EXTENSIONS : SUPPORTED_DIALOG_EXTENSIONS,
      },
    ],
  });

  if (!selected || !Array.isArray(selected)) {
    return [];
  }

  const fileSystem = await import('@tauri-apps/plugin-fs');
  return Promise.all(selected.map((path) => openDesktopFileReference(path, fileSystem)));
}

export async function pickRawFilePath(title: string): Promise<string | null> {
  if (!isDesktopShell()) {
    return null;
  }

  const { open } = await import('@tauri-apps/plugin-dialog');
  const selected = await open({
    title,
    directory: false,
    multiple: false,
    filters: [{ name: 'RAW Files', extensions: RAW_EXTENSIONS.map((extension) => extension.slice(1)) }],
  });

  return typeof selected === 'string' ? selected : null;
}

export async function openImageFolder(): Promise<NativeOpenFileResult[]> {
  if (!isDesktopShell()) {
    return [];
  }

  const [{ open }, { readDir, readFile, stat }] = await Promise.all([
    import('@tauri-apps/plugin-dialog'),
    import('@tauri-apps/plugin-fs'),
  ]);

  const selected = await open({
    title: 'Open Folder of Scans',
    directory: true,
    multiple: false,
  });

  if (!selected || Array.isArray(selected)) {
    return [];
  }

  const collectPaths = async (dirPath: string): Promise<string[]> => {
    const entries = await readDir(dirPath);
    const nestedPaths = await Promise.all(entries.map(async (entry) => {
      if (!entry.name) {
        return [] as string[];
      }

      const entryPath = joinPath(dirPath, entry.name);
      if (entry.isDirectory) {
        return collectPaths(entryPath);
      }

      return isSupportedImportPath(entryPath) ? [entryPath] : [];
    }));

    return nestedPaths.flat();
  };

  const filePaths = (await collectPaths(selected)).sort((left, right) => left.localeCompare(right));
  return Promise.all(filePaths.map((path) => openDesktopFileReference(path, { readFile, stat })));
}

export async function openImageFileByPath(path: string): Promise<NativeOpenFileResult | null> {
  if (!isDesktopShell()) return null;

  // Use Rust commands directly instead of the FS plugin so that files
  // opened in a previous session (stored in recent files) remain accessible
  // even though the dialog-granted FS scope has expired.
  const fileName = getFileName(path);
  const extension = getFileExtension(fileName);

  if (isRawExtension(extension)) {
    const size = await invoke<number>('file_size_by_path', { path });
    return {
      file: new File([], fileName, { type: 'application/octet-stream' }),
      path,
      size,
    };
  }

  const bytes = await invoke<ArrayBuffer>('read_file_by_path', { path });
  return {
    file: new File([new Uint8Array(bytes)], fileName, { type: getMimeTypeForFile(fileName) }),
    path,
    size: bytes.byteLength,
  };
}

export async function saveExportBlobDetailed(blob: Blob, filename: string, format: ExportFormat): Promise<SaveExportResult> {
  if (isDesktopShell()) {
    const [{ save }, { writeFile }] = await Promise.all([
      import('@tauri-apps/plugin-dialog'),
      import('@tauri-apps/plugin-fs'),
    ]);

    const selected = await save({
      title: 'Export Image',
      defaultPath: filename,
      filters: [EXPORT_FILTERS[format]],
    });

    if (!selected) {
      return { status: 'cancelled', path: null };
    }

    await withActivity('save', `Saving ${filename}`, 'Writing to disk', async () => writeFile(selected, new Uint8Array(await blob.arrayBuffer())));
    return { status: 'saved', path: selected };
  }

  triggerBrowserDownload(blob, filename);
  return { status: 'saved', path: filename };
}

export async function saveExportBlob(blob: Blob, filename: string, format: ExportFormat) {
  const result = await saveExportBlobDetailed(blob, filename, format);
  return result.status;
}

export async function openDirectory(): Promise<string | null> {
  if (!isDesktopShell()) {
    const picker = (window as Window & {
      showDirectoryPicker?: () => Promise<FileSystemDirectoryHandle>;
    }).showDirectoryPicker;

    if (!picker) {
      return null;
    }

    const directory = await picker();
    selectedBrowserDirectoryHandle = directory;
    return `${BROWSER_DIRECTORY_PREFIX}${directory.name}`;
  }

  const { open } = await import('@tauri-apps/plugin-dialog');
  const selected = await open({
    title: 'Choose Output Folder',
    directory: true,
    multiple: false,
  });

  return typeof selected === 'string' ? selected : null;
}

export async function getDesktopDownloadsDirectory(): Promise<string | null> {
  if (!isDesktopShell()) {
    return null;
  }

  const { downloadDir } = await import('@tauri-apps/api/path');
  return downloadDir();
}

export async function saveToDirectory(blob: Blob, filename: string, dirPath: string): Promise<string> {
  if (isDesktopShell()) {
    const result = await withActivity('save', `Saving ${filename}`, 'Writing to disk', async () => (
      invoke<SaveBlobToDirectoryResult>('save_blob_to_directory_binary', new Uint8Array(await blob.arrayBuffer()), {
        headers: {
          'x-darkslide-filename': encodeURIComponent(filename),
          'x-darkslide-directory': encodeURIComponent(dirPath),
        },
      })
    ));
    return result.savedPath;
  }

  const picker = (window as Window & {
    showDirectoryPicker?: () => Promise<FileSystemDirectoryHandle>;
  }).showDirectoryPicker;
  const directory = selectedBrowserDirectoryHandle
    ?? (picker ? await picker() : null);

  if (directory) {
    selectedBrowserDirectoryHandle = directory;
    const extensionIndex = filename.lastIndexOf('.');
    const baseName = extensionIndex >= 0 ? filename.slice(0, extensionIndex) : filename;
    const extension = extensionIndex >= 0 ? filename.slice(extensionIndex) : '';

    for (let attempt = 0; attempt < 1000; attempt += 1) {
      const candidateName = attempt === 0 ? filename : `${baseName}-${attempt + 1}${extension}`;

      try {
        await directory.getFileHandle(candidateName);
        continue;
      } catch {
        const handle = await directory.getFileHandle(candidateName, { create: true });
        const writable = await handle.createWritable();
        await writable.write(blob);
        await writable.close();
        return `${BROWSER_DIRECTORY_PREFIX}${directory.name}/${candidateName}`;
      }
    }

    throw new Error('Could not determine a unique filename for the batch export.');
  }

  triggerBrowserDownload(blob, filename);
  return filename;
}

export async function savePresetFile(json: string, filename: string): Promise<'saved' | 'cancelled'> {
  if (isDesktopShell()) {
    const [{ save }, { writeTextFile }] = await Promise.all([
      import('@tauri-apps/plugin-dialog'),
      import('@tauri-apps/plugin-fs'),
    ]);

    const selected = await save({
      title: 'Export Preset',
      defaultPath: filename,
      filters: [PRESET_FILTER],
    });

    if (!selected) {
      return 'cancelled';
    }

    await writeTextFile(selected, json);
    return 'saved';
  }

  triggerBrowserDownload(new Blob([json], { type: 'application/json' }), filename);
  return 'saved';
}

export async function openPresetFile(): Promise<{ content: string; fileName: string } | null> {
  if (!isDesktopShell()) {
    return null;
  }

  const [{ open }, { readTextFile }] = await Promise.all([
    import('@tauri-apps/plugin-dialog'),
    import('@tauri-apps/plugin-fs'),
  ]);

  const selected = await open({
    title: 'Import Preset',
    directory: false,
    multiple: false,
    filters: [
      { name: 'Preset or LUT', extensions: [...PRESET_FILTER.extensions, ...CUBE_LUT_FILTER.extensions] },
      PRESET_FILTER,
      CUBE_LUT_FILTER,
    ],
  });

  if (!selected || Array.isArray(selected)) {
    return null;
  }

  return {
    content: await readTextFile(selected),
    fileName: getFileName(selected),
  };
}

export async function saveCubeLutFile(text: string, filename: string): Promise<'saved' | 'cancelled'> {
  if (isDesktopShell()) {
    const [{ save }, { writeTextFile }] = await Promise.all([
      import('@tauri-apps/plugin-dialog'),
      import('@tauri-apps/plugin-fs'),
    ]);

    const selected = await save({
      title: 'Export LUT',
      defaultPath: filename,
      filters: [CUBE_LUT_FILTER],
    });

    if (!selected) {
      return 'cancelled';
    }

    await writeTextFile(selected, text);
    return 'saved';
  }

  triggerBrowserDownload(new Blob([text], { type: 'text/plain' }), filename);
  return 'saved';
}

export async function savePresetBackupFile(json: string, filename: string): Promise<'saved' | 'cancelled'> {
  if (isDesktopShell()) {
    const [{ save }, { writeTextFile }] = await Promise.all([
      import('@tauri-apps/plugin-dialog'),
      import('@tauri-apps/plugin-fs'),
    ]);

    const selected = await save({
      title: 'Export Preset Backup',
      defaultPath: filename,
      filters: [PRESET_BACKUP_FILTER],
    });

    if (!selected) {
      return 'cancelled';
    }

    await writeTextFile(selected, json);
    return 'saved';
  }

  triggerBrowserDownload(new Blob([json], { type: 'application/json' }), filename);
  return 'saved';
}

export async function openPresetBackupFile(): Promise<{ content: string; fileName: string } | null> {
  if (!isDesktopShell()) {
    return null;
  }

  const [{ open }, { readTextFile }] = await Promise.all([
    import('@tauri-apps/plugin-dialog'),
    import('@tauri-apps/plugin-fs'),
  ]);

  const selected = await open({
    title: 'Import Preset Backup',
    directory: false,
    multiple: false,
    filters: [PRESET_BACKUP_FILTER],
  });

  if (!selected || Array.isArray(selected)) {
    return null;
  }

  return {
    content: await readTextFile(selected),
    fileName: getFileName(selected),
  };
}

export async function readTextFileByPath(path: string): Promise<string> {
  if (isDesktopShell()) {
    return invoke<string>('read_text_file_by_path', { path });
  }

  throw new Error('Reading text files by path requires the desktop app.');
}

export async function writeTextFileByPath(path: string, content: string): Promise<void> {
  if (isDesktopShell()) {
    await invoke('write_text_file_by_path', { path, content });
    return;
  }

  throw new Error('Writing text files by path requires the desktop app.');
}

export async function openInExternalEditor(
  blob: Blob,
  filename: string,
  editorPath: string | null,
  outputDirectoryPath: string | null,
): Promise<OpenInExternalEditorResult> {
  if (!isDesktopShell()) {
    throw new Error('Open in Editor requires the desktop app.');
  }

  const destinationDirectory = outputDirectoryPath ?? await getDesktopDownloadsDirectory();
  if (!destinationDirectory) {
    throw new Error('Could not determine the desktop Downloads directory.');
  }
  let savedPath: string | null = null;

  try {
    savedPath = await saveToDirectory(blob, filename, destinationDirectory);
    await invoke('open_saved_file_in_editor', { path: savedPath, editorPath });
    return {
      savedPath,
      destinationDirectory,
    };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    const wrappedError = new Error(
      `Failed to save and open exported file${savedPath ? ` at ${savedPath}` : ''}${editorPath ? ` with editor ${editorPath}` : ''}: ${reason}`,
    );
    Object.assign(wrappedError, {
      savedPath,
      destinationDirectory,
      editorPath,
    });
    throw wrappedError;
  }
}

export async function chooseApplicationPath(): Promise<{ path: string; name: string } | null> {
  if (!isDesktopShell()) return null;

  const { open } = await import('@tauri-apps/plugin-dialog');
  const selected = await open({
    title: 'Choose Application',
    directory: false,
    multiple: false,
    filters: [{ name: 'Applications', extensions: ['app'] }],
  });

  if (!selected || Array.isArray(selected)) return null;

  const name = selected.split('/').pop()?.replace(/\.app$/, '') ?? selected;
  return { path: selected, name };
}

export async function confirmDiscard(): Promise<boolean> {
  const message = 'Discard unsaved changes?';

  if (isDesktopShell()) {
    const { ask } = await import('@tauri-apps/plugin-dialog');
    return ask(message, {
      title: 'DarkSlide',
      kind: 'warning',
      okLabel: 'OK',
      cancelLabel: 'Cancel',
    });
  }

  return window.confirm(message);
}

export async function confirmDeletePreset(name: string): Promise<boolean> {
  const message = `Delete preset "${name}"?`;

  if (isDesktopShell()) {
    const { ask } = await import('@tauri-apps/plugin-dialog');
    return ask(message, {
      title: 'Delete Preset',
      kind: 'warning',
      okLabel: 'Delete',
      cancelLabel: 'Cancel',
    });
  }

  return window.confirm(message);
}

export async function confirmSyncSettings(sourceName: string, frameCount: number, rollName: string): Promise<boolean> {
  const message = `Apply settings from ${sourceName} to ${frameCount} other frame(s) in ${rollName}?`;

  if (isDesktopShell()) {
    const { ask } = await import('@tauri-apps/plugin-dialog');
    return ask(message, {
      title: 'Sync Settings',
      kind: 'info',
      okLabel: 'Apply',
      cancelLabel: 'Cancel',
    });
  }

  return window.confirm(message);
}

export async function confirmIncludeManualCrops(rollName: string, manualCount: number): Promise<boolean> {
  const frames = manualCount === 1 ? '1 frame' : `${manualCount} frames`;
  const message = `${frames} in ${rollName} ${manualCount === 1 ? 'has' : 'have'} a manually adjusted crop. Replace ${manualCount === 1 ? 'it' : 'them'} with the stabilized auto crop too?`;

  if (isDesktopShell()) {
    const { ask } = await import('@tauri-apps/plugin-dialog');
    return ask(message, {
      title: 'Stabilize Roll Crops',
      kind: 'info',
      okLabel: 'Include',
      cancelLabel: 'Keep Manual Crops',
    });
  }

  return window.confirm(message);
}

export async function confirmSyncFilmBase(rollName: string): Promise<boolean> {
  const message = `Apply sampled film base to all frames in ${rollName}?`;

  if (isDesktopShell()) {
    const { ask } = await import('@tauri-apps/plugin-dialog');
    return ask(message, {
      title: 'Sync Film Base',
      kind: 'info',
      okLabel: 'Apply',
      cancelLabel: 'Cancel',
    });
  }

  return window.confirm(message);
}

export async function confirmDeleteRoll(name: string, frameInfo: string): Promise<boolean> {
  const message = `Delete roll "${name}"?${frameInfo}`;

  if (isDesktopShell()) {
    const { ask } = await import('@tauri-apps/plugin-dialog');
    return ask(message, {
      title: 'DarkSlide',
      kind: 'warning',
      okLabel: 'Delete',
      cancelLabel: 'Cancel',
    });
  }

  return window.confirm(message);
}

export async function confirmRestartForUpdate(unsavedFrameCount: number): Promise<boolean> {
  const frames = unsavedFrameCount === 1 ? '1 open frame has' : `${unsavedFrameCount} open frames have`;
  const message = `${frames} edits that have not been exported. Restarting closes ${unsavedFrameCount === 1 ? 'it' : 'them'} and those edits are lost.`;

  if (isDesktopShell()) {
    const { ask } = await import('@tauri-apps/plugin-dialog');
    return ask(message, {
      title: 'Restart to Update?',
      kind: 'warning',
      okLabel: 'Restart',
      cancelLabel: 'Cancel',
    });
  }

  return window.confirm(message);
}

export async function confirmReplacePresetLibrary(): Promise<boolean> {
  const message = 'Importing a preset backup will replace all existing custom presets and folders. Continue?';

  if (isDesktopShell()) {
    const { ask } = await import('@tauri-apps/plugin-dialog');
    return ask(message, {
      title: 'Replace Preset Library',
      kind: 'warning',
      okLabel: 'Replace',
      cancelLabel: 'Cancel',
    });
  }

  return window.confirm(message);
}

export async function confirmRestoreSidecar(filename: string): Promise<boolean> {
  const message = `Settings sidecar found for "${filename}". Restore those settings?`;

  if (isDesktopShell()) {
    const { ask } = await import('@tauri-apps/plugin-dialog');
    return ask(message, {
      title: 'Restore Settings',
      kind: 'info',
      okLabel: 'Restore',
      cancelLabel: 'Skip',
    });
  }

  return window.confirm(message);
}

export async function confirmDuplicateImport(filename: string): Promise<boolean> {
  const message = `Import another copy of ${filename}?`;

  if (isDesktopShell()) {
    const { ask } = await import('@tauri-apps/plugin-dialog');
    return ask(message, {
      title: 'Duplicate Import',
      kind: 'info',
      okLabel: 'Import',
      cancelLabel: 'Skip',
    });
  }

  return window.confirm(message);
}

export async function confirmOverwriteAutoAdjust(): Promise<boolean> {
  const message = 'Auto will overwrite your manual adjustments. Continue?';

  if (isDesktopShell()) {
    const { ask } = await import('@tauri-apps/plugin-dialog');
    return ask(message, {
      title: 'Auto Adjust',
      kind: 'warning',
      okLabel: 'Continue',
      cancelLabel: 'Cancel',
    });
  }

  return window.confirm(message);
}

export async function confirmFilmBaseReanalysis(current: string, proposed: string): Promise<boolean> {
  const message = `The proposed film base (${proposed}) differs substantially from the active reference (${current}). Apply it?`;
  if (isDesktopShell()) {
    const { ask } = await import('@tauri-apps/plugin-dialog');
    return ask(message, {
      title: 'Film Base Re-analysis',
      kind: 'warning',
      okLabel: 'Apply New Base',
      cancelLabel: 'Keep Current',
    });
  }
  return window.confirm(message);
}

// Tauri has no native text-input dialog; this wraps window.prompt for a consistent call site.
export function promptText(message: string, defaultValue: string): string | null {
  return window.prompt(message, defaultValue);
}
