// A run that is saved but not trusted: status 'suspect'. Pure, no imports.
//
// Only 'valid' runs reach averages, charts and personal bests, so the status is what keeps
// these out. This is only the words, in one place, so the Timer, Today and History agree.

export const CHECK_TIME = 'Check this time';
export const FALSE_START = 'Likely false start';

/** The label for a run that does not count, or null for an ordinary one. */
export function runFlag(status: string, rawJson: string | null | undefined): string | null {
  if (status === 'valid') return null;
  try {
    if (rawJson && JSON.parse(rawJson)?.falseStart) return FALSE_START;
  } catch {
    /* an unreadable row still gets the general label */
  }
  return CHECK_TIME;
}
