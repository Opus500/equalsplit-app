// The gate's sounds, as the app sets them (v3 boards, gate-g2-b8 on; the ninth from b14).
//
// Pitch, length and count are the coach's. Loudness is not: the gate fixes it per sound.
// The gate keeps the values, so they hold for runs started with its buttons too.
// One sound travels as one u32 (SET_PARAM 0x0010 + event, and GATE_INFO [12..15]):
// hz in bits 0-11, ms in 12-21, count in 22-24. 0 written means "back to the default".

export type BeepSound = { hz: number; ms: number; count: number };

/** Index = the event number on the wire. Defaults match EV_DEFAULT in gate-g2.ino. */
export const BEEP_EVENTS: readonly { label: string; def: BeepSound }[] = [
  { label: 'Gate turned on', def: { hz: 2000, ms: 60, count: 1 } },
  { label: 'Gate armed', def: { hz: 2000, ms: 80, count: 1 } },
  { label: 'Button 2 released', def: { hz: 2000, ms: 300, count: 1 } },
  { label: 'Run finished', def: { hz: 2000, ms: 120, count: 2 } },
  { label: 'Run timed out', def: { hz: 2000, ms: 400, count: 1 } },
  { label: 'Battery low', def: { hz: 2000, ms: 150, count: 3 } },
  { label: 'Mode 2: “set”', def: { hz: 2000, ms: 100, count: 1 } },
  { label: 'Mode 2 and Quick start: GO', def: { hz: 2000, ms: 800, count: 1 } },
  { label: 'Mode 2: “on your marks”', def: { hz: 2000, ms: 100, count: 1 } },
];
export const EV_SET = 6;
export const EV_GO = 7;
export const EV_MARKS = 8;
/** The order they are heard in, which is not the order they were added in. */
export const BEEP_ORDER: readonly number[] = [0, 1, 2, 3, 4, 5, EV_MARKS, EV_SET, EV_GO];
/** How many of them a gate knows. fw_ver 5 (FW_MODE2) brought the ninth. */
export const beepCountOf = (fwVer: number | undefined): number => ((fwVer ?? 0) >= 5 ? BEEP_EVENTS.length : 8);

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

// The same numbers in words. Each step covers a range, so a sound set to an exact number
// still shows as the nearest word, and picking a word sets the value in the middle of it.
type Step = { label: string; value: number; upTo: number; words?: string };
export const LENGTH_STEPS: readonly Step[] = [
  { label: 'Short', value: 80, upTo: 120 },
  { label: 'Medium', value: 200, upTo: 290 },
  { label: 'Long', value: 400, upTo: 600 },
  { label: 'Longest', value: 800, upTo: Infinity, words: 'very long' },
];
export const PITCH_STEPS: readonly Step[] = [
  { label: 'Low', value: 1500, upTo: 1750 },
  { label: 'Medium', value: 2000, upTo: 2500 },
  { label: 'High', value: 3000, upTo: Infinity },
];
export const stepOf = (steps: readonly Step[], v: number): Step => steps.find((s) => v <= s.upTo) ?? steps[steps.length - 1];

/** "2 short beeps", "1 long beep, high". Medium pitch is the normal one and goes unsaid. */
export function describeSound(s: BeepSound): string {
  const pitch = stepOf(PITCH_STEPS, s.hz).label;
  const len = stepOf(LENGTH_STEPS, s.ms);
  return `${s.count} ${len.words ?? len.label.toLowerCase()} beep${s.count === 1 ? '' : 's'}${
    pitch === 'Medium' ? '' : `, ${pitch.toLowerCase()}`
  }`;
}
