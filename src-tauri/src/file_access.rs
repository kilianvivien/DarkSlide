//! Which files the interface may read and write, and how they are written.
//!
//! The interface sends paths, but it never decides what is allowed. A path is
//! trusted only when the user picked it in a system dialog, dropped it on the
//! window or opened it from Finder. The `fs` plugin records those for the
//! current run; `FileAccess` keeps the ones that were used, so recent files,
//! the last session and the export folder still work after a restart.

use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, SystemTime};

use serde::{Deserialize, Serialize};

/// The interface looks for this text to offer choosing the file or folder again.
pub const NOT_ALLOWED: &str = "DarkSlide needs your permission to use";

const MAX_FILES: usize = 1000;
const MAX_FOLDERS: usize = 50;
const MAX_SIDECAR_BYTES: u64 = 64 * 1024 * 1024;
const SIDECAR_SUFFIX: &str = ".darkslide-settings";
const TEMPORARY_PREFIX: &str = ".darkslide-saving-";
const STALE_TEMPORARY: Duration = Duration::from_secs(60 * 60);

pub const IMAGE_EXTENSIONS: &[&str] = &["tif", "tiff", "png", "jpg", "jpeg", "webp"];
pub const RAW_EXTENSIONS: &[&str] = &["dng", "cr3", "nef", "arw", "raf", "rw2"];
pub const TEXT_EXTENSIONS: &[&str] = &["darkslide", "darkslide-library", "cube", "json"];

#[derive(Default, Serialize, Deserialize)]
struct Remembered {
    #[serde(default)]
    files: Vec<PathBuf>,
    #[serde(default)]
    folders: Vec<PathBuf>,
}

pub struct FileAccess {
    store: PathBuf,
    downloads: Option<PathBuf>,
    remembered: Mutex<Remembered>,
}

/// Whether the user granted this path during the current run.
pub type Granted<'a> = &'a dyn Fn(&Path) -> bool;

fn not_allowed(path: &Path) -> String {
    format!("{NOT_ALLOWED} {}. Choose it again to continue.", path.display())
}

fn canonical(path: &Path) -> Result<PathBuf, String> {
    path.canonicalize().map_err(|error| match error.kind() {
        std::io::ErrorKind::NotFound => format!("File not found: {}", path.display()),
        _ => format!("Failed to open {}: {error}", path.display()),
    })
}

pub fn has_extension(path: &Path, allowed: &[&str]) -> bool {
    path.extension()
        .and_then(|value| value.to_str())
        .is_some_and(|value| allowed.iter().any(|item| item.eq_ignore_ascii_case(value)))
}

fn push_recent(list: &mut Vec<PathBuf>, path: PathBuf, limit: usize) {
    list.retain(|item| item != &path);
    list.push(path);
    if list.len() > limit {
        list.drain(..list.len() - limit);
    }
}

impl FileAccess {
    pub fn load(store: PathBuf, downloads: Option<PathBuf>) -> Self {
        let remembered = fs::read(&store)
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default();
        Self {
            store,
            downloads: downloads.and_then(|path| path.canonicalize().ok()),
            remembered: Mutex::new(remembered),
        }
    }

    fn change(&self, edit: impl FnOnce(&mut Remembered)) {
        let mut remembered = self.remembered.lock().unwrap_or_else(|error| error.into_inner());
        edit(&mut remembered);
        // Losing this list only means choosing a file again, so a failed save
        // must not fail the read or export that caused it.
        if let Some(parent) = self.store.parent() {
            let _ = fs::create_dir_all(parent);
        }
        if let Ok(bytes) = serde_json::to_vec(&*remembered) {
            let _ = write_atomically(&self.store, &bytes);
        }
    }

    pub fn remember_file(&self, path: &Path) {
        self.change(|list| push_recent(&mut list.files, path.to_path_buf(), MAX_FILES));
    }

    /// Keeps a folder the user has just chosen for exports.
    pub fn remember_folder(&self, path: &Path, granted: Granted) -> Result<(), String> {
        let folder = self.writable_folder(path, granted)?;
        self.change(|list| push_recent(&mut list.folders, folder, MAX_FOLDERS));
        Ok(())
    }

    /// Forgets opened files, except those still needed by the last session.
    pub fn forget_files(&self, keep: &[PathBuf]) {
        let keep: Vec<PathBuf> = keep.iter().filter_map(|path| path.canonicalize().ok()).collect();
        self.change(|list| list.files.retain(|path| keep.contains(path)));
    }

    fn is_remembered_file(&self, path: &Path) -> bool {
        self.remembered.lock().unwrap_or_else(|error| error.into_inner()).files.iter().any(|item| item == path)
    }

