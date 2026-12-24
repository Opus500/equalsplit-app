// What to tell the coach when there is no gate and nothing is being tried. Connect used
// to go back to "Disconnected" in silence whatever the reason was.

/** Why the last attempt ended without a gate; null = no attempt, or it worked. */
export type ConnectFailure = 'none-found' | 'no-answer' | null;

/** `adapter` is the phone's Bluetooth state as the BLE library names it. */
export function connectionNote(status: string, adapter: string, failure: ConnectFailure): string | null {
  if (status !== 'idle') return null;
  if (adapter === 'PoweredOff') return 'Bluetooth is off. Turn it on to connect.';
  if (adapter === 'Unauthorized') return 'EqualSplit is not allowed to use Bluetooth. Allow it in your phone settings.';
  if (failure === 'none-found') return 'No gates found. Check they are on and nearby, then tap Connect.';
  if (failure === 'no-answer') return 'The gate did not answer. Check it is on and nearby, then tap Connect.';
  return null; // includes the moment at launch before the phone has said anything
}
