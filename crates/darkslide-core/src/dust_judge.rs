//! Decides what to repair, what to ask about and what to leave out. A small spot
//! that passes every test is repaired, and so is a hair on an even background.
//! Anything plausible but less certain is only suggested. Marks without evidence
//! are dropped.

use crate::dust_search::{find, Evidence, Findings, Level, LineEvidence, Mark, Mode, Point, Request, Source, Spot, SpotEvidence, View};
use crate::math::hypot;
use crate::pixels::{CoreError, Sample};

/// Why a mark is only suggested.
#[derive(Clone, Copy, PartialEq, Debug)]
#[cfg_attr(feature = "serde", derive(serde::Serialize), serde(rename_all = "camelCase"))]
pub enum Reason {
    /// The picture nearby holds similar detail.
    BusyGround,
    /// Dust is grey.
    Coloured,
    /// Not as sharp as something that lies on the film.
    Blurred,
    /// Lighter than its surroundings: a scratch, or a dark line in the picture.
    Scratch,
    /// It comes and goes, or its two sides differ, like an edge in the picture.
    Uneven,
    /// Long and straight, like a cable.
    Straight,
}

#[derive(Clone, Debug)]
#[cfg_attr(feature = "serde", derive(serde::Serialize))]
pub struct Candidate { pub mark: Mark, pub evidence: Evidence, pub reason: Reason }

/// The two groups never mix: only the first one may change the picture.
#[derive(Debug)]
#[cfg_attr(feature = "serde", derive(serde::Serialize))]
pub struct DustReport { pub repair: Vec<Mark>, pub review: Vec<Candidate> }

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Verdict { Repair, Review(Reason), Drop }

pub fn judge_spot(evidence: &SpotEvidence, level: Level) -> Verdict {
    let SpotEvidence { signal, colour, surroundings, uneven, rough, texture, sharpness } = *evidence;
    if level == Level::Low {
        let sure = signal >= 0.1 && surroundings <= 0.5 && texture <= 0.4 && rough <= 0.4 && colour <= 0.3 && sharpness >= 0.78 + surroundings * 0.5;
        return if sure { Verdict::Repair } else { Verdict::Drop };
    }
    // On smooth ground such as a sky, dust often lies near other dust, which must
    // not be mistaken for busy detail. A stronger neighbour is more likely a row of
    // lights.
    if signal >= 0.1 && surroundings <= 1.0 && uneven <= 0.25 && rough <= 0.25 && colour <= 0.2 && sharpness >= 0.75 { return Verdict::Repair; }
    let loose = level == Level::High;
    if signal < 0.05 || surroundings > (if loose { 0.8 } else { 0.55 }) || colour > 0.6 + rough || sharpness < 0.68 { return Verdict::Drop; }
    // On rough ground, picture detail can pass every other test.
    let reason = if !(surroundings <= 0.5 && texture <= 0.8 && rough <= 0.6) { Reason::BusyGround }
        else if colour > 0.35 + rough { Reason::Coloured }
        // The more the surroundings resemble the spot, the sharper it must be.
        else if sharpness < 0.72 + surroundings * 0.4 { Reason::Blurred }
        else { return Verdict::Repair };
    // Only what is worth a look: neither faint nor lost in busy detail.
    if loose || (signal >= 0.12 && texture <= 1.0 && surroundings <= 0.45) { Verdict::Review(reason) } else { Verdict::Drop }
}

pub fn judge_line(evidence: &LineEvidence, level: Level) -> Verdict {
    let LineEvidence { signal, coverage, colour, imbalance, rough, sharpness, length, bend } = *evidence;
    let loose = level == Level::High;
    // Hairs block light. Dark lines are nearly always cracks, cables and edges, so
    // a scratch has to lie on a very even background to be suggested.
    if signal.abs() < 0.04 || coverage < 0.8 || colour > 0.45 || imbalance > 0.2
        || rough > (if loose { 0.5 } else if signal > 0.0 { 0.36 } else { 0.2 })
        || sharpness < (if loose { 0.72 } else { 0.76 }) { return Verdict::Drop; }
    let reason = if signal <= 0.0 { Reason::Scratch }
        else if coverage < 0.95 || imbalance > 0.12 { Reason::Uneven }
        else if colour > 0.36 { Reason::Coloured }
        else if rough > 0.26 { Reason::BusyGround }
        else if sharpness < 0.75 + rough * 0.3 { Reason::Blurred }
        // A long straight line may be a cable, however sharp.
        else if bend < 0.05 && length > 0.02 { Reason::Straight }
        else { return Verdict::Repair };
    if level == Level::Low { Verdict::Drop } else { Verdict::Review(reason) }
}

