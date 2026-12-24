// Gate-session bring-up, as a plain async function with its dependencies passed in,
// so it can be run against fake gates (scripts/verify-session.mjs). V2Provider owns
// the state; this owns the ORDER of things and when to give up.
//
//   discover two live gates -> provisional ids -> status (caps) -> roles, display
//   gate at start unless swapped -> clear queues -> both clocks synced -> ping -> ready
//
// Every step checks `alive()` first. A bring-up can take 15 s, and a link that
// dropped and came back inside that time used to leave the old one running over the
// new connection's empty state: it reached "ready" with no ids assigned, and no
// crossing was ever recognised until the app was reconnected by hand.

export const START_ID = 1;
export const FINISH_ID = 2;

export type BringUpPhase = 'discovering' | 'assigning' | 'syncing' | 'ready' | 'partial' | 'error';
export type BringUpStatus = { timeSynced: boolean; hasDisplay: boolean };

export type BringUpDeps = {
  /** false once this connection is gone — stop, and touch nothing more */
  alive: () => boolean;
  liveMacs: () => string[];
  status: (id: number) => BringUpStatus | undefined;
  clearStatuses: () => void;
  assign: (map: Record<number, string>) => Promise<void>;
  requestStatus: () => Promise<void>;
  clearQueue: () => Promise<void>;
  pingSync: () => Promise<void>;
  setPhase: (p: BringUpPhase) => void;
  log: (msg: string) => void;
  swapRoles: () => boolean;
  now: () => number;
  delay: (ms: number) => Promise<void>;
};

export type BringUpResult = 'ready' | 'partial' | 'error' | 'aborted';

class Aborted extends Error {}

export async function runBringUp(d: BringUpDeps): Promise<BringUpResult> {
  const check = () => {
    if (!d.alive()) throw new Aborted();
  };
  const step = async (p: Promise<void>) => {
    await p;
    check();
  };
  /** Wait for `pred`, asking for status every `askMs`. Status travels over an
   *  unacknowledged radio link, so one request is not enough to conclude anything. */
  const waitFor = async (pred: () => boolean, timeoutMs: number, askMs = 0) => {
    const deadline = d.now() + timeoutMs;
    let askedAt = d.now();
    while (!pred()) {
      if (d.now() >= deadline) return false;
      await step(d.delay(120));
      if (askMs && !pred() && d.now() - askedAt >= askMs) {
        askedAt = d.now();
        await step(d.requestStatus());
      }
    }
    return true;
  };
  const both = () => d.status(START_ID) != null && d.status(FINISH_ID) != null;
  const synced = () => !!d.status(START_ID)?.timeSynced && !!d.status(FINISH_ID)?.timeSynced;

  try {
    check();
    d.setPhase('discovering');
    d.clearStatuses();
    await waitFor(() => d.liveMacs().length >= 2, 6000);
    const macs = d.liveMacs().sort();
    if (macs.length < 2) {
      // Not an error: single-gate recovery, or the second gate is not powered yet.
      d.log(`bring-up: ${macs.length} gate(s) live — partial (recovery available)`);
      await step(d.requestStatus());
      d.setPhase('partial');
      return 'partial';
    }
    if (macs.length > 2) {
      d.log(`${macs.length} gates live on this set — timing uses ${macs[0]} & ${macs[1]}`);
    }

    // Provisional ids, so each status can be told apart.
    d.setPhase('assigning');
    let start = macs[0]!;
    let finish = macs[1]!;
    await step(d.assign({ [START_ID]: start, [FINISH_ID]: finish }));
    d.setPhase('syncing');
    await step(d.requestStatus());
    if (!(await waitFor(both, 4000, 900))) {
      d.log('bring-up: no STATUS_REPLY from both gates');
      d.setPhase('error');
      return 'error';
    }

    // The gate with a display is the start gate, unless the user swapped roles.
    const [a, b] = [start, finish];
    if (d.status(FINISH_ID)!.hasDisplay && !d.status(START_ID)!.hasDisplay) [start, finish] = [b, a];
    if (d.swapRoles()) [start, finish] = [finish, start];
    if (start !== a) {
      d.clearStatuses();
      await step(d.assign({ [START_ID]: start, [FINISH_ID]: finish }));
      await step(d.requestStatus());
      if (!(await waitFor(both, 4000, 900))) {
        // Going on to "ready" here would leave a gate still holding its old id.
        d.log('bring-up: a gate did not confirm its new role');
        d.setPhase('error');
        return 'error';
      }
    }

    await step(d.clearQueue());

    // A follower needs a second or two to hear the master's clock.
    if (!(await waitFor(synced, 12000, 900))) {
      d.log('bring-up: gates not both time_synced yet — splits withheld until they are');
    }
    await step(d.pingSync());
    d.setPhase('ready');
    d.log(`ready — start=${start} finish=${finish}`);
    return 'ready';
  } catch (e) {
    if (e instanceof Aborted || !d.alive()) return 'aborted';
    d.log(`bring-up failed: ${String(e)}`);
    d.setPhase('error');
    return 'error';
  }
}
