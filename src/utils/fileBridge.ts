import { withActivity } from './activityStore';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { RAW_EXTENSIONS, SUPPORTED_EXTENSIONS } from '../constants';
import type { ExportFormat } from '../types';
import { readBlobBytes } from './binaryEncoding';
import { type ExportFile, NativeExportFile } from './nativeExport';
import { getFileExtension } from './fileNames';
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

// Start of the desktop error for a path the user has not chosen; see file_access.rs.
const NOT_ALLOWED = 'DarkSlide needs your permission to use';

const BROWSER_DIRECTORY_PREFIX = '[browser-dir] ';

let selectedBrowserDirectoryHandle: FileSystemDirectoryHandle | null = null;

function getMimeTypeForFile(fileName: string) {
  const extension = getFileExtension(fileName) as typeof SUPPORTED_EXTENSIONS[number];
  return MIME_BY_EXTENSION[extension] ?? 'application/octet-stream';
}

function getFileName(path: string) {
  return path.split(/[\\/]/).pop() ?? 'darkslide-import';
}

// Tauri rejects with the plain string returned by the Rust command.
function isNotAllowed(error: unknown) {
  return (error instanceof Error ? error.message : String(error)).startsWith(NOT_ALLOWED);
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

/**
 * A file reference whose bytes are read only when `arrayBuffer()` is called.
 * Multi-file and folder opens return these so a roll of large scans is not
 * held in memory all at once before the first one is processed.
 */
async function openDesktopFileReference(path: string): Promise<NativeOpenFileResult> {
  const fileName = getFileName(path);
  // The size is informational; reading the file later reports real errors.
  const size = await invoke<number>('file_size_by_path', { path }).catch(() => 0);

  if (isRawExtension(getFileExtension(fileName))) {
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
      value: () => invoke<ArrayBuffer>('read_file_by_path', { path }),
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

  return openImageFileByPath(selected);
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

  return Promise.all(selected.map((path) => openDesktopFileReference(path)));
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

  const { open } = await import('@tauri-apps/plugin-dialog');
  const selected = await open({
    title: 'Open Folder of Scans',
    directory: true,
    multiple: false,
    recursive: true,
  });

  if (!selected || Array.isArray(selected)) {
    return [];
  }

  const paths = await invoke<string[]>('list_folder_images', { path: selected });
  return Promise.all(paths.map((path) => openDesktopFileReference(path)));
}

/**
 * Scans dropped on the desktop window. A folder gives every scan inside it;
 * other files come back as they are, so the caller can say why it refuses them.
 */
export async function openDroppedFiles(paths: string[]): Promise<NativeOpenFileResult[]> {
  const found = await Promise.all(paths.map(async (path) => {
    if (ALL_DIALOG_EXTENSIONS.some((extension) => path.toLowerCase().endsWith(`.${extension}`))) return [path];
    return invoke<string[]>('list_folder_images', { path }).catch(() => [path]);
  }));
  return Promise.all(found.flat().map((path) => openDesktopFileReference(path)));
}

/** Files dropped in the browser, with the scans of any dropped folder. */
export async function readDroppedFiles(data: DataTransfer, isScan: (file: File) => boolean): Promise<File[]> {
  // The entries are only readable during the event, before the first await.
  const entries = Array.from(data.items ?? []).map((item) => item.webkitGetAsEntry?.() ?? null);
  const plain = Array.from(data.files ?? []);
  if (!entries.some((entry) => entry?.isDirectory)) return plain;

  const walk = async (entry: FileSystemEntry): Promise<File[]> => {
    if (entry.name.startsWith('.')) return [];
    if (entry.isFile) {
      return [await new Promise<File>((resolve, reject) => { (entry as FileSystemFileEntry).file(resolve, reject); })];
    }
    const reader = (entry as FileSystemDirectoryEntry).createReader();
    const files: File[] = [];
    // Each call gives at most 100 entries.
    for (;;) {
      const batch = await new Promise<FileSystemEntry[]>((resolve, reject) => { reader.readEntries(resolve, reject); });
      if (batch.length === 0) return files;
      for (const child of batch.sort((left, right) => left.name.localeCompare(right.name))) files.push(...await walk(child));
    }
  };
  const files: File[] = [];
  for (const entry of entries) {
    if (entry) files.push(...(entry.isDirectory ? (await walk(entry)).filter(isScan) : await walk(entry)));
  }
  return files;
}

export async function openImageFileByPath(path: string): Promise<NativeOpenFileResult | null> {
  if (!isDesktopShell()) return null;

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

/** What tells one version of a scan from another. */
export async function readFileIdentity(path: string): Promise<{ size: number; modifiedMs: number | null }> {
  return invoke('file_identity_by_path', { path });
}

/** Frees an export the desktop engine still holds and nobody will save. */
async function discardNativeExport(file: ExportFile) {
  if (file instanceof NativeExportFile) await invoke('discard_finished_export', { id: file.id }).catch(() => undefined);
}

function requireBlob(file: ExportFile) {
  if (file instanceof NativeExportFile) throw new Error('This export can only be saved by the desktop app.');
  return file;
}

export async function saveExportBlobDetailed(blob: ExportFile, filename: string, format: ExportFormat): Promise<SaveExportResult> {
  if (isDesktopShell()) {
    const { save } = await import('@tauri-apps/plugin-dialog');

    const selected = await save({
      title: 'Export Image',
      defaultPath: filename,
      filters: [EXPORT_FILTERS[format]],
    });

    if (!selected) {
      await discardNativeExport(blob);
      return { status: 'cancelled', path: null };
    }

    await withActivity('save', `Saving ${filename}`, 'Writing to disk', async () => {
      if (blob instanceof NativeExportFile) {
        await invoke('save_finished_export_as', { id: blob.id, path: selected }).catch((error) => discardNativeExport(blob).then(() => { throw error; }));
        return;
      }
      await invoke('save_file_binary', await readBlobBytes(blob), {
        headers: { 'x-darkslide-path': encodeURIComponent(selected) },
      });
    });
    return { status: 'saved', path: selected };
  }

  triggerBrowserDownload(requireBlob(blob), filename);
  return { status: 'saved', path: filename };
}

export async function saveExportBlob(blob: ExportFile, filename: string, format: ExportFormat) {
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

  return chooseDesktopFolder('Choose Output Folder');
}

async function chooseDesktopFolder(title: string, defaultPath?: string): Promise<string | null> {
  const { open } = await import('@tauri-apps/plugin-dialog');
  const selected = await open({ title, defaultPath, directory: true, multiple: false });
  if (typeof selected !== 'string') return null;
  // Lets exports still go there after a restart.
  await invoke('remember_export_folder', { path: selected });
  return selected;
}

// Export folders saved by 1.3 were never recorded on the desktop side, so the
// first export to one asks to confirm it. Later files follow the same answer.
const confirmedFolders = new Map<string, string>();

async function saveToDesktopFolder(file: ExportFile, filename: string, dirPath: string): Promise<string> {
  const bytes = file instanceof NativeExportFile ? null : await readBlobBytes(file);
  const write = async (directory: string) => {
    const result = await withActivity('save', `Saving ${filename}`, 'Writing to disk', () => (
      file instanceof NativeExportFile
        ? invoke<SaveBlobToDirectoryResult>('save_finished_export', { id: file.id, directory, filename })
        : invoke<SaveBlobToDirectoryResult>('save_blob_to_directory_binary', bytes!, {
          headers: {
            'x-darkslide-filename': encodeURIComponent(filename),
            'x-darkslide-directory': encodeURIComponent(directory),
          },
        })
    ));
    return result.savedPath;
  };

  try {
    return await write(confirmedFolders.get(dirPath) ?? dirPath);
  } catch (error) {
    if (!isNotAllowed(error)) throw error;
    const confirmed = await chooseDesktopFolder('Confirm Export Folder', dirPath);
    if (!confirmed) throw error;
    confirmedFolders.set(dirPath, confirmed);
    return write(confirmed);
  }
}

export async function getDesktopDownloadsDirectory(): Promise<string | null> {
  if (!isDesktopShell()) {
    return null;
  }

  const { downloadDir } = await import('@tauri-apps/api/path');
  return downloadDir();
}

export async function saveToDirectory(blob: ExportFile, filename: string, dirPath: string): Promise<string> {
  if (isDesktopShell()) {
    return saveToDesktopFolder(blob, filename, dirPath)
      .catch((error) => discardNativeExport(blob).then(() => { throw error; }));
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
        await writable.write(requireBlob(blob));
        await writable.close();
        return `${BROWSER_DIRECTORY_PREFIX}${directory.name}/${candidateName}`;
      }
    }

    throw new Error('Could not determine a unique filename for the batch export.');
  }

  triggerBrowserDownload(requireBlob(blob), filename);
  return filename;
}

export async function savePresetFile(json: string, filename: string): Promise<'saved' | 'cancelled'> {
  if (isDesktopShell()) {
    const { save } = await import('@tauri-apps/plugin-dialog');

    const selected = await save({
      title: 'Export Preset',
      defaultPath: filename,
      filters: [PRESET_FILTER],
    });

    if (!selected) {
      return 'cancelled';
    }

    await invoke('write_text_file_by_path', { path: selected, content: json });
    return 'saved';
  }

  triggerBrowserDownload(new Blob([json], { type: 'application/json' }), filename);
  return 'saved';
}

/** Browser only: hands over a scan's edits, named so that the desktop app finds them beside the scan. */
export function downloadSettingsFile(json: string, scanName: string) {
  triggerBrowserDownload(new Blob([json], { type: 'application/octet-stream' }), `${scanName}.darkslide-settings`);
}

export async function openPresetFile(): Promise<{ content: string; fileName: string } | null> {
  if (!isDesktopShell()) {
    return null;
  }

  const { open } = await import('@tauri-apps/plugin-dialog');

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
    content: await invoke<string>('read_text_file_by_path', { path: selected }),
    fileName: getFileName(selected),
  };
}

