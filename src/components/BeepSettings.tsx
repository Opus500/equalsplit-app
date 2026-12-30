// Pitch, length and number of beeps for each of the gate's sounds (v3 boards, gate-g2-b8).
//
// ONE SOUND AT A TIME: eight sounds with three controls each would be a page of sliders.
// A change is saved on every connected gate when the finger lifts. "Test beep" plays what
// is on screen, so it can be judged before the save has come back.

import { useEffect, useRef, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { BEEP_EVENTS, BEEP_LIMITS, sameSound, type BeepSound } from '../ble/beepSettings';
import { useV2 } from '../ble/V2Provider';
import { FAINT, INK, INTERACTIVE } from '../theme';
import { StepSlider } from './StepSlider';

type Status = { text: string; tone: 'ok' | 'busy' | 'bad' } | null;

export function BeepSettings({ disabled }: { disabled: boolean }) {
  const v2 = useV2();
  const { requestBeepSounds, beepSounds, beepGateIds, connected } = v2;
  const [event, setEvent] = useState(1);
  /** What the coach has just chosen, until the gates report it. */
  const [draft, setDraft] = useState<BeepSound | null>(null);
  const [status, setStatus] = useState<Status>(null);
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

  const reported = beepGateIds.map((id) => beepSounds[id]?.[event]).filter((s): s is BeepSound => !!s);
  const def = BEEP_EVENTS[event].def;
  const shown = draft ?? reported[0] ?? def;
  const differ = !draft && reported.some((s) => !sameSound(s, reported[0]));
  const locked = disabled || resetting || (!draft && !reported.length);

  const pick = (e: number) => {
    saveSeq.current += 1; // a save still coming back belongs to the sound just left
    setEvent(e);
    setDraft(null);
    setStatus(null);
  };
  const save = async (s: BeepSound) => {
    const seq = ++saveSeq.current;
    setDraft(s);
    setStatus({ text: 'Saving…', tone: 'busy' });
    const missed = await v2.setBeepSound(event, s);
    if (saveSeq.current !== seq) return; // changed again since
    setDraft(null);
    setStatus(missed.length ? { text: missedText(missed), tone: 'bad' } : { text: 'Saved on the gates', tone: 'ok' });
  };
  const resetAll = async () => {
    const seq = ++saveSeq.current;
    setDraft(null);
    setResetting(true);
    setStatus({ text: 'Resetting…', tone: 'busy' });
    const missed = new Set<number>();
    for (let e = 0; e < BEEP_EVENTS.length; e++) {
      for (const id of await v2.setBeepSound(e, BEEP_EVENTS[e].def)) missed.add(id);
    }
    setResetting(false);
    if (saveSeq.current !== seq) return;
    setStatus(missed.size ? { text: missedText([...missed]), tone: 'bad' } : { text: 'Every beep is back to its default', tone: 'ok' });
  };

  return (
    <View style={styles.wrap}>
      <Text style={styles.label}>Beep sounds</Text>
      <View style={styles.chips}>
        {BEEP_EVENTS.map((ev, e) => (
          <Pressable
            key={ev.label}
            onPress={() => pick(e)}
            disabled={resetting}
            accessibilityRole="button"
            accessibilityState={{ selected: e === event }}
            style={[styles.chip, e === event && styles.chipOn]}
          >
            <Text style={[styles.chipText, e === event && styles.chipTextOn]}>{ev.label}</Text>
          </Pressable>
        ))}
      </View>
      <StepSlider label="Pitch" unit=" Hz" value={shown.hz} {...BEEP_LIMITS.hz} disabled={locked}
        onCommit={(hz) => void save({ ...shown, hz })} />
      <StepSlider label="Length" unit=" ms" value={shown.ms} {...BEEP_LIMITS.ms} disabled={locked}
        onCommit={(ms) => void save({ ...shown, ms })} />
      <StepSlider label="Number of beeps" unit="" value={shown.count} {...BEEP_LIMITS.count} disabled={locked}
        onCommit={(count) => void save({ ...shown, count })} />
      <View style={styles.row}>
        <Btn label="Test beep" disabled={locked} onPress={() => v2.testBeep(event, shown)} />
        <Btn label="Reset to default" disabled={locked || (!differ && sameSound(shown, def))} onPress={() => void save(def)} />
      </View>
      <Btn label="Reset all beeps" disabled={disabled || resetting} onPress={() => void resetAll()} />
      {differ ? (
        <Text style={styles.bad}>The gates have different settings for this sound. Change or reset it to match them.</Text>
      ) : null}
      {status ? (
        <Text style={[styles.status, status.tone === 'ok' && styles.ok, status.tone === 'bad' && styles.bad]}>{status.text}</Text>
      ) : null}
      <Text style={styles.note}>
        {disabled
          ? 'Finish or cancel the current rep to change these.'
          : 'Saved on every connected gate, and used for runs started with its buttons too. Most buzzers are loudest near 2000 Hz.'}
      </Text>
    </View>
  );
}

const missedText = (ids: number[]) =>
  ids.length > 1
    ? 'Neither gate confirmed the change. Try again.'
    : `The ${ids[0] === 1 ? 'start' : 'finish'} gate did not confirm the change. Check it is on and try again.`;

function Btn({ label, onPress, disabled }: { label: string; onPress: () => void; disabled: boolean }) {
  return (
    <Pressable
      onPress={onPress}
      disabled={disabled}
      accessibilityRole="button"
      style={({ pressed }) => [styles.btn, (pressed || disabled) && styles.dim]}
    >
      <Text style={styles.btnText}>{label}</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  wrap: { marginTop: 18, gap: 12 },
  label: { color: INK, fontSize: 14, fontWeight: '700' },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  chip: { minHeight: 44, paddingHorizontal: 12, borderRadius: 10, backgroundColor: '#243042', justifyContent: 'center' },
  chipOn: { backgroundColor: '#1d4ed8' },
  chipText: { color: '#cbd5e1', fontSize: 13, fontWeight: '600' },
  chipTextOn: { color: '#fff' },
  row: { flexDirection: 'row', gap: 10 },
  btn: { flexGrow: 1, minHeight: 48, borderRadius: 10, backgroundColor: '#243042', alignItems: 'center', justifyContent: 'center', paddingHorizontal: 12 },
  btnText: { color: INTERACTIVE, fontSize: 14, fontWeight: '700' },
  dim: { opacity: 0.5 },
  note: { color: '#64748b', fontSize: 11, lineHeight: 16 },
  status: { color: FAINT, fontSize: 12 },
  ok: { color: '#86efac' },
  bad: { color: '#fca5a5', fontSize: 12, fontWeight: '600' },
});
