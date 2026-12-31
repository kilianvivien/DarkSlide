//! The command as a user runs it, on pictures made here.

use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};

use darkslide_cli::tiff;

/// A folder of its own for each test, removed at the end.
struct Folder(PathBuf);
impl Folder {
    fn new(name: &str) -> Self {
        let path = std::env::temp_dir().join(format!("darkslide-cli-{name}-{}", std::process::id()));
        fs::create_dir_all(&path).unwrap();
        Folder(path)
    }
    fn file(&self, name: &str) -> PathBuf { self.0.join(name) }
    fn names(&self) -> Vec<String> {
        let mut names: Vec<_> = fs::read_dir(&self.0).unwrap().map(|entry| entry.unwrap().file_name().into_string().unwrap()).collect();
        names.sort();
        names
    }
}
impl Drop for Folder { fn drop(&mut self) { let _ = fs::remove_dir_all(&self.0); } }

const WIDTH: usize = 600;
const HEIGHT: usize = 400;

/// An orange negative with a clear border and a dark ramp for a picture.
fn negative() -> Vec<u16> {
    (0..WIDTH * HEIGHT).flat_map(|index| {
        let (x, y) = (index % WIDTH, index / WIDTH);
        let border = x < 40 || x >= WIDTH - 40 || y < 30 || y >= HEIGHT - 30;
        let light = if border { 1.0 } else { 0.75 - 0.5 * x as f64 / WIDTH as f64 };
        [56000.0, 38000.0, 26000.0].map(|base| (base * light) as u16)
    }).collect()
}

fn save(path: &Path) -> Vec<u8> {
    let mut bytes = Vec::new();
    tiff::encode(&mut bytes, &negative(), WIDTH, HEIGHT).unwrap();
    fs::write(path, &bytes).unwrap();
    bytes
}

fn run(args: &[&dyn AsRef<std::ffi::OsStr>]) -> Output {
    let mut command = Command::new(env!("CARGO_BIN_EXE_darkslide"));
    for arg in args { command.arg(arg); }
    command.output().unwrap()
}
fn code(output: &Output) -> i32 { output.status.code().unwrap() }
fn message(output: &Output) -> String { String::from_utf8_lossy(&output.stderr).into_owned() }

#[test]
fn a_negative_becomes_a_positive_and_stays_as_it_was() {
    let folder = Folder::new("convert");
    let (scan, picture) = (folder.file("scan.tif"), folder.file("picture.tif"));
    let before = save(&scan);
    let done = run(&[&"convert", &scan, &"-o", &picture, &"--dust"]);
    assert_eq!(code(&done), 0, "{}", message(&done));
    assert!(done.stdout.is_empty());
    let result = tiff::decode(&fs::read(&picture).unwrap()).unwrap();
    assert_eq!((result.width, result.height), (WIDTH, HEIGHT));
    // Dense film is a bright place.
    let green = |x: usize| result.data[(200 * WIDTH + x) * 3 + 1];
    assert!(green(500) > green(300) && green(300) > green(100), "{} {} {}", green(100), green(300), green(500));
    assert_eq!(fs::read(&scan).unwrap(), before);
    assert_eq!(folder.names(), ["picture.tif", "scan.tif"]);
}

#[test]
fn nothing_is_replaced_unless_asked() {
    let folder = Folder::new("replace");
    let (scan, picture) = (folder.file("scan.tif"), folder.file("picture.tif"));
    let before = save(&scan);
    fs::write(&picture, "mine").unwrap();
    let refused = run(&[&"convert", &scan, &"-o", &picture]);
    assert_eq!(code(&refused), 5);
    assert!(message(&refused).contains("--force"), "{}", message(&refused));
    assert_eq!(fs::read(&picture).unwrap(), b"mine");
    assert_eq!(code(&run(&[&"convert", &scan, &"-o", &picture, &"--force"])), 0);
    assert_ne!(fs::read(&picture).unwrap(), b"mine");

    // The scan itself is never replaced, under any of its names.
    let mut names = vec![scan.clone(), folder.file("./scan.tif")];
    #[cfg(unix)]
    {
        names.extend([folder.file("link.tif"), folder.file("second.tif")]);
        std::os::unix::fs::symlink(&scan, &names[2]).unwrap();
        fs::hard_link(&scan, &names[3]).unwrap();
    }
    for name in names { assert_eq!(code(&run(&[&"convert", &scan, &"-o", &name, &"--force"])), 5, "{name:?}"); }
    assert_eq!(fs::read(&scan).unwrap(), before);
}

#[test]
fn every_problem_has_its_own_code_and_leaves_nothing_behind() {
    let folder = Folder::new("problems");
    let (scan, picture) = (folder.file("scan.tif"), folder.file("picture.tif"));
    let whole = save(&scan);
    let write = |name: &str, bytes: &[u8]| { let path = folder.file(name); fs::write(&path, bytes).unwrap(); path };
    let cut = write("cut.tif", &whole[..whole.len() / 2]);
    let text = write("notes.nef", b"This is no photograph.");
    let named = write("text.tif", b"Neither is this.");
    let photo = write("photo.jpg", b"\xff\xd8\xff");
    let missing = folder.file("missing.nef");
    for (path, expected) in [(&missing, 1), (&folder.0, 1), (&text, 3), (&named, 3), (&photo, 3), (&cut, 4)] {
        let failed = run(&[&"convert", path, &"-o", &picture, &"-q"]);
        assert_eq!(code(&failed), expected, "{path:?} {}", message(&failed));
        assert!(message(&failed).trim().len() > 20 && !message(&failed).contains("panicked"), "{}", message(&failed));
    }
    let wrong: [&[&dyn AsRef<std::ffi::OsStr>]; 8] = [
        &[], &[&"develop"], &[&"convert", &scan], &[&"convert", &"-o", &picture], &[&"convert", &scan, &"-o", &folder.file("a.jpg")],
        &[&"convert", &scan, &"-o", &picture, &"--preset", &"no-such-film"], &[&"inspect", &scan, &"--dust"], &[&"inspect", &scan, &"--colour"],
    ];
    for args in wrong { assert_eq!(code(&run(args)), 2); }
    assert_eq!(code(&run(&[&"convert", &scan, &"-o", &folder.file("no/such/folder.tif")])), 1);
    assert!(!picture.exists());
    assert_eq!(folder.names(), ["cut.tif", "notes.nef", "photo.jpg", "scan.tif", "text.tif"]);
}

#[test]
fn inspect_prints_json_and_nothing_else() {
    let folder = Folder::new("inspect");
    let scan = folder.file("scan.tif");
    save(&scan);
    let done = run(&[&"inspect", &scan]);
    assert_eq!(code(&done), 0, "{}", message(&done));
    let report: serde_json::Value = serde_json::from_slice(&done.stdout).unwrap();
    assert_eq!((report["width"].as_u64(), report["kind"].as_str()), (Some(WIDTH as u64), Some("tiff")));
    let red = report["filmBase"]["sample"]["r"].as_f64().unwrap();
    assert!((red - 56000.0 / 257.0).abs() < 2.0, "{red}");
    assert!(report["dust"]["repair"].is_array() && report["dust"]["review"].is_array());
    let films = String::from_utf8(run(&[&"films"]).stdout).unwrap();
    assert!(films.lines().any(|line| line.starts_with("portra-400 ")));
}
