// The gate's sounds (v3 boards, gate-g2-b8 on): a plain list of what beeps and when.
//
// Each row says what it sounds like and plays it. Tapping a row opens it in place: how many
// beeps, how long, how high, in words. The exact numbers are under "Fine tune".
// A change is saved on every connected gate at once. Play sends what is on screen, so it can
// be judged before the save has come back.

import { useEffect, useRef, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import {
  BEEP_EVENTS, BEEP_LIMITS, LENGTH_STEPS, PITCH_STEPS, describeSound, sameSound, stepOf, type BeepSound,
} from '../ble/beepSettings';
import { useV2 } from '../ble/V2Provider';
import { CAUTION, INK_BRIGHT, INTERACTIVE, INTERACTIVE_FILL, LINE, MUTED } from '../theme';
import { StepSlider } from './StepSlider';

type Status = { text: string; bad?: boolean } | null;

export function BeepSettings({ disabled }: { disabled: boolean }) {
  const v2 = useV2();
  const { requestBeepSounds, beepSounds, beepGateIds, connected } = v2;
  /** The row that is open, or null. */
  const [open, setOpen] = useState<number | null>(null);
  const [fine, setFine] = useState(false);
  /** What the coach has just chosen for the open row, until the gates report it. */
  const [draft, setDraft] = useState<BeepSound | null>(null);
  const [status, setStatus] = useState<Status>(null);
  const [allStatus, setAllStatus] = useState<Status>(null);
  const [resetting, setResetting] = useState(false);
  const saveSeq = useRef(0);

  // Ask until every gate has described every sound. A gate stays quiet while timing.
  const known = beepGateIds.every((id) => BEEP_EVENTS.every((_, e) => beepSounds[id]?.[e]));
  useEffect(() => {
    if (known || disabled || !connected) return undefined;
    requestBeepSounds();
    const t = setInterval(requestBeepSounds, 2000);
    return () => clearInterval(t);
  }, [known, disabled, connected, requestBeepSounds]);

  const reportedFor = (e: number) => beepGateIds.map((id) => beepSounds[id]?.[e]).filter((s): s is BeepSound => !!s);

  const toggle = (e: number) => {
    saveSeq.current += 1; // a save still coming back belongs to the row just left
    setOpen((cur) => (cur === e ? null : e));
    setFine(false);
    setDraft(null);
    setStatus(null);
  };
  const save = async (e: number, s: BeepSound) => {
    const seq = ++saveSeq.current;
    setDraft(s);
    setStatus({ text: 'Saving…' });
    const missed = await v2.setBeepSound(e, s);
    if (saveSeq.current !== seq) return; // changed again since
    setDraft(null);
    setStatus(missed.length ? { text: missedText(missed), bad: true } : { text: 'Saved on the gates' });
  };
  const resetAll = async () => {
    saveSeq.current += 1;
    setOpen(null);
    setDraft(null);
    setResetting(true);
    setAllStatus({ text: 'Resetting…' });
    const missed = new Set<number>();
    for (let e = 0; e < BEEP_EVENTS.length; e++) {
      for (const id of await v2.setBeepSound(e, BEEP_EVENTS[e].def)) missed.add(id);
    }
    setResetting(false);
    setAllStatus(missed.size ? { text: missedText([...missed]), bad: true } : { text: 'Every beep is back to its default' });
  };

  return (
    <View style={styles.wrap}>
      {BEEP_EVENTS.map((ev, e) => {
        const isOpen = open === e;
        const reported = reportedFor(e);
        const mine = isOpen ? draft : null;
        const shown = mine ?? reported[0] ?? ev.def;
        const ready = mine != null || reported.length > 0;
        const locked = disabled || resetting || !ready;
        const differ = !mine && reported.some((s) => !sameSound(s, reported[0]));
        const set = (change: Partial<BeepSound>) => void save(e, { ...shown, ...change });
        return (
          <View key={ev.label} style={styles.item}>
            <View style={styles.head}>
              <Pressable
                onPress={() => toggle(e)}
                disabled={resetting}
                accessibilityRole="button"
                accessibilityState={{ expanded: isOpen }}
                style={({ pressed }) => [styles.headText, pressed && styles.dim]}
              >
                <Text style={styles.name}>{ev.label}</Text>
                <Text style={styles.sub}>{ready ? describeSound(shown) : 'Reading from the gate…'}</Text>
              </Pressable>
              <Pressable
                onPress={() => v2.testBeep(e, shown)}
                disabled={locked}
                accessibilityRole="button"
                accessibilityLabel={`Play ${ev.label}`}
                style={({ pressed }) => [styles.play, (pressed || locked) && styles.dim]}
              >
                {/* U+FE0E: without it iOS draws this as an emoji. */}
                <Text style={styles.playText}>{'▶\uFE0E'}</Text>
              </Pressable>
            </View>

            {isOpen ? (
              <View style={styles.editor}>
                <Choices label="Beeps" disabled={locked} value={shown.count}
                  options={[1, 2, 3, 4, 5].map((n) => ({ label: String(n), value: n }))}
                  onPick={(count) => set({ count })} />
                <Choices label="Length" disabled={locked} value={stepOf(LENGTH_STEPS, shown.ms).value}
                  options={LENGTH_STEPS} onPick={(ms) => set({ ms })} />
                <Choices label="Pitch" disabled={locked} value={stepOf(PITCH_STEPS, shown.hz).value}
                  options={PITCH_STEPS} onPick={(hz) => set({ hz })} />
                <View style={styles.links}>
                  <Link label={fine ? 'Hide exact numbers' : 'Fine tune  ›'} disabled={false} onPress={() => setFine(!fine)} />
                  <Link label="Use default" disabled={locked || (!differ && sameSound(shown, ev.def))} onPress={() => void save(e, ev.def)} />
                </View>
                {fine ? (
                  <>
                    <StepSlider label="Exact length" unit=" ms" value={shown.ms} {...BEEP_LIMITS.ms} disabled={locked}
                      onCommit={(ms) => set({ ms })} />
                    <StepSlider label="Exact pitch" unit=" Hz" value={shown.hz} {...BEEP_LIMITS.hz} disabled={locked}
                      onCommit={(hz) => set({ hz })} />
                    <Text style={styles.sub}>Most buzzers are loudest near 2000 Hz.</Text>
                  </>
                ) : null}
                {differ ? (
                  <Text style={styles.bad}>The two gates have different sounds here. Pick one to match them.</Text>
                ) : null}
                {status ? <Text style={status.bad ? styles.bad : styles.sub}>{status.text}</Text> : null}
              </View>
            ) : null}
          </View>
        );
      })}
      <Link label="Reset all beeps" disabled={disabled || resetting} onPress={() => void resetAll()} />
      {allStatus ? <Text style={allStatus.bad ? styles.bad : styles.sub}>{allStatus.text}</Text> : null}
      <Text style={styles.sub}>
        {disabled ? 'Finish or cancel the current rep to change these.' : 'Tap a sound to change it. It is saved on the gates.'}
      </Text>
    </View>
  );
}

const missedText = (ids: number[]) =>
  ids.length > 1
    ? 'Neither gate confirmed the change. Try again.'
    : `The ${ids[0] === 1 ? 'start' : 'finish'} gate did not confirm the change. Check it is on and try again.`;

/** A row of choices. Tapping the one already chosen does nothing, so an exact value set
 *  under Fine tune is not rounded away by accident. */
function Choices({
  label, options, value, onPick, disabled,
}: {
  label: string;
  options: readonly { label: string; value: number }[];
  value: number;
  onPick: (v: number) => void;
  disabled: boolean;
}) {
  return (
    <View style={styles.choiceRow}>
      <Text style={styles.choiceLabel}>{label}</Text>
      <View style={styles.choices}>
        {options.map((o) => {
          const on = o.value === value;
          return (
            <Pressable
              key={o.label}
              onPress={() => (on ? undefined : onPick(o.value))}
              disabled={disabled}
              accessibilityRole="button"
              accessibilityLabel={`${label} ${o.label}`}
              accessibilityState={{ selected: on, disabled }}
              style={[styles.choice, on && styles.choiceOn, disabled && styles.dim]}
            >
              <Text style={[styles.choiceText, on && styles.choiceTextOn]}>{o.label}</Text>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

function Link({ label, onPress, disabled }: { label: string; onPress: () => void; disabled: boolean }) {
  return (
    <Pressable
      onPress={onPress}
      disabled={disabled}
      accessibilityRole="button"
      style={({ pressed }) => [styles.link, (pressed || disabled) && styles.dim]}
    >
      <Text style={styles.linkText}>{label}</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  wrap: { marginTop: 10 },
  item: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: LINE },
  head: { flexDirection: 'row', alignItems: 'center' },
  headText: { flex: 1, minHeight: 58, justifyContent: 'center' },
  name: { color: INK_BRIGHT, fontSize: 15, fontWeight: '600' },
  sub: { color: MUTED, fontSize: 13, lineHeight: 18 },
  play: { width: 52, minHeight: 52, alignItems: 'flex-end', justifyContent: 'center', paddingRight: 6 },
  playText: { color: INTERACTIVE, fontSize: 18 },
  editor: { gap: 10, paddingBottom: 14 },
  choiceRow: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  choiceLabel: { color: INK_BRIGHT, fontSize: 14, width: 54 },
  choices: { flex: 1, flexDirection: 'row', gap: 6 },
  choice: { flex: 1, minHeight: 46, borderRadius: 10, backgroundColor: LINE, alignItems: 'center', justifyContent: 'center' },
  choiceOn: { backgroundColor: INTERACTIVE_FILL },
  choiceText: { color: INTERACTIVE, fontSize: 14, fontWeight: '600' },
  choiceTextOn: { color: INK_BRIGHT, fontWeight: '700' },
  links: { flexDirection: 'row', justifyContent: 'space-between' },
  link: { minHeight: 46, justifyContent: 'center' },
  linkText: { color: INTERACTIVE, fontSize: 14, fontWeight: '700' },
  dim: { opacity: 0.5 },
  bad: { color: CAUTION, fontSize: 13, fontWeight: '600' },
});