    /// Resolves links first, so a link inside an allowed folder cannot lead out of it.
    pub fn readable(&self, path: &Path, extensions: &[&str], granted: Granted) -> Result<PathBuf, String> {
        let resolved = canonical(path)?;
        if !resolved.is_file() || !has_extension(&resolved, extensions) {
            return Err(format!("DarkSlide cannot open {}", path.display()));
        }
        if granted(&resolved) || self.is_remembered_file(&resolved) {
            Ok(resolved)
        } else {
            Err(not_allowed(path))
        }
    }

    pub fn readable_folder(&self, path: &Path, granted: Granted) -> Result<PathBuf, String> {
        let resolved = canonical(path)?;
        if resolved.is_dir() && granted(&resolved) { Ok(resolved) } else { Err(not_allowed(path)) }
    }

    pub fn writable_folder(&self, path: &Path, granted: Granted) -> Result<PathBuf, String> {
        let resolved = canonical(path)?;
        if !resolved.is_dir() {
            return Err(format!("Destination is not a directory: {}", path.display()));
        }
        let remembered = self.remembered.lock().unwrap_or_else(|error| error.into_inner())
            .folders.iter().any(|item| item == &resolved);
        if remembered || self.downloads.as_ref() == Some(&resolved) || granted(&resolved) {
            Ok(resolved)
        } else {
            Err(not_allowed(path))
        }
    }

    /// A file the user named in a save dialog, or one inside a folder they chose.
    pub fn writable_file(&self, path: &Path, granted: Granted) -> Result<PathBuf, String> {
        let name = path.file_name().ok_or_else(|| not_allowed(path))?;
        let parent = path.parent().ok_or_else(|| not_allowed(path))?;
        let folder = canonical(parent)?;
        // Replacing a file the user named through a link updates the real file.
        let target = folder.join(name);
        let target = target.canonicalize().unwrap_or(target);
        if granted(&target) {
            return Ok(target);
        }
        let real_folder = target.parent().unwrap_or(&folder);
        self.writable_folder(real_folder, granted).map(|_| target.clone()).map_err(|_| not_allowed(path))
    }
}

/// The saved settings next to an opened scan. Only these two names are tried.
pub fn read_sidecar(source: &Path) -> Vec<String> {
    let mut with_extension = source.as_os_str().to_owned();
    with_extension.push(SIDECAR_SUFFIX);
    let mut candidates = vec![PathBuf::from(with_extension)];
    if let (Some(folder), Some(stem)) = (source.parent(), source.file_stem()) {
        let mut name = stem.to_owned();
        name.push(SIDECAR_SUFFIX);
        candidates.push(folder.join(name));
    }
    candidates.dedup();
    candidates.iter()
        .filter(|path| fs::symlink_metadata(path)
            .is_ok_and(|metadata| metadata.is_file() && metadata.len() <= MAX_SIDECAR_BYTES))
        .filter_map(|path| fs::read_to_string(path).ok())
        .collect()
}

pub fn write_sidecar(export: &Path, content: &str) -> Result<(), String> {
    let mut path = export.as_os_str().to_owned();
    path.push(SIDECAR_SUFFIX);
    write_atomically(Path::new(&path), content.as_bytes())
}

/// Every scan in a folder and its subfolders, in name order. Links are skipped.
pub fn list_images(folder: &Path) -> Result<Vec<PathBuf>, String> {
    let mut pending = vec![folder.to_path_buf()];
    let mut found = Vec::new();
    while let Some(current) = pending.pop() {
        let entries = match fs::read_dir(&current) {
            Ok(entries) => entries,
            Err(error) if current == folder => return Err(format!("Failed to read {}: {error}", folder.display())),
            // One unreadable subfolder must not hide the other scans.
            Err(_) => continue,
        };
        for entry in entries.flatten() {
            let Ok(kind) = entry.file_type() else { continue };
            let path = entry.path();
            // Skips the ".DS_Store" and "._scan.tif" files macOS leaves behind.
            if entry.file_name().to_string_lossy().starts_with('.') { continue; }
            if kind.is_dir() {
                pending.push(path);
            } else if kind.is_file() && (has_extension(&path, IMAGE_EXTENSIONS) || has_extension(&path, RAW_EXTENSIONS)) {
                found.push(path);
            }
        }
    }
    found.sort();
    Ok(found)
}

static TEMPORARY_COUNTER: AtomicU64 = AtomicU64::new(0);

