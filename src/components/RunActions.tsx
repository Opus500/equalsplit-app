// Share and Discard, side by side under the time they act on. Shared by the three
// timing screens.
//
// DISCARD BELONGS TO THE TIME ABOVE IT. The discard window is app-wide and moves to the
// newest run, so a bare "Discard" could point at a run from another screen. The screen
// passes the id of the run whose time it is showing, and the button appears only while
// the window is open on exactly that run. Screen readers still hear which run it is.
//
// There is no "Keep": keeping is the default. The window closes on its own when the next
// rep is armed, and every close path except this button keeps the run.

import { Pressable, StyleSheet, Text, View } from 'react-native';

import { usePendingRun } from '../runs/PendingRunProvider';
import { describe } from '../runs/pending';
import { shareText } from '../share';
import { DESTRUCTIVE, DESTRUCTIVE_EDGE, DESTRUCTIVE_FILL, MUTED } from '../theme';

export function RunActions({
  runId,
  share,
  discarded,
  onDiscard,
}: {
  /** The saved run whose time is on screen; null before it is saved. */
  runId: string | null;
  /** What Share sends; null when no time is on screen. */
  share: string | null;
  /** The run that was on screen has been discarded. */
  discarded: boolean;
  /** The screen clears the time, so a deleted run does not stay up looking saved. */
  onDiscard: () => void;
}) {
  const { state, discard } = usePendingRun();
  if (discarded) {
    return state.lastReason === 'discarded' ? <Text style={styles.done}>Run discarded</Text> : null;
  }
  const mine = runId != null && state.pending?.runId === runId ? state.pending : null;
  if (!share && !mine) return null;
  return (
    <View style={styles.row}>
      {share ? (
        <Pressable
          onPress={() => void shareText(share)}
          accessibilityRole="button"
          style={({ pressed }) => [styles.btn, pressed && styles.dim]}
        >
          <Text style={styles.shareText}>Share</Text>
        </Pressable>
      ) : null}
      {mine ? (
        <Pressable
          onPress={() => {
            void discard();
            onDiscard();
          }}
          accessibilityRole="button"
          accessibilityLabel={`Discard ${describe(mine)}`}
          style={({ pressed }) => [styles.btn, styles.btnDiscard, pressed && styles.dim]}
        >
          <Text style={styles.discardText}>Discard</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', justifyContent: 'center', gap: 12, marginTop: 18 },
  // 48pt: a mid-rep control, pressed one-handed outdoors and sometimes gloved.
  btn: {
    minHeight: 48,
    minWidth: 116,
    paddingHorizontal: 20,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: '#374151',
    backgroundColor: '#1f2937',
    alignItems: 'center',
    justifyContent: 'center',
  },
  btnDiscard: { borderColor: DESTRUCTIVE_EDGE, backgroundColor: DESTRUCTIVE_FILL },
  shareText: { color: '#e2e8f0', fontSize: 15, fontWeight: '700' },
  discardText: { color: DESTRUCTIVE, fontSize: 15, fontWeight: '700' },
  done: { color: MUTED, fontSize: 15, fontWeight: '700', marginTop: 18, textAlign: 'center' },
  dim: { opacity: 0.6 },
});