/// Whether a spot covers a mark's place, or a point of its line.
fn is_at([width, height]: [f64; 2], spot: &Spot, mark: &Mark) -> bool {
    let near = |x: f64, y: f64, radius: f64| hypot((x - spot.cx) * width, (y - spot.cy) * height) < (spot.radius + radius) * hypot(width, height);
    match mark {
        Mark::Spot { cx, cy, radius } => near(*cx, *cy, *radius),
        Mark::Path { points, radius, .. } => points.iter().any(|point| near(point.x, point.y, *radius)),
    }
}

/// Whether some of the mark lies inside the user's crop.
fn is_visible([width, height]: [f64; 2], mark: &Mark, view: &View) -> bool {
    let (points, radius) = match mark {
        Mark::Spot { cx, cy, radius } => (&[Point { x: *cx, y: *cy }][..], radius),
        Mark::Path { points, radius, .. } => (points.as_slice(), radius),
    };
    let reach = radius * hypot(width, height);
    let (mut low, mut high) = ([f64::INFINITY; 2], [f64::NEG_INFINITY; 2]);
    for point in points {
        let (x, y) = (point.x * width - width / 2.0, point.y * height - height / 2.0);
        let turned = [
            x * view.cosine - y * view.sine + view.rotated_width / 2.0 - view.x,
            x * view.sine + y * view.cosine + view.rotated_height / 2.0 - view.y,
        ];
        for i in 0..2 { (low[i], high[i]) = (low[i].min(turned[i]), high[i].max(turned[i])); }
    }
    high[0] + reach >= 0.0 && low[0] - reach <= view.width && high[1] + reach >= 0.0 && low[1] - reach <= view.height
}

/// `size` is that of the scan.
pub fn judge(size: [f64; 2], request: &Request, Findings { proposals, soft }: Findings) -> DustReport {
    let mut report = DustReport { repair: Vec::new(), review: Vec::new() };
    for proposal in proposals {
        let verdict = match &proposal.evidence {
            Evidence::Spot(evidence) => judge_spot(evidence, request.level),
            Evidence::Line(evidence) => judge_line(evidence, request.level),
        };
        match verdict {
            Verdict::Repair => report.repair.push(proposal.mark),
            Verdict::Review(reason) => report.review.push(Candidate { mark: proposal.mark, evidence: proposal.evidence, reason }),
            Verdict::Drop => {}
        }
    }
    if request.mode != Mode::Scratches {
        // Where both find a speck, the one measured on this frame knows its size.
        let as_mark = |spot: &Spot| Mark::Spot { cx: spot.cx, cy: spot.cy, radius: spot.radius };
        let known = request.scanner_dust.iter().filter(|spot| !soft.iter().any(|other| is_at(size, spot, &as_mark(other))));
        let spots: Vec<Spot> = soft.iter().chain(known).copied().collect();
        // A hair that is repaired already covers what lies on it.
        let added: Vec<Mark> = spots.iter().filter(|spot| !report.repair.iter().any(|mark| matches!(mark, Mark::Path { .. }) && is_at(size, spot, mark))).map(as_mark).collect();
        // A spot replaces the crisp mark in the same place, a doubtful one too.
        let stays = |mark: &Mark| matches!(mark, Mark::Path { .. }) || !spots.iter().any(|spot| is_at(size, spot, mark));
        report.repair.retain(stays);
        report.review.retain(|candidate| stays(&candidate.mark));
        report.repair.extend(added);
    }
    if let Some(view) = &request.view {
        report.repair.retain(|mark| is_visible(size, mark, view));
        report.review.retain(|candidate| is_visible(size, &candidate.mark, view));
    }
    report
}