fn write_temporary(folder: &Path, bytes: &[u8]) -> std::io::Result<PathBuf> {
    let number = TEMPORARY_COUNTER.fetch_add(1, Ordering::Relaxed);
    let path = folder.join(format!("{TEMPORARY_PREFIX}{}-{number}", std::process::id()));
    let result = File::options().write(true).create_new(true).open(&path).and_then(|mut file| {
        file.write_all(bytes)?;
        // The data must be on disk before the final name points to it.
        file.sync_all()
    });
    match result {
        Ok(()) => Ok(path),
        Err(error) => {
            // `AlreadyExists` means the file is not ours to remove.
            if error.kind() != std::io::ErrorKind::AlreadyExists { let _ = fs::remove_file(&path); }
            Err(error)
        }
    }
}

/// Removes what a crash or power cut left behind during an earlier save.
fn remove_stale_temporaries(folder: &Path) {
    let Ok(entries) = fs::read_dir(folder) else { return };
    for entry in entries.flatten() {
        let ours = entry.file_name().to_string_lossy().starts_with(TEMPORARY_PREFIX);
        let stale = entry.metadata().ok()
            .filter(|metadata| metadata.is_file())
            .and_then(|metadata| metadata.modified().ok())
            .and_then(|modified| SystemTime::now().duration_since(modified).ok())
            .is_some_and(|age| age > STALE_TEMPORARY);
        if ours && stale { let _ = fs::remove_file(entry.path()); }
    }
}

/// Writes next to the destination, then renames: the file is either complete or
/// untouched, even if the app or the disk fails half way.
pub fn write_atomically(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let fail = |error: std::io::Error| format!("Failed to write {}: {error}", path.display());
    let folder = path.parent().filter(|folder| !folder.as_os_str().is_empty()).unwrap_or(Path::new("."));
    let temporary = write_temporary(folder, bytes).map_err(fail)?;
    fs::rename(&temporary, path).map_err(|error| {
        let _ = fs::remove_file(&temporary);
        fail(error)
    })
}

static NAMING: Mutex<()> = Mutex::new(());

