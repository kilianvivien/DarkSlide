//! `darkslide convert` and `darkslide inspect`. Results go to standard output,
//! progress and errors to standard error.

use std::ffi::OsString;
use std::io::{self, IsTerminal, Write};
use std::path::PathBuf;
use std::process::ExitCode;
use std::sync::Mutex;

use darkslide_cli::error::Error;
use darkslide_cli::output::Output;
use darkslide_cli::scan::{open, OpenScan};
use darkslide_cli::preset;
use darkslide_core::develop::{repair, Look, Origin};
use darkslide_core::dust_judge::DustReport;
use darkslide_core::films::films;
use darkslide_core::repair::Mark;
use serde_json::json;

const HELP: &str = "\
Converts scans of film negatives and slides with DarkSlide's engine.

Usage:
  darkslide convert <scan> -o <picture.tif> [--preset <film or file>] [--dust] [--force]
  darkslide inspect <scan> [--preset <film or file>]
  darkslide films

Commands:
  convert   Write the finished picture as a 16-bit sRGB TIFF.
  inspect   Print the film base and the dust marks as JSON.
  films     List the films --preset knows.

Options:
  -o, --output <file>   Where to save the picture.
  -p, --preset <name>   A film from the list, or a .darkslide file saved in the app.
                        Without it the scan is read as a colour negative.
      --dust            Repair the dust that is certain. Doubtful marks are left alone.
      --force           Replace the output file if it exists. The scan is never changed.
  -q, --quiet           Show no progress.
  -h, --help            Show this text.
  -V, --version         Show the version.

Scans: RAW files such as NEF, and TIFF files with 8 or 16 bits.
Exit codes: 0 done, 1 a file cannot be read or written, 2 wrong command,
3 unsupported file, 4 damaged file, 5 the output file exists.";

#[derive(Default)]
struct Options { files: Vec<PathBuf>, output: Option<PathBuf>, preset: Option<String>, dust: bool, force: bool, quiet: bool }

fn usage(message: impl std::fmt::Display) -> Error { Error::Usage(format!("{message} `darkslide --help` shows how it works.")) }

fn options(args: impl Iterator<Item = OsString>) -> Result<Options, Error> {
    let mut options = Options::default();
    let mut args = args;
    let mut only_files = false;
    while let Some(arg) = args.next() {
        let text = arg.to_string_lossy().into_owned();
        if only_files || !text.starts_with('-') || text == "-" { options.files.push(arg.into()); continue; }
        // Both `--output file` and `--output=file`.
        let (name, joined) = match text.split_once('=') { Some((name, value)) if name.starts_with("--") => (name, Some(OsString::from(value))), _ => (text.as_str(), None) };
        let mut value = || joined.clone().or_else(|| args.next()).filter(|value| !value.is_empty()).ok_or_else(|| usage(format!("{name} needs a value.")));
        match name {
            "--" => only_files = true,
            "-o" | "--output" => options.output = Some(value()?.into()),
            "-p" | "--preset" => options.preset = Some(value()?.to_string_lossy().into_owned()),
            _ if joined.is_some() => return Err(usage(format!("{name} is unknown or takes no value."))),
            "--dust" => options.dust = true,
            "--force" => options.force = true,
            "-q" | "--quiet" => options.quiet = true,
            _ => return Err(usage(format!("There is no option {name}."))),
        }
    }
    Ok(options)
}

/// One line on the terminal, or a line per step when it goes to a file.
struct Progress { shown: bool, terminal: bool, last: Mutex<(String, usize)> }

impl Progress {
    fn new(quiet: bool) -> Self { Progress { shown: !quiet, terminal: io::stderr().is_terminal(), last: Mutex::default() } }

    /// `done` is the share of the whole command, from 0 to 1.
    fn show(&self, step: &str, done: f64) {
        if !self.shown { return; }
        let percent = (done.clamp(0.0, 1.0) * 100.0) as usize;
        let Ok(mut last) = self.last.lock() else { return };
        // Several cores report at once: never go back within a step.
        if last.0 == step && (!self.terminal || percent <= last.1) { return; }
        *last = (step.to_string(), percent);
        let filled = percent / 5;
        let _ = if self.terminal { write!(io::stderr(), "\r[{}{}] {percent:3}%  {step}\x1b[K", "#".repeat(filled), "-".repeat(20 - filled)) }
            else { writeln!(io::stderr(), "{step}") };
    }
    fn end(&self) { if self.shown && self.terminal { let _ = write!(io::stderr(), "\r\x1b[K"); } }
}

fn look(options: &Options) -> Result<Look, Error> { preset::load(options.preset.as_deref().unwrap_or(preset::DEFAULT_FILM)) }

fn one_scan(options: &Options) -> Result<&PathBuf, Error> {
    match options.files.as_slice() {
        [scan] => Ok(scan),
        [] => Err(usage("Name the scan to read.")),
        _ => Err(usage("Name one scan at a time.")),
    }
}

