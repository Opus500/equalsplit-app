// The gate's eight sounds, as the app sets them (v3 boards, gate-g2-b8 on).
//
// Pitch, length and count are the coach's. Loudness is not: the gate fixes it per sound.
// The gate keeps the values, so they hold for runs started with its buttons too.
// One sound travels as one u32 (SET_PARAM 0x0010 + event, and GATE_INFO [12..15]):
// hz in bits 0-11, ms in 12-21, count in 22-24. 0 written means "back to the default".

export type BeepSound = { hz: number; ms: number; count: number };

/** Index = the event number on the wire. Defaults match EV_DEFAULT in gate-g2.ino. */
export const BEEP_EVENTS: readonly { label: string; def: BeepSound }[] = [
  { label: 'Power on', def: { hz: 2000, ms: 60, count: 1 } },
  { label: 'Armed', def: { hz: 2000, ms: 80, count: 1 } },
  { label: 'Button 2 release', def: { hz: 2000, ms: 300, count: 1 } },
  { label: 'Finish', def: { hz: 2000, ms: 120, count: 2 } },
  { label: 'Timeout', def: { hz: 2000, ms: 400, count: 1 } },
  { label: 'Low battery', def: { hz: 2000, ms: 150, count: 3 } },
  { label: '“Set”', def: { hz: 2000, ms: 100, count: 1 } },
  { label: '“Go”', def: { hz: 2000, ms: 300, count: 1 } },
];

export const BEEP_LIMITS = {
  hz: { min: 1000, max: 4000, step: 50 },
  ms: { min: 30, max: 1000, step: 10 },
  count: { min: 1, max: 5, step: 1 },
} as const;

/** SET_PARAM id of event 0; event n is this plus n. */
export const PARAM_BEEP_BASE = 0x0010;

const fit = (v: number, l: { min: number; max: number }) => Math.min(l.max, Math.max(l.min, Math.round(v)));
export const clampSound = (s: BeepSound): BeepSound => ({
  hz: fit(s.hz, BEEP_LIMITS.hz),
  ms: fit(s.ms, BEEP_LIMITS.ms),
  count: fit(s.count, BEEP_LIMITS.count),
});
export const packSound = (s: BeepSound): number => {
  const c = clampSound(s);
  return (c.hz | (c.ms << 12) | (c.count << 22)) >>> 0;
};
/** null for anything a gate would refuse, so a garbled frame shows nothing. */
export function unpackSound(v: number): BeepSound | null {
  const s = { hz: v & 0xfff, ms: (v >>> 12) & 0x3ff, count: v >>> 22 };
  const c = clampSound(s);
  return c.hz === s.hz && c.ms === s.ms && c.count === s.count ? s : null;
}
export const sameSound = (a: BeepSound | undefined, b: BeepSound | undefined): boolean =>
  !!a && !!b && a.hz === b.hz && a.ms === b.ms && a.count === b.count;
