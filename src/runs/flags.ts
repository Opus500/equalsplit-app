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

/** How a GO-started run was started, for the lists. Null for every other run. */
export function goTag(rawJson: string | null | undefined): string | null {
  try {
    const v = rawJson ? JSON.parse(rawJson) : null;
    if (v?.startSource === 'button') return 'button 2';
    if (v?.startSource !== 'buzzer') return null;
    return v.startStyle === 'quick' ? 'Quick start' : 'Mode 2';
  } catch {
    return null;
  }
}

/** A GO-started run's splits in words, for the lists that show one time per run. */
export function goNote(rawJson: string | null | undefined): string | null {
  try {
    const v = rawJson ? JSON.parse(rawJson) : null;
    const tag = goTag(rawJson);
    if (!tag) return null;
    const s = (ms: unknown) => (typeof ms === 'number' ? (ms / 1000).toFixed(2) : null);
    const parts = [
      tag === 'button 2' ? 'button 2 start' : tag,
      s(v.split1Ms) && `${s(v.split1Ms)} to gate 1`,
      s(v.split2Ms) && `${s(v.split2Ms)} between gates`,
    ];
    return parts.filter(Boolean).join(' · ');
  } catch {
    return null;
  }
}
