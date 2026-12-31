import type { CaptureSetup, FlatFieldChoice } from '../types';
import { isSameSetup } from './matchFlatField';

// What the user answered for a setup, so that the rest of a roll does not ask
// again. Kept until the app closes or the references change.

interface Scan { width: number; height: number; setup: CaptureSetup }

let answers: Array<{ scan: Scan; choice: FlatFieldChoice | null }> = [];

export const isSameCapture = (left: Scan, right: Scan) => (
  left.width === right.width && left.height === right.height && isSameSetup(left.setup, right.setup)
);

export function decideByAnswer(scan: Scan): FlatFieldChoice | null | undefined {
  return answers.find((answer) => isSameCapture(answer.scan, scan))?.choice;
}

export function rememberFlatFieldAnswer(scan: Scan, choice: FlatFieldChoice | null) {
  answers = [...answers.filter((answer) => !isSameCapture(answer.scan, scan)), { scan, choice }];
}

export function forgetFlatFieldAnswers() {
  answers = [];
}