export async function saveCubeLutFile(text: string, filename: string): Promise<'saved' | 'cancelled'> {
  if (isDesktopShell()) {
    const { save } = await import('@tauri-apps/plugin-dialog');

    const selected = await save({
      title: 'Export LUT',
      defaultPath: filename,
      filters: [CUBE_LUT_FILTER],
    });

    if (!selected) {
      return 'cancelled';
    }

    await invoke('write_text_file_by_path', { path: selected, content: text });
    return 'saved';
  }

  triggerBrowserDownload(new Blob([text], { type: 'text/plain' }), filename);
  return 'saved';
}

export async function savePresetBackupFile(json: string, filename: string): Promise<'saved' | 'cancelled'> {
  if (isDesktopShell()) {
    const { save } = await import('@tauri-apps/plugin-dialog');

    const selected = await save({
      title: 'Export Preset Backup',
      defaultPath: filename,
      filters: [PRESET_BACKUP_FILTER],
    });

    if (!selected) {
      return 'cancelled';
    }

    await invoke('write_text_file_by_path', { path: selected, content: json });
    return 'saved';
  }

  triggerBrowserDownload(new Blob([json], { type: 'application/json' }), filename);
  return 'saved';
}

export async function openPresetBackupFile(): Promise<{ content: string; fileName: string } | null> {
  if (!isDesktopShell()) {
    return null;
  }

  const { open } = await import('@tauri-apps/plugin-dialog');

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
    content: await invoke<string>('read_text_file_by_path', { path: selected }),
    fileName: getFileName(selected),
  };
}

