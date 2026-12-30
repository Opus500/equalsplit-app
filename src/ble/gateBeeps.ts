// The app's half of the gate's beeps (v3 boards, gate-g2-b7 on).
//
// The gate decides the sound and the wait of about a second after the finish. This decides
// WHICH gates are told, WHEN, and when not to: a finish beep must never sound for a run
// that was discarded, or over a rep that has already been armed.
// Pure (no React, no BLE), so scripts/verify-beeps.mjs can run it.

import { BeepPattern } from './v2constants';

/** Gate to gate commands are not acknowledged, so the finish beep goes twice. The gate
 *  takes the second copy as the same beep. */
export const FINISH_COPY_MS = 120;
/** After this long nothing can still be waiting on a gate. */
const CANCEL_WINDOW_MS = 2000;

/** What a gate can do: 'timed' beeps a second after a given instant, so both gates sound
 *  together (b8). 'old' only counts from its own last crossing (b7 and before). */
export type Buzzer = 'none' | 'old' | 'timed';

export type GateBeepDeps = {
  /** Fire and forget: a beep that cannot be sent must never fail a rep. finishUs goes with
   *  BeepPattern.FinishAt only. */
  send: (gateId: number, pattern: BeepPattern, finishUs?: number) => void;
  buzzer: (gateId: number) => Buzzer;
  /** Every gate in the session. */
  gateIds: readonly number[];
  /** A rep is armed, running, or waiting for its sensors. */
  busy: () => boolean;
  now: () => number;
  later: (fn: () => void, ms: number) => void;
};

export class GateBeeps {
  private token = 0;
  private last: { gateIds: number[]; at: number } | null = null;
  constructor(private readonly d: GateBeepDeps) {}

  armed(gateId: number): void {
    if (this.d.buzzer(gateId) !== 'none') this.d.send(gateId, BeepPattern.Armed);
  }

  /** The run is saved. Say so on both gates; an older one only if the run finished at it. */
  finished(finishGateId: number, finishUs: number): void {
    if (this.d.busy()) return;
    const to = this.d.gateIds.filter(
      (id) => this.d.buzzer(id) === 'timed' || (this.d.buzzer(id) === 'old' && id === finishGateId),
    );
    if (!to.length) return;
    const token = ++this.token;
    this.last = { gateIds: to, at: this.d.now() };
    const tell = () => {
      for (const id of to) {
        if (this.d.buzzer(id) === 'timed') this.d.send(id, BeepPattern.FinishAt, finishUs);
        else this.d.send(id, BeepPattern.Finish);
      }
    };
    tell();
    this.d.later(() => {
      if (token === this.token && !this.d.busy()) tell();
    }, FINISH_COPY_MS);
  }

  /** The run was discarded, or another rep is starting. */
  cancelFinish(): void {
    this.token += 1; // the second copy, if it has not gone yet
    const last = this.last;
    this.last = null;
    if (!last || this.d.now() - last.at > CANCEL_WINDOW_MS) return;
    for (const id of last.gateIds) this.d.send(id, BeepPattern.CancelFinish);
  }
}
