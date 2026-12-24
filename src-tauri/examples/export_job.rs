// Runs export jobs written by evaluation/bench/export.ts: <job> <samples> <output>, any number of times.
fn main() {
    let args: Vec<std::path::PathBuf> = std::env::args().skip(1).map(Into::into).collect();
    for job in args.chunks_exact(3) {
        let took = darkslide_lib::benchmark_export(&job[0], &job[1], &job[2]).expect("export failed");
        println!("{took:.0}");
    }
}