/// Prints without failing when the reader has gone, as with `| head`.
fn print(text: &str) -> Result<(), Error> {
    match writeln!(io::stdout(), "{text}") {
        Err(error) if error.kind() != io::ErrorKind::BrokenPipe => Err(Error::File(format!("The result cannot be written: {error}"))),
        _ => Ok(()),
    }
}

fn warn(scan: &OpenScan, progress: &Progress) {
    if let Some(warning) = scan.warning { progress.end(); eprintln!("Note: {warning}"); }
}

fn convert(options: &Options, progress: &Progress) -> Result<(), Error> {
    let path = one_scan(options)?;
    let target = options.output.as_ref().ok_or_else(|| usage("Say where to save the picture, with -o picture.tif."))?;
    let look = look(options)?;
    let preset = options.preset.as_ref().map(PathBuf::from);
    let inputs: Vec<&std::path::Path> = [Some(path), preset.as_ref()].into_iter().flatten().map(PathBuf::as_path).collect();
    let output = Output::new(target, &inputs, options.force)?;

    progress.show("Reading the scan", 0.0);
    let mut opened = open(path)?;
    warn(&opened, progress);
    // Dust takes about as long as everything else.
    let start = if options.dust { 0.7 } else { 0.5 };
    progress.show("Reading the negative", 0.35);
    let measured = opened.scan()?.measure()?;
    if options.dust {
        let dust = opened.scan()?.find_dust(&measured, look.film.film_type, &|_, done| progress.show("Looking for dust", 0.4 + 0.25 * done))?;
        let marks: Vec<Mark> = dust.repair.iter().map(Mark::from).collect();
        progress.show("Repairing dust", 0.65);
        let data = repair(&opened.scan()?, &marks)?;
        opened.data = data;
        progress.end();
        if !options.quiet { eprintln!("{} marks repaired, {} doubtful marks left alone.", marks.len(), dust.review.len()); }
    }
    let scan = opened.scan()?;
    let recipe = scan.recipe(&measured, &look)?;
    let picture = scan.convert(&recipe, &look, opened.turns, &|done| progress.show("Converting", start + (0.95 - start) * done))?;
    progress.show("Saving", 0.95);
    let (width, height) = if opened.turns % 2 == 0 { (opened.width, opened.height) } else { (opened.height, opened.width) };
    output.write(&picture, width, height)
}

fn inspect(options: &Options, progress: &Progress) -> Result<(), Error> {
    if options.output.is_some() || options.dust || options.force { return Err(usage("`inspect` only prints what it finds. It takes no -o, --dust or --force.")); }
    let path = one_scan(options)?;
    let look = look(options)?;
    progress.show("Reading the scan", 0.0);
    let opened = open(path)?;
    warn(&opened, progress);
    progress.show("Reading the negative", 0.45);
    let scan = opened.scan()?;
    let measured = scan.measure()?;
    let DustReport { repair, review } = scan.find_dust(&measured, look.film.film_type, &|_, done| progress.show("Looking for dust", 0.5 + 0.5 * done))?;
    progress.end();
    let report = json!({
        "file": path.to_string_lossy(),
        "kind": if matches!(opened.origin, Origin::Camera { .. }) { "raw" } else { "tiff" },
        "camera": opened.camera,
        "width": opened.width,
        "height": opened.height,
        "quarterTurns": opened.turns,
        "filmBase": measured.film_base,
        "densityBalance": measured.density_balance,
        "dust": { "repair": repair, "review": review },
    });
    print(&serde_json::to_string_pretty(&report).map_err(|error| Error::File(error.to_string()))?)
}

fn run() -> Result<(), Error> {
    let mut args = std::env::args_os().skip(1);
    let Some(command) = args.next() else { return Err(Error::Usage(HELP.into())) };
    let rest: Vec<OsString> = args.collect();
    let command = command.to_string_lossy();
    if matches!(&*command, "-h" | "--help" | "help") || rest.iter().take_while(|arg| *arg != "--").any(|arg| arg == "-h" || arg == "--help") { return print(HELP); }
    if matches!(&*command, "-V" | "--version") { return print(concat!("darkslide ", env!("CARGO_PKG_VERSION"))); }
    let work = match &*command {
        "convert" => convert,
        "inspect" => inspect,
        "films" => {
            let options = options(rest.into_iter())?;
            if !options.files.is_empty() { return Err(usage("`films` takes nothing else.")); }
            return print(&films().profiles.iter().map(|film| format!("{:28}{}", film.id, film.name)).collect::<Vec<_>>().join("\n"));
        }
        other => return Err(usage(format!("There is no command “{other}”."))),
    };
    let options = options(rest.into_iter())?;
    let progress = Progress::new(options.quiet);
    let result = work(&options, &progress);
    progress.end();
    result
}

fn main() -> ExitCode {
    match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("{error}");
            ExitCode::from(error.exit_code())
        }
    }
}
