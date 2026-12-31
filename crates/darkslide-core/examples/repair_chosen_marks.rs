//! Repairs the marks you choose and leaves every other pixel alone.
//!
//!     cargo run --release -p darkslide-core --example repair_chosen_marks

mod synthetic;
use synthetic::{negative, HEIGHT, WIDTH};

use darkslide_core::develop::{repair, Origin, Scan};
use darkslide_core::recipe::Film;
use darkslide_core::repair::{Mark, Shape};
use darkslide_core::{ColorSpace, CoreError};

fn main() -> Result<(), CoreError> {
    let data = negative();
    let origin = Origin::File { profile: ColorSpace::Srgb.into() };
    let scan = Scan::new(&data, WIDTH, HEIGHT, &origin)?;
    let dust = scan.find_dust(&scan.measure()?, Film::Negative, &|_, _| {})?;

    // Any rule will do. Here: the marks in the left half, and one of our own.
    let mut chosen: Vec<Mark> = dust.repair.iter().map(Mark::from)
        .filter(|mark| matches!(&mark.shape, Shape::Spot { center } if center.0 < 0.5)).collect();
    println!("{} of {} marks chosen", chosen.len(), dust.repair.len());
    chosen.push(Mark { shape: Shape::Spot { center: (0.6, 0.6) }, radius: 0.004, manual: true, detected: false });

    let repaired = repair(&scan, &chosen)?;
    let green = |data: &[u16], x: usize, y: usize| data[(y * WIDTH + x) * 3 + 1];
    println!("Dust at 520, 330: {} before, {} after", green(&data, 520, 330), green(&repaired, 520, 330));
    println!("Dust at 1240, 260, not chosen: {} before, {} after", green(&data, 1240, 260), green(&repaired, 1240, 260));
    assert!(green(&repaired, 520, 330) > green(&data, 520, 330));
    assert_eq!(green(&repaired, 1240, 260), green(&data, 1240, 260));
    Ok(())
}
