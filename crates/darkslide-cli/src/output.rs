//! Writes the result without ever putting another file at risk. The picture
//! goes to a temporary file beside its place and is moved there when complete.

use std::fs::{self, File, OpenOptions};
use std::io::{self, BufWriter, Write};
use std::path::{Path, PathBuf};

use crate::error::Error;
use crate::tiff;

/// A place that was checked before the slow work began.
pub struct Output { path: PathBuf, force: bool }

/// Removes what was written when something goes wrong.
struct Temporary(PathBuf);
impl Drop for Temporary { fn drop(&mut self) { let _ = fs::remove_file(&self.0); } }

/// Also through links.
fn same_file(a: &Path, b: &Path) -> bool {
    #[cfg(unix)]
    if let (Ok(a), Ok(b)) = (fs::metadata(a), fs::metadata(b)) {
        use std::os::unix::fs::MetadataExt;
        if (a.dev(), a.ino()) == (b.dev(), b.ino()) { return true; }
    }
    matches!((fs::canonicalize(a), fs::canonicalize(b)), (Ok(a), Ok(b)) if a == b)
}

impl Output {
    /// `inputs` are the files the command reads: none may be replaced, not even
    /// by force.
    pub fn new(path: &Path, inputs: &[&Path], force: bool) -> Result<Self, Error> {
        let name = path.display();
        let extension = path.extension().map(|extension| extension.to_string_lossy().to_ascii_lowercase());
        if !matches!(extension.as_deref(), Some("tif" | "tiff")) { return Err(Error::Usage(format!("The result is a TIFF file: {name} must end in .tif or .tiff."))); }
        if inputs.iter().any(|input| same_file(input, path)) { return Err(Error::Exists(format!("{name} is the file being read. It is never changed: choose another name."))); }
        // A link that leads nowhere counts as a file.
        if let Ok(found) = fs::symlink_metadata(path) {
            if found.is_dir() { return Err(Error::Exists(format!("{name} is a folder."))); }
            if !force { return Err(exists(path)); }
        }
        if !folder(path).is_dir() { return Err(Error::File(format!("The folder {} does not exist.", folder(path).display()))); }
        Ok(Output { path: path.to_path_buf(), force })
    }

    pub fn write(&self, data: &[u16], width: usize, height: usize) -> Result<(), Error> {
        let failed = |error: io::Error| Error::File(format!("{} cannot be written: {error}", self.path.display()));
        let name = self.path.file_name().unwrap_or_default().to_string_lossy();
        let temporary = Temporary(folder(&self.path).join(format!(".{name}.{}.part", std::process::id())));
        let file = OpenOptions::new().write(true).create_new(true).open(&temporary.0).map_err(failed)?;
        save(&file, data, width, height).map_err(failed)?;
        drop(file);
        if self.force { return fs::rename(&temporary.0, &self.path).map_err(failed); }
        // A file may have appeared meanwhile. A second name is only given when
        // the place is free; some disks have no such names.
        match fs::hard_link(&temporary.0, &self.path) {
            Ok(()) => Ok(()),
            Err(_) if fs::symlink_metadata(&self.path).is_ok() => Err(exists(&self.path)),
            Err(_) => fs::rename(&temporary.0, &self.path).map_err(failed),
        }
    }
}

fn folder(path: &Path) -> &Path { path.parent().filter(|folder| !folder.as_os_str().is_empty()).unwrap_or(Path::new(".")) }

fn exists(path: &Path) -> Error { Error::Exists(format!("{} already exists. Add --force to replace it.", path.display())) }

fn save(file: &File, data: &[u16], width: usize, height: usize) -> io::Result<()> {
    let mut writer = BufWriter::new(file);
    tiff::encode(&mut writer, data, width, height)?;
    writer.flush()?;
    file.sync_all()
}
