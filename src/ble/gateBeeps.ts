// The app's half of the gate's beeps (v3 boards, gate-g2-b7).
//
// The gate decides loudness, rhythm and the wait of about a second after the finish.
// This decides WHICH gate is told, WHEN, and when not to: a finish beep must never sound
// for a run that was discarded, or over a rep that has already been armed.
// Pure (no React, no BLE), so scripts/verify-beeps.mjs can run it.

import { BeepPattern } from './v2constants';

/** Gate to gate commands are not acknowledged, so the finish beep goes twice. The gate
 *  takes the second copy as the same beep. */
export const FINISH_COPY_MS = 120;
/** After this long nothing can still be waiting on the gate. */
const CANCEL_WINDOW_MS = 2000;

export type GateBeepDeps = {
  /** Fire and forget: a beep that cannot be sent must never fail a rep. */
  send: (gateId: number, pattern: BeepPattern) => void;
  /** This gate has a buzzer. Nothing is sent to one that does not. */
  hasBuzzer: (gateId: number) => boolean;
  /** A rep is armed, running, or waiting for its sensors. */
  busy: () => boolean;
  now: () => number;
  later: (fn: () => void, ms: number) => void;
};

export class GateBeeps {
  private token = 0;
  private last: { gateId: number; at: number } | null = null;
  constructor(private readonly d: GateBeepDeps) {}

  armed(gateId: number): void {
    if (this.d.hasBuzzer(gateId)) this.d.send(gateId, BeepPattern.Armed);
  }

  /** The run is saved. Say so on the gate it finished at. */
  finished(gateId: number): void {
    if (!this.d.hasBuzzer(gateId) || this.d.busy()) return;
    const token = ++this.token;
    this.last = { gateId, at: this.d.now() };
    this.d.send(gateId, BeepPattern.Finish);
    this.d.later(() => {
      if (token === this.token && !this.d.busy()) this.d.send(gateId, BeepPattern.Finish);
    }, FINISH_COPY_MS);
  }

  /** The run was discarded, or another rep is starting. */
  cancelFinish(): void {
    this.token += 1; // the second copy, if it has not gone yet
    const last = this.last;
    this.last = null;
    if (!last || this.d.now() - last.at > CANCEL_WINDOW_MS) return;
    this.d.send(last.gateId, BeepPattern.CancelFinish);
  }
}
