//! From a negative to a positive, with nothing chosen by hand.
//!
//!     cargo run --release -p darkslide-core --example convert

mod synthetic;
use synthetic::{negative, HEIGHT, WIDTH};

use darkslide_core::develop::{Look, Origin, Scan};
use darkslide_core::films::films;
use darkslide_core::{ColorSpace, CoreError};

fn main() -> Result<(), CoreError> {
    let data = negative();
    let origin = Origin::File { profile: ColorSpace::Srgb.into() };
    let scan = Scan::new(&data, WIDTH, HEIGHT, &origin)?;

    let measured = scan.measure()?;
    let base = measured.film_base.expect("the picture has a clear border").sample;
    println!("Film base: {:.0} {:.0} {:.0}", base.r, base.g, base.b);

    let film = films().profiles.iter().find(|film| film.id == "generic-color").expect("a film of the app");
    let look = Look::built_in(film);
    let recipe = scan.recipe(&measured, &look)?;
    let picture = scan.convert(&recipe, &look, 0, &|_| {})?;

    let green = |x: usize, y: usize| picture[(y * WIDTH + x) * 3 + 1];
    let (sky, ground, border) = (green(900, 300), green(900, 1000), green(20, 20));
    println!("Sky {sky}, ground {ground}, clear film {border}");
    assert!(sky > ground && ground > border, "the sky must be bright and clear film black");
    Ok(())
}
