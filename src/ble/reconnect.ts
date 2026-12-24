// The reconnect loop, apart from React so it can be tested.
//
// `isCurrent()` is checked after EVERY await. A connect attempt can take 10 s, and in
// that time the coach may have tapped Cancel or picked another set. The old loop only
// looked before each attempt, so a late success attached the gate they had just left —
// over the one they had chosen.

/** Two attempts at the SAME gate share one connection. Run side by side, the one that
 *  loses hangs up as it leaves, and takes the winner's link with it. */
export function onePerGate<D extends { id: string }>(connect: (d: D) => Promise<D>): (d: D) => Promise<D> {
  const running = new Map<string, Promise<D>>();
  return async (d) => {
    for (let r = running.get(d.id); r; r = running.get(d.id)) {
      try {
        return await r;
      } catch {
        // That one was cancelled or refused. This caller still wants the gate: try again.
      }
    }
    const mine = connect(d).finally(() => running.delete(d.id));
    running.set(d.id, mine);
    return mine;
  };
}

export type ReconnectDeps<D> = {
  connect: () => Promise<D>;
  isCurrent: () => boolean;
  attach: (d: D) => void;
  /** a link that came up after it was no longer wanted: let it go */
  release: (d: D) => void;
  sleep: (ms: number) => Promise<void>;
  attempts?: number;
};

export async function reconnectLoop<D>(d: ReconnectDeps<D>): Promise<'attached' | 'superseded' | 'gave-up'> {
  const n = d.attempts ?? 10;
  for (let i = 0; i < n; i++) {
    if (!d.isCurrent()) return 'superseded';
    try {
      const dev = await d.connect();
      if (!d.isCurrent()) {
        d.release(dev);
        return 'superseded';
      }
      d.attach(dev);
      return 'attached';
    } catch {
      await d.sleep(Math.min(1000 + i * 500, 4000));
    }
  }
  return d.isCurrent() ? 'gave-up' : 'superseded';
}
