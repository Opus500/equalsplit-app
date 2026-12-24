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
/** Beats closer than this were not SENT this close: the phone slept, or the link
 *  stalled, and several arrived at once. They say nothing about how often they are sent. */
export const BATCH_MS = 400;
/** A gate that was lost and is beating again, but has not used its id for this long. */
export const NAMELESS_MS = 6000;
/** Beats already in flight when ids were assigned say nothing about after. */
const SETTLE_MS = 2500;

/** When the gate that keeps time restarts, its partner on a3 firmware goes on using the
 *  old clock, and calling itself synced, for up to one 10 s window. A run timed across the
 *  two clocks can be minutes out, so "synced" is not believed until this has passed. */
export const OLD_CLOCK_MS = 10000;

export type WatchVerdict = 'ok' | 'probe' | 'lost' | 'restarted';

type Watched = {
  id: number;
  /** last heard, by any frame */
  heard: number;
  /** last heartbeat, and how many in a row came at the fast rate */
  beat: number;
  fast: number;
  /** silent too long, and not yet shown to be back WITH its id */
  lost: boolean;
  /** when a lost gate was first heard again */
  backAt: number;
};

export class SessionWatch {
  private readonly gates = new Map<string, Watched>();
  private assignedAt = 0;
  private checkedAt = 0;
  private doubtUntil = 0;

  /** Ids were just (re)assigned: start watching these gates afresh. */
  begin(idToMac: Record<number, string>, now: number): void {
    const before = new Map(this.gates);
    this.gates.clear();
    this.assignedAt = now;
    this.checkedAt = now;
    for (const [id, mac] of Object.entries(idToMac)) {
      // Giving one gate its id back says nothing about another that is still silent.
      const old = before.get(mac);
      const gone = !!old?.lost && !old.backAt;
      this.gates.set(mac, { id: Number(id), heard: gone ? old!.heard : now, beat: 0, fast: 0, lost: gone, backAt: 0 });
    }
  }

  stop(): void {
    this.gates.clear();
    this.doubtUntil = 0;
  }

  /** These gates restarted. The lowest MAC of the pair is the one that keeps time. */
  restarted(ids: number[], now: number): void {
    const keeper = [...this.gates.keys()].sort()[0];
    if (keeper && ids.includes(this.gates.get(keeper)!.id)) this.doubtUntil = now + OLD_CLOCK_MS;
  }

  /** May a gate's own "synced" be believed? */
  trustsClocks(now: number): boolean {
    return now >= this.doubtUntil;
  }

  /** Gates that have gone silent and are not back yet. */
  lostIds(): number[] {
    return [...this.gates.values()].filter((g) => g.lost).map((g) => g.id);
  }

  heartbeat(mac: string, now: number): void {
    const g = this.gates.get(mac);
    if (!g) return;
    g.heard = now;
    if (g.lost && !g.backAt) g.backAt = now;
    if (now - this.assignedAt < SETTLE_MS) return;
    const gap = now - g.beat;
    if (g.beat && gap < BATCH_MS) return;
    g.fast = g.beat && gap < FAST_BEAT_MS ? g.fast + 1 : 0;
    g.beat = now;
  }

  /** Any frame carrying an assigned id proves the gate is on AND still has it. */
  heardId(id: number, now: number): void {
    for (const g of this.gates.values()) {
      if (g.id === id) {
        g.heard = now;
        g.fast = 0;
        g.lost = false; // it still has its id, so it never restarted: nothing to redo
        g.backAt = 0;
      }
    }
  }

  verdict(now: number): { verdict: WatchVerdict; ids: number[] } {
    const all = [...this.gates.values()];
    // The phone itself was asleep (app in the background): it heard nothing because it
    // was not listening. Start the silence count again rather than blame a gate.
    if (now - this.checkedAt > 6000) for (const g of all) g.heard = Math.max(g.heard, now);
    this.checkedAt = now;
    for (const g of all) {
      if (now - g.heard >= LOST_AFTER_MS) {
        g.lost = true;
        g.backAt = 0;
      }
    }
    const pick = (f: (g: Watched) => boolean) => all.filter(f).map((g) => g.id);
    const restarted = pick((g) => g.fast >= 2 || (g.lost && g.backAt > 0 && now - g.backAt >= NAMELESS_MS));
    if (restarted.length) return { verdict: 'restarted', ids: restarted };
    const lost = pick((g) => g.lost && !g.backAt);
    if (lost.length) return { verdict: 'lost', ids: lost };
    // Quiet, or back from silence without having used its id yet: ask it for its status.
    const quiet = pick((g) => g.lost || now - g.heard >= PROBE_AFTER_MS);
    if (quiet.length) return { verdict: 'probe', ids: quiet };
    return { verdict: 'ok', ids: [] };
  }
}
