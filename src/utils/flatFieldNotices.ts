import type { FlatFieldChoice } from '../types';
import { isSameCapture } from './flatFieldAnswers';
import { toFlatFieldChoice, type ScanCapture } from './flatFieldStore';
import { describeSetup, type FlatFieldMatch, type FlatFieldReference } from './matchFlatField';
import { pushToast } from './toastStore';

// Says once per setup what happened to the flat field, not for every frame.
let told: Array<{ kind: FlatFieldMatch['kind']; scan: ScanCapture }> = [];
const DECIDE_MS = 60_000;

/** Without `onUse`, the scan is not open and its notice has no buttons. */
export function noticeFlatField(
  fileName: string,
  scan: ScanCapture,
  match: FlatFieldMatch | null,
  onUse?: (choice: FlatFieldChoice | null) => void,
) {
  if (!match || match.kind === 'none' || (match.kind === 'match' && !match.unnamedLens)) return;
  if (told.some((item) => item.kind === match.kind && isSameCapture(item.scan, scan))) return;
  told.push({ kind: match.kind, scan });
  const offer = (reference: FlatFieldReference, label: string) => (
    onUse && { label, run: () => onUse(toFlatFieldChoice(reference)) }
  );
  const elsewhere = onUse
    ? 'You can also choose one in Develop, under Scanning Corrections.'
    : 'Open one of these scans to choose.';

  if (match.kind === 'match') {
    pushToast({
      level: 'info',
      title: 'Flat field matched without a lens name',
      message: `The camera noted no lens for ${fileName}. DarkSlide used ${match.reference.profile.name}. If the lens was another one, choose a different flat field in Develop, under Scanning Corrections.`,
      dismissAfterMs: 12_000,
    });
  } else if (match.kind === 'ask') {
    const [first, second] = match.candidates.slice(-2).reverse();
    pushToast({
      level: 'warning',
      title: `${match.candidates.length} flat fields match`,
      message: `${fileName} opened without one, as DarkSlide cannot tell which is right. ${elsewhere}`,
      action: offer(first, `Use ${first.profile.name}`),
      secondAction: offer(second, `Use ${second.profile.name}`),
      dismissAfterMs: DECIDE_MS,
    });
  } else if (match.kind === 'mismatch') {
    const { closest, differs } = match;
    pushToast({
      level: 'warning',
      title: 'Flat field not applied',
      message: `${fileName} was taken with ${describeSetup(scan.setup, differs)}, the reference ${closest.profile.name} with ${describeSetup(closest.setup, differs)}. ${elsewhere}`,
      action: offer(closest, 'Use Anyway'),
      dismissAfterMs: DECIDE_MS,
    });
  } else if (match.kind === 'unknown-setup') {
    pushToast({
      level: 'info',
      title: 'Flat field from DarkSlide 1.4',
      message: `${match.reference.profile.name} does not say which lens and aperture it belongs to, so every scan of its size gets it. Add a new reference in Settings > Calibration to have them matched.`,
      dismissAfterMs: 12_000,
    });
  } else {
    pushToast({
      level: 'warning',
      title: 'Flat field not applied',
      message: `${fileName} comes from a different camera or crop than your flat-field references. Add one in Settings > Calibration.`,
    });
  }
}

export function resetFlatFieldNoticesForTests() {
  told = [];
}
