// NOTHING IS TIMED ON A SENSOR THAT HAS NOT PROVED IT IS AT FULL SPEED. An idle g2 gate
// slows its TF-Luna to 10 readings a second, where a crossing is stamped up to 0.1 s late.
// Starting a rep wakes it; this decides whether it has woken, and how long to wait.
//
// Plain functions with the clock passed in, so scripts/verify-sensors.mjs can run them.
// V2Provider owns the engines and the messages on screen.
import type { GateHw } from './v2';
import { CAP2_TIMING_ACK, GI_LUNA_LOW, GI_LUNA_WAKING } from './v2constants';

/** Long enough for a gate to repeat itself once: it reports on change, then every 2 s. */
export const SENSOR_WAIT_MS = 2500;
/** GATE_INFO comes every 2 s, so older than this is no evidence about now. */
export const HEARD_WITHIN_MS = 6000;
const POLL_MS = 20;

const slow = (h: GateHw) => (h.flags & (GI_LUNA_LOW | GI_LUNA_WAKING)) !== 0;

/** Gates whose sensor is not PROVED to be at full speed. `heardAt` has an entry for every
 *  gate that has shown it runs g2 firmware; older firmware never slows its sensor, never
 *  appears here, and so never holds a rep. `need` limits it to the gates the rep uses. */
export function unprovenGates(
  hw: Record<number, GateHw>,
  heardAt: Record<number, number>,
  now: number,
  need: number[] | null = null,
): number[] {
  return Object.keys(heardAt)
    .map(Number)
    .filter((id) => need == null || need.includes(id))
    .filter((id) => {
      const h = hw[id];
      if (!h || now - heardAt[id] > HEARD_WITHIN_MS || slow(h)) return true;
      // Awake is not enough: a gate that has not yet heard that a rep is starting may be
      // about to slow down. Builds before b5 cannot say, so their speed flags must do.
      return (h.caps2 & CAP2_TIMING_ACK) !== 0 && !h.timing;
    })
    .sort((a, b) => a - b);
}

/** Gates that SAY their sensor is slow. For a rep already armed, where one missing
 *  message must not take the rep away. */
export function slowGates(hw: Record<number, GateHw>, need: number[] | null = null): number[] {
  return Object.keys(hw)
    .map(Number)
    .filter((id) => (need == null || need.includes(id)) && slow(hw[id]))
    .sort((a, b) => a - b);
}

export type SensorWait = { result: 'ready'; ms: number } | { result: 'slow'; gates: number[] } | { result: 'cancelled' };

/** Wait until no gate is unproven. There is no third way out: it is ready, it is slow and
 *  nothing may be armed, or the start was cancelled meanwhile. */
export async function waitForSensors(deps: {
  unproven: () => number[];
  current: () => boolean;
  now: () => number;
  delay: (ms: number) => Promise<void>;
}): Promise<SensorWait> {
  const t0 = deps.now();
  for (;;) {
    if (!deps.current()) return { result: 'cancelled' };
    const gates = deps.unproven();
    const ms = deps.now() - t0;
    if (!gates.length) return { result: 'ready', ms };
    if (ms >= SENSOR_WAIT_MS) return { result: 'slow', gates };
    await deps.delay(POLL_MS);
  }
}

/** What the coach reads. `what` is what happened to the rep. */
export function sensorMessage(gates: number[], what: 'not-started' | 'stopped', startId: number): { title: string; body: string } {
  const one = gates.length === 1;
  const who = one ? `The ${gates[0] === startId ? 'start' : 'finish'} gate’s sensor has` : 'The sensors on both gates have';
  return {
    title: what === 'not-started' ? 'Not started' : 'Rep stopped',
    body:
      `${who} not confirmed full speed, so the time could be wrong. ` +
      (what === 'not-started' ? 'Nothing was timed. ' : 'The rep was stopped and nothing was saved. ') +
      `If this keeps happening, turn ${one ? 'that gate' : 'both gates'} off and on.`,
  };
}