/** Contents of the settings files saved next to a scan, most specific first. */
export async function readSidecars(sourcePath: string): Promise<string[]> {
  return isDesktopShell() ? invoke<string[]>('read_sidecars', { sourcePath }) : [];
}

/** Saves the settings next to an image that has just been exported. */
export async function writeSidecar(exportPath: string, content: string): Promise<void> {
  if (!isDesktopShell()) throw new Error('Saving settings files requires the desktop app.');
  await invoke('write_sidecar', { exportPath, content });
}

/** Withdraws access to files opened earlier, except the ones listed. */
export async function forgetOpenedFiles(keep: string[]): Promise<void> {
  if (isDesktopShell()) await invoke('forget_opened_files', { keep });
}

export async function openInExternalEditor(
  blob: ExportFile,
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
  const message = `${frames} edits that have not been exported. DarkSlide will offer to reopen ${unsavedFrameCount === 1 ? 'it' : 'them'} with those edits after the restart.`;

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

/** Asks which edit to use when a date that would decide it is missing. */
export async function confirmRestoreEdit(filename: string, unknown: 'scan-date' | 'settings-file-date'): Promise<boolean> {
  const [message, okLabel, cancelLabel] = unknown === 'scan-date'
    ? [`DarkSlide remembers your last edit of "${filename}", but cannot tell whether the file has changed since. Restore the edit?`, 'Restore', 'Start Fresh']
    : [`"${filename}" has a settings file, and DarkSlide also remembers your last edit. The settings file has no readable date. Which one do you want?`, 'My Last Edit', 'Settings File'];

  if (isDesktopShell()) {
    const { ask } = await import('@tauri-apps/plugin-dialog');
    return ask(message, { title: 'Restore Edits', kind: 'info', okLabel, cancelLabel });
  }

  return window.confirm(message);
}

/** An edit was made with a flat field that is no longer there. True to use the reference that matches now. */
export async function confirmOtherFlatField(filename: string): Promise<boolean> {
  const message = `The edit of "${filename}" was made with a flat-field reference that has been removed or replaced, so the picture will look a little different. Use the reference that matches now, or no flat field? The answer counts for all scans with that reference until you close DarkSlide.`;

  if (isDesktopShell()) {
    const { ask } = await import('@tauri-apps/plugin-dialog');
    return ask(message, { title: 'Flat Field Missing', kind: 'warning', okLabel: 'Use Matching', cancelLabel: 'No Flat Field' });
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
