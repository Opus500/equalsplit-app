// What the one-line gate bar says about the pair. Pure, so scripts can run it.
//
// SILENCE MEANS READY. The bar used to say it three ways ("Connected", "Both gates ready",
// two green dots). Now a green dot is the whole of it, and words appear only when something
// is wrong or still starting. So every state short of two synced gates MUST return text:
// a missing sentence here would read as "ready".

export type GateTone = 'ready' | 'busy' | 'off';
export type GateStatus = { tone: GateTone; text: string | null; retry: boolean };

export function gateStatus({
  link,
  phase,
  gates,
}: {
  /** GateProvider's connection status. */
  link: string;
  /** V2Provider's session phase. */
  phase: string;
  gates: readonly { role: string | null; timeSynced: boolean; lost?: boolean }[];
}): GateStatus {
  const busy = (text: string, retry = false): GateStatus => ({ tone: 'busy', text, retry });
  if (link === 'scanning') return busy('Looking for gates…');
  if (link === 'connecting') return busy('Connecting…');
  if (link === 'reconnecting') return busy('Reconnecting…');
  if (link !== 'connected') return { tone: 'off', text: 'Not connected', retry: false };

  if (phase === 'ready') {
    // COUNT THE GATES BEFORE SAYING READY: a one-gate session once claimed two.
    if (gates.length < 2) return busy('Only one gate', true);
    if (gates.some((g) => !g.timeSynced)) return busy('Syncing the gates…');
    return { tone: 'ready', text: null, retry: false };
  }
  if (phase === 'partial') {
    const lost = gates.find((g) => g.lost)?.role;
    return busy(lost ? `${lost === 'start' ? 'Start' : 'Finish'} gate not answering` : 'Only one gate', true);
  }
  if (phase === 'error') return busy('Gate setup did not finish', true);
  // discovering / assigning / syncing: nothing a coach does differently for each.
  return busy('Setting up gates…', true);
}

/** What to do about it, for the line under the time. null when the gates are ready. */
export function gateHelp(input: Parameters<typeof gateStatus>[0]): string | null {
  const { link, phase, gates } = input;
  if (gateStatus(input).tone === 'ready') return null;
  if (link === 'idle') return 'Choose a set to connect.';
  if (link !== 'connected') return 'Waiting for the gate…';
  const lost = gates.find((g) => g.lost)?.role;
  if (phase === 'partial' && lost) return `Check that the ${lost} gate is on and close enough.`;
  if (phase === 'partial' || (phase === 'ready' && gates.length < 2)) return 'Turn the other gate on. It joins by itself.';
  if (phase === 'error') return 'Tap Retry above.';
  if (phase === 'ready') return 'The gates are still syncing. A run now may not be saved.';
  return 'Setting up gates…';
}

/** A run is being timed and the gate it finishes at has gone quiet. It may still come back,
 *  so the run is not ended. */
export function lostFinishNote(
  gates: readonly { id: number | null; role: string | null; lost?: boolean }[],
  finishGateId: number,
): string | null {
  const g = gates.find((x) => x.id === finishGateId && x.lost);
  return g ? `Connection to the ${g.role === 'start' ? 'start' : 'finish'} gate lost. This run may not be timed.` : null;
}
