// After bring-up the session was assumed good for as long as the phone stayed
// connected. But the phone is connected to ONE gate; the other can be switched off,
// or have its battery swapped, and the screen went on saying "Both gates ready".
//
// Two facts from the firmware (every version since f2) tell the difference:
//   * a gate broadcasts a heartbeat every 5 s once it has an id, every 1 s before;
//   * ids live in RAM, so a gate that restarts comes back with no id.
// So SILENCE means it is off or out of range, and a FAST heartbeat means it
// restarted and nothing it reports will be recognised until it is given its id back.
//
// Pure: no React, no BLE. scripts/verify-session.mjs runs it.

/** Heartbeats are unacknowledged and come every 5 s, so missing one or two is
 *  ordinary at long range. Ask at 12 s; only call it gone at 20 s. */
export const PROBE_AFTER_MS = 12000;
export const LOST_AFTER_MS = 20000;
/** Two beats in a row closer than this: the 1 s, no-id cadence. */
export const FAST_BEAT_MS = 2500;
/** Beats already in flight when ids were assigned say nothing about after. */
const SETTLE_MS = 2500;

export type WatchVerdict = 'ok' | 'probe' | 'lost' | 'restarted';

export class SessionWatch {
  private readonly gates = new Map<string, { id: number; heard: number; beat: number; fast: number }>();
  private assignedAt = 0;
  private checkedAt = 0;

  /** Ids were just (re)assigned: start watching these gates afresh. */
  begin(idToMac: Record<number, string>, now: number): void {
    this.gates.clear();
    this.assignedAt = now;
    this.checkedAt = now;
    for (const [id, mac] of Object.entries(idToMac)) {
      this.gates.set(mac, { id: Number(id), heard: now, beat: 0, fast: 0 });
    }
  }

  stop(): void {
    this.gates.clear();
  }

  heartbeat(mac: string, now: number): void {
    const g = this.gates.get(mac);
    if (!g) return;
    g.heard = now;
    if (now - this.assignedAt < SETTLE_MS) return;
    g.fast = g.beat && now - g.beat < FAST_BEAT_MS ? g.fast + 1 : 0;
    g.beat = now;
  }

  /** Any frame carrying an assigned id proves the gate is on AND still has it. */
  heardId(id: number, now: number): void {
    for (const g of this.gates.values()) {
      if (g.id === id) {
        g.heard = now;
        g.fast = 0;
      }
    }
  }

  verdict(now: number): { verdict: WatchVerdict; ids: number[] } {
    const all = [...this.gates.values()];
    // The phone itself was asleep (app in the background): it heard nothing because it
    // was not listening. Start the silence count again rather than blame a gate.
    if (now - this.checkedAt > 6000) for (const g of all) g.heard = Math.max(g.heard, now);
    this.checkedAt = now;
    const pick = (f: (g: { heard: number; fast: number }) => boolean) => all.filter(f).map((g) => g.id);
    const restarted = pick((g) => g.fast >= 2);
    if (restarted.length) return { verdict: 'restarted', ids: restarted };
    const lost = pick((g) => now - g.heard >= LOST_AFTER_MS);
    if (lost.length) return { verdict: 'lost', ids: lost };
    const quiet = pick((g) => now - g.heard >= PROBE_AFTER_MS);
    if (quiet.length) return { verdict: 'probe', ids: quiet };
    return { verdict: 'ok', ids: [] };
  }
}
