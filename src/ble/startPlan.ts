// The starts with a GO beep: which beeps, and how long before each. Pure.
//
// A start is a list of steps (startSteps). Gates from fw_ver 6 take the list as it is, so a new
// kind of start is a new list here and nothing on the gate.
//
// Mode 2 has three waits: Start to "on your marks" (a slider on the Timer, always a fixed time), from there
// to "set", and "set" to GO. Those two are fixed (min = max) or random between two. Quick
// start has one, to GO. The gate picks the random ones itself, so nothing depends on the radio.

import { EV_GO, EV_MARKS, EV_SET } from './beepSettings';

export type Wait = { min: number; max: number };
export type StartDelays = { marks: Wait; set: Wait; go: Wait; quick: Wait };
export type WaitKey = keyof StartDelays;

/** What starts the clock: the first gate, or GO after "on your marks" and "set", or GO alone. */
export type StartMode = 'mode1' | 'mode2' | 'quick';
export type GoStyle = Exclude<StartMode, 'mode1'>;

/** One beep and the wait before it. `event` is which of the gate's sounds (beepSettings.ts). */
export type StartStep = { cue: 'marks' | 'set' | 'go'; event: number; wait: Wait };

/** The beeps of a start. GO is always the last. */
export function startSteps(style: GoStyle, d: StartDelays): StartStep[] {
  if (style === 'quick') return [{ cue: 'go', event: EV_GO, wait: d.quick }];
  return [
    { cue: 'marks', event: EV_MARKS, wait: d.marks },
    { cue: 'set', event: EV_SET, wait: d.set },
    { cue: 'go', event: EV_GO, wait: d.go },
  ];
}

export const DEFAULT_DELAYS: StartDelays = {
  marks: { min: 0, max: 0 },
  set: { min: 5000, max: 5000 },
  go: { min: 1500, max: 3000 },
  quick: { min: 2000, max: 4000 },
};

/** ms. The gate takes 16 bits for each, so nothing here may pass 65 s. */
export const WAIT_LIMITS: Record<WaitKey, { min: number; max: number; step: number }> = {
  marks: { min: 0, max: 30000, step: 1000 },
  set: { min: 1000, max: 30000, step: 500 },
  go: { min: 500, max: 10000, step: 500 },
  quick: { min: 1000, max: 30000, step: 500 },
};

/** One end of a wait moved to `ms`. The other end gives way, so min never passes max. */
export function moveWait(w: Wait, end: 'min' | 'max' | 'both', ms: number, key: WaitKey): Wait {
  const l = WAIT_LIMITS[key];
  const v = Math.min(l.max, Math.max(l.min, Math.round(ms / l.step) * l.step));
  if (end === 'both') return { min: v, max: v };
  return end === 'min' ? { min: v, max: Math.max(v, w.max) } : { min: Math.min(v, w.min), max: v };
}

/** Fixed to random: open the range by one useful amount. Random to fixed: keep the shorter. */
export function setRandom(w: Wait, random: boolean, key: WaitKey): Wait {
  if (random === w.min < w.max) return w;
  if (!random) return { min: w.min, max: w.min };
  const l = WAIT_LIMITS[key];
  const wide = Math.max(l.step, 1500);
  return w.min + wide <= l.max ? moveWait(w, 'max', w.min + wide, key) : moveWait(w, 'min', w.max - wide, key);
}

/** What was saved, or the default for anything missing or out of range. The first wait has a
 *  key of its own. One inside `json` is from before the slider, when 10 s was the default and
 *  was saved along with any other change, so it is not read. */
export function parseDelays(json: string | null | undefined, marksMs?: string | null): StartDelays {
  let v: Partial<Record<WaitKey, Partial<Wait>>> | null = null;
  try {
    v = json ? JSON.parse(json) : null;
  } catch {
    /* defaults */
  }
  const one = (key: WaitKey): Wait => {
    const w = v?.[key];
    const l = WAIT_LIMITS[key];
    const ok = (n: unknown): n is number => typeof n === 'number' && n >= l.min && n <= l.max;
    return w && ok(w.min) && ok(w.max) && w.min <= w.max ? { min: w.min, max: w.max } : DEFAULT_DELAYS[key];
  };
  const m = marksMs ? Number(marksMs) : NaN;
  const { min, max } = WAIT_LIMITS.marks;
  const marks = m >= min && m <= max ? { min: m, max: m } : DEFAULT_DELAYS.marks;
  return { marks, set: one('set'), go: one('go'), quick: one('quick') };
}

export const pickWait = (w: Wait, random: () => number = Math.random): number =>
  Math.round(w.min + random() * (w.max - w.min));

/** "1.5 s" */
export const seconds = (ms: number): string => `${Number((ms / 1000).toFixed(1))} s`;
