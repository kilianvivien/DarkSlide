//! 48 conversions as DarkSlide 1.4.0 made them: every film, lab style and
//! colour space, with random edits. The browser's tests read the same file.
use darkslide_core::{recipe::Recipe, Conversion};
use serde_json::Value;

#[test]
fn conversions_are_those_of_1_4_0() {
    let cases: Vec<Value> = serde_json::from_str(include_str!("conversion-1.4.0.json")).unwrap();
    let numbers = |value: &Value| value.as_array().unwrap().iter().map(|v| v.as_f64().unwrap()).collect::<Vec<_>>();
    for (index, case) in cases.iter().enumerate() {
        let recipe: Recipe = serde_json::from_value(case["recipe"].clone()).unwrap();
        let resolved = recipe.resolve();
        for (i, (now, then)) in resolved.parameters.iter().zip(numbers(&case["parameters"])).enumerate() {
            assert!((now - then).abs() <= 1e-9 * then.abs().max(1.0), "conversion {index}, number {i}: {now}, not {then}");
        }
        let lut: Vec<f32> = case["recipe"]["cubeLut"]["data"].as_array().map_or(Vec::new(), |data| data.iter().map(|v| v.as_f64().unwrap() as f32).collect());
        let start = case["start"].as_u64().unwrap();
        let mut data: Vec<f32> = (0..24).map(|i| (((i * 7919 + start) % 65536) as f64 / 65535.0) as f32).collect();
        assert!(Conversion::new(&resolved.parameters, &resolved.curves, &lut).unwrap().run(&mut data, 3));
        resolved.spatial.apply(&mut data, 8, 3);
        // 1.4.0 converted LUTs and embedded profiles without tables.
        let usual = lut.is_empty() && case["recipe"]["inputProfileId"].is_string();
        for (now, then) in data.iter().zip(numbers(&case["result"])) {
            let gap = ((*now as f64 * 65535.0).round() - then).abs();
            assert!(gap <= if usual { 1.0 } else { 32.0 }, "conversion {index}: {now}, not {}", then / 65535.0);
        }
    }
}
