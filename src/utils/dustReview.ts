import { resolveDustRemovalSettings } from '../constants';
import { DustMark, DustPathPoint, DustRemovalSettings } from '../types';

// Detection does not depend on the look, so a mark comes back at the same
// place. The slack covers a different sensitivity or crop.
const SAME_PLACE = 0.003;

function centreOf(mark: DustMark): DustPathPoint {
  return mark.kind === 'path' ? mark.points[mark.points.length >> 1] : { x: mark.cx, y: mark.cy };
}

function isAt(mark: DustMark, places: DustPathPoint[]) {
  const centre = centreOf(mark);
  return places.some((place) => Math.abs(place.x - centre.x) < SAME_PLACE && Math.abs(place.y - centre.y) < SAME_PLACE);
}

// Marks that change the picture. Suggestions wait for the user.
export function getRepairMarks(dustRemoval?: Partial<DustRemovalSettings> | null): DustMark[] {
  return resolveDustRemovalSettings(dustRemoval).marks.filter((mark) => mark.review !== true);
}

// An accepted suggestion is the user's own mark, so detecting again keeps it.
export function acceptMark(mark: DustMark): DustMark {
  const { review: _review, ...accepted } = mark;
  return { ...accepted, source: 'manual', suggested: true };
}

// Replaces the marks and remembers which automatic ones were removed by hand.
export function withMarks(dustRemoval: DustRemovalSettings, marks: DustMark[]): DustRemovalSettings {
  const kept = new Set(marks.map((mark) => mark.id));
  const removed = dustRemoval.marks.filter((mark) => mark.source === 'auto' && !kept.has(mark.id)).map(centreOf);
  return { ...dustRemoval, marks, ...(removed.length > 0 ? { dismissed: [...(dustRemoval.dismissed ?? []), ...removed] } : {}) };
}

// Answers from the review, by mark: true is dust, false is not. Looking at
// finished repairs only ever answers false, which takes the repair back.
export type DustAnswers = Record<string, boolean>;

export function withAnswers(dustRemoval: DustRemovalSettings, answers: DustAnswers): DustRemovalSettings {
  const marks = dustRemoval.marks
    .filter((mark) => !(mark.source === 'auto' && answers[mark.id] === false))
    .map((mark) => (mark.review && answers[mark.id] ? acceptMark(mark) : mark));
  return withMarks(dustRemoval, marks);
}

export function withDetectedMarks(dustRemoval: DustRemovalSettings, detected: DustMark[]): DustRemovalSettings {
  const manual = dustRemoval.marks.filter((mark) => mark.source === 'manual');
  const settled = [...(dustRemoval.dismissed ?? []), ...manual.map(centreOf)];
  return { ...dustRemoval, marks: [...manual, ...detected.filter((mark) => !isAt(mark, settled))] };
}