/// Like `write_atomically`, but never replaces a file: `next_name` picks a free one.
pub fn write_new_atomically(
    folder: &Path,
    bytes: &[u8],
    next_name: impl FnOnce() -> Result<PathBuf, String>,
) -> Result<PathBuf, String> {
    remove_stale_temporaries(folder);
    let temporary = write_temporary(folder, bytes)
        .map_err(|error| format!("Failed to write to {}: {error}", folder.display()))?;
    // Held while choosing and taking a name, so two exports cannot pick the same one.
    let _naming = NAMING.lock().unwrap_or_else(|error| error.into_inner());
    let result = next_name().and_then(|path| {
        fs::rename(&temporary, &path)
            .map(|()| path.clone())
            .map_err(|error| format!("Failed to write exported file {}: {error}", path.display()))
    });
    if result.is_err() { let _ = fs::remove_file(&temporary); }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Folder(PathBuf);
    impl Folder {
        fn new(name: &str) -> Self {
            let number = TEMPORARY_COUNTER.fetch_add(1, Ordering::Relaxed);
            let path = std::env::temp_dir().join(format!("darkslide-access-{name}-{}-{number}", std::process::id()));
            fs::create_dir_all(&path).unwrap();
            Self(path.canonicalize().unwrap())
        }
        fn file(&self, name: &str) -> PathBuf {
            let path = self.0.join(name);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(&path, name).unwrap();
            path
        }
        fn access(&self) -> FileAccess { FileAccess::load(self.0.join("state/access.json"), None) }
    }
    impl Drop for Folder { fn drop(&mut self) { let _ = fs::remove_dir_all(&self.0); } }

    fn nothing(_: &Path) -> bool { false }

    #[test]
    fn reads_only_granted_or_remembered_scans() {
        let folder = Folder::new("read");
        let scan = folder.file("scan.nef");
        let access = folder.access();
        assert!(access.readable(&scan, RAW_EXTENSIONS, &nothing).unwrap_err().starts_with(NOT_ALLOWED));
        assert!(access.readable(&scan, RAW_EXTENSIONS, &|path| path == scan).is_ok());

        access.remember_file(&scan);
        assert!(folder.access().readable(&scan, RAW_EXTENSIONS, &nothing).is_ok(), "kept after a restart");
        access.forget_files(&[]);
        assert!(folder.access().readable(&scan, RAW_EXTENSIONS, &nothing).is_err());
    }

    #[test]
    fn refuses_other_kinds_of_file_and_says_when_one_is_missing() {
        let folder = Folder::new("kind");
        let secret = folder.file("id_rsa");
        let access = folder.access();
        assert!(access.readable(&secret, IMAGE_EXTENSIONS, &|_| true).is_err());
        assert!(access.readable(&folder.0.join("gone.tif"), IMAGE_EXTENSIONS, &nothing).unwrap_err().starts_with("File not found"));
    }

    #[test]
    fn traversal_does_not_leave_a_granted_folder() {
        let folder = Folder::new("traversal");
        folder.file("roll/a.tif");
        let outside = folder.file("private.tif");
        let roll = folder.0.join("roll");
        let granted = |path: &Path| path.starts_with(&roll);
        let access = folder.access();
        assert!(access.readable(&roll.join("a.tif"), IMAGE_EXTENSIONS, &granted).is_ok());
        assert!(access.readable(&roll.join("../private.tif"), IMAGE_EXTENSIONS, &granted).is_err());
        assert!(access.writable_file(&roll.join("../new.cube"), &granted).is_err());
        assert!(access.writable_file(&roll.join("new.cube"), &granted).is_ok());

        #[cfg(unix)]
        {
            let link = roll.join("link.tif");
            std::os::unix::fs::symlink(&outside, &link).unwrap();
            assert!(access.readable(&link, IMAGE_EXTENSIONS, &granted).is_err());
            assert!(access.writable_file(&link, &granted).is_err());
        }
        let _ = outside;
    }

    #[test]
    fn writes_only_to_chosen_folders() {
        let folder = Folder::new("write");
        let out = folder.0.join("out");
        fs::create_dir(&out).unwrap();
        let access = folder.access();
        assert!(access.writable_folder(&out, &nothing).is_err());
        assert!(access.remember_folder(&out, &nothing).is_err(), "the interface cannot grant itself a folder");
        access.remember_folder(&out, &|path| path == out).unwrap();
        assert!(folder.access().writable_folder(&out, &nothing).is_ok());
        assert!(folder.access().writable_folder(&folder.0, &nothing).is_err());

        let downloads = FileAccess::load(folder.0.join("none.json"), Some(out.clone()));
        assert!(downloads.writable_folder(&out, &nothing).is_ok());
    }

    #[test]
    fn finds_only_the_sidecars_of_a_scan() {
        let folder = Folder::new("sidecar");
        let scan = folder.file("scan.tif");
        folder.file("other.darkslide-settings");
        assert!(read_sidecar(&scan).is_empty());
        write_sidecar(&scan, "{}").unwrap();
        folder.file("scan.darkslide-settings");
        assert_eq!(read_sidecar(&scan), vec!["{}", "scan.darkslide-settings"]);
    }

    #[test]
    fn replaces_a_file_whole_or_not_at_all() {
        let folder = Folder::new("atomic");
        let target = folder.file("export.tif");
        write_atomically(&target, b"new").unwrap();
        assert_eq!(fs::read(&target).unwrap(), b"new");

        // A folder in the way makes the rename fail after the data was written.
        let blocked = folder.0.join("blocked");
        fs::create_dir_all(blocked.join("inside")).unwrap();
        assert!(write_atomically(&blocked, b"data").is_err());
        assert!(write_new_atomically(&folder.0, b"data", || Err("no name".into())).is_err());
        let left: Vec<_> = fs::read_dir(&folder.0).unwrap().flatten()
            .filter(|entry| entry.file_name().to_string_lossy().starts_with(TEMPORARY_PREFIX)).collect();
        assert!(left.is_empty());
    }

    #[test]
    fn cleans_up_after_an_interrupted_save() {
        let folder = Folder::new("stale");
        let old = folder.file(&format!("{TEMPORARY_PREFIX}1-1"));
        let recent = folder.file(&format!("{TEMPORARY_PREFIX}1-2"));
        File::options().write(true).open(&old).unwrap()
            .set_modified(SystemTime::now() - STALE_TEMPORARY * 2).unwrap();
        write_new_atomically(&folder.0, b"x", || Ok(folder.0.join("a.tif"))).unwrap();
        assert!(!old.exists());
        assert!(recent.exists(), "another save may still be using it");
    }

    #[test]
    fn lists_scans_in_subfolders() {
        let folder = Folder::new("list");
        for name in ["b.tif", "a.nef", "sub/c.JPG", "notes.txt", "._a.nef"] { folder.file(name); }
        let names: Vec<_> = list_images(&folder.0).unwrap().iter()
            .map(|path| path.strip_prefix(&folder.0).unwrap().to_string_lossy().into_owned()).collect();
        assert_eq!(names, ["a.nef", "b.tif", "sub/c.JPG"]);
    }
}
