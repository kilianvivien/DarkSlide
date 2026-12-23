// Runs analysis requests written by evaluation/bench/analysis.ts: <samples> <request>...
fn main() {
    let args: Vec<std::path::PathBuf> = std::env::args().skip(1).map(Into::into).collect();
    for (took, reply) in darkslide_lib::benchmark_analysis(&args[0], &args[1..]).expect("analysis failed") {
        println!("{took:.0} {reply}");
    }
}
