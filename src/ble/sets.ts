// Set numbers (docs/MORE-SETS.md). Plain functions, so scripts/verify-timing.mjs can run them.

/** The highest set the Lab offers. TO ADD MORE: raise this and SET_MAX in both gate
 *  sketches. The picker needs nothing: it lists whatever sets it can see. */
export const MAX_SETS = 8;
/** What firmware that does not say accepts: gate-g1-a4 and older. */
export const OLD_MAX_SET = 3;

// One per set, for telling badges apart at a glance. The number is always beside it, so a
// set past the end of this list is grey and still readable.
const COLORS = ['#2563eb', '#16a34a', '#a855f7', '#c2410c', '#be185d', '#0e7490', '#854d0e', '#4d7c0f'];
export const setColor = (s: number | null | undefined) => (s ? COLORS[s - 1] ?? '#475569' : '#475569');

/** The picker's rows: Sets 1-3 always, plus any other set in range. */
export function pickerSets(seen: (number | null)[]): number[] {
  return [...new Set([1, 2, 3, ...seen.filter((s): s is number => s != null && s > 0)])].sort((a, b) => a - b);
}

/** A status message has room for only the low 3 bits of the set number (Set 8 reads 0,
 *  Set 9 reads 1); the heartbeat has all of it. Believe the heartbeat when they agree. */
export function wholeSet(statusBits: number, heartbeatSet: number | null | undefined): number {
  return heartbeatSet != null && (heartbeatSet & 7) === statusBits ? heartbeatSet : statusBits;
}

/** Gates that would not take set `n`. gate-g1-a4 and older do not refuse a number above 3,
 *  they turn it into Set 3, on top of whoever is using that. So ask before sending. */
export function gatesTooOld(n: number, maxSetByMac: Record<string, number>): string[] {
  return Object.keys(maxSetByMac).filter((mac) => n > maxSetByMac[mac]);
}