/// Looks for dust and decides. `report` gets the current step and how far it is.
pub fn search<T: Sample>(source: &Source<T>, request: &Request, report: &(dyn Fn(&str, f64) + Sync)) -> Result<DustReport, CoreError> {
    Ok(judge(source.size(), request, find(source, request, report)?))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::dust_search::{Bounds, Proposal};

    const SPOT: SpotEvidence = SpotEvidence { signal: 0.3, colour: 0.1, surroundings: 0.2, uneven: 0.15, rough: 0.2, texture: 0.2, sharpness: 1.0 };
    const HAIR: LineEvidence = LineEvidence { signal: 0.2, coverage: 1.0, colour: 0.1, imbalance: 0.05, rough: 0.1, sharpness: 0.9, length: 0.02, bend: 0.2 };
    const LEVELS: [Level; 3] = [Level::Low, Level::Normal, Level::High];

    #[test]
    fn sure_marks_are_repaired_at_every_level() {
        for level in LEVELS { assert_eq!((judge_spot(&SPOT, level), judge_line(&HAIR, level)), (Verdict::Repair, Verdict::Repair)); }
    }

    #[test]
    fn low_suggests_nothing_and_high_never_repairs_more_than_normal() {
        let steps = [0.03, 0.08, 0.2, 0.4, 0.6, 0.9];
        for surroundings in steps { for rough in steps { for texture in steps { for sharpness in [0.6, 0.7, 0.78, 0.9, 1.1] {
            let evidence = SpotEvidence { surroundings, uneven: f64::min(surroundings, rough), rough, texture, sharpness, ..SPOT };
            let [low, normal, high] = LEVELS.map(|level| judge_spot(&evidence, level));
            assert!(!matches!(low, Verdict::Review(_)));
            if low == Verdict::Repair { assert_eq!(normal, Verdict::Repair); }
            assert_eq!(high == Verdict::Repair, normal == Verdict::Repair);
            if let Verdict::Review(_) = normal { assert_eq!(high, normal); }
        } } } }
    }

    #[test]
    fn a_doubtful_line_says_why() {
        let why = |evidence: LineEvidence| judge_line(&evidence, Level::Normal);
        assert_eq!(why(LineEvidence { signal: -0.2, ..HAIR }), Verdict::Review(Reason::Scratch));
        assert_eq!(why(LineEvidence { coverage: 0.9, ..HAIR }), Verdict::Review(Reason::Uneven));
        assert_eq!(why(LineEvidence { colour: 0.4, ..HAIR }), Verdict::Review(Reason::Coloured));
        assert_eq!(why(LineEvidence { rough: 0.3, ..HAIR }), Verdict::Review(Reason::BusyGround));
        assert_eq!(why(LineEvidence { bend: 0.01, length: 0.1, ..HAIR }), Verdict::Review(Reason::Straight));
    }

    fn request(mode: Mode) -> Request {
        Request {
            level: Level::Normal, mode, max_radius: 8.0, film_base: None, is_slide: false,
            bounds: Bounds { x: 0, y: 0, width: 1000, height: 1000 }, view: None, scanner_dust: vec![Spot { cx: 0.5, cy: 0.5, radius: 0.01 }, Spot { cx: 0.2, cy: 0.2, radius: 0.01 }],
        }
    }
    fn findings() -> Findings {
        let spot = |cx: f64| Mark::Spot { cx, cy: cx, radius: 0.002 };
        Findings {
            proposals: vec![
                Proposal { mark: spot(0.5), evidence: Evidence::Spot(SpotEvidence { colour: 0.6, ..SPOT }) },
                Proposal { mark: spot(0.8), evidence: Evidence::Spot(SPOT) },
                Proposal { mark: Mark::Path { points: vec![Point { x: 0.1, y: 0.2 }, Point { x: 0.2, y: 0.2 }], radius: 0.002, width_along_path: vec![] }, evidence: Evidence::Line(HAIR) },
            ],
            soft: vec![Spot { cx: 0.501, cy: 0.5, radius: 0.01 }],
        }
    }

    #[test]
    fn each_speck_is_marked_once() {
        let report = judge([1000.0; 2], &request(Mode::Both), findings());
        // The soft spot stands for the doubtful mark and the scanner's, the hair for
        // the scanner dust on it.
        assert!(report.review.is_empty());
        assert_eq!(report.repair.len(), 3);
        assert!(matches!(report.repair[2], Mark::Spot { cx, .. } if cx == 0.501));
        let report = judge([1000.0; 2], &request(Mode::Scratches), findings());
        assert_eq!((report.repair.len(), report.review.len()), (2, 1));
        assert_eq!(report.review[0].reason, Reason::Coloured);
    }

    #[test]
    fn marks_outside_a_turned_crop_are_left_out() {
        // A quarter turn, then the top half: the left half of the scan.
        let view = View { cosine: 0.0, sine: 1.0, rotated_width: 1000.0, rotated_height: 1000.0, x: 0.0, y: 0.0, width: 1000.0, height: 450.0 };
        let report = judge([1000.0; 2], &Request { view: Some(view), scanner_dust: Vec::new(), ..request(Mode::Scratches) }, findings());
        assert!(report.review.is_empty());
        assert_eq!(report.repair.len(), 1);
        assert!(matches!(report.repair[0], Mark::Path { .. }));
    }
}
