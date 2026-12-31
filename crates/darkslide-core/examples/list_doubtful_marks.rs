//! What the dust search repairs by itself, and what it would only suggest.
//!
//!     cargo run --release -p darkslide-core --example list_doubtful_marks

mod synthetic;
use synthetic::{negative, HEIGHT, WIDTH};

use darkslide_core::develop::{Origin, Scan};
use darkslide_core::dust_search::Mark;
use darkslide_core::recipe::Film;
use darkslide_core::{ColorSpace, CoreError};

fn main() -> Result<(), CoreError> {
    let data = negative();
    let origin = Origin::File { profile: ColorSpace::Srgb.into() };
    let scan = Scan::new(&data, WIDTH, HEIGHT, &origin)?;
    let dust = scan.find_dust(&scan.measure()?, Film::Negative, &|_, _| {})?;

    println!("{} certain marks", dust.repair.len());
    println!("{} doubtful marks:", dust.review.len());
    for candidate in &dust.review {
        // Places are shares of the width and height, radii of the diagonal.
        let (kind, x, y) = match &candidate.mark {
            Mark::Spot { cx, cy, .. } => ("spot", *cx, *cy),
            Mark::Path { points, .. } => ("line", points[0].x, points[0].y),
        };
        println!("  {kind} at {:.0}, {:.0}: {:?}", x * WIDTH as f64, y * HEIGHT as f64, candidate.reason);
    }
    assert!(!dust.repair.is_empty() && !dust.review.is_empty(), "the picture holds both kinds");
    Ok(())
}
