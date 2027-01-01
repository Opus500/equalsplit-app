// "Starts on: First gate | GO beep", on the Timer, and the sheet with the waits.
//
// GO beep needs a buzzer on the START gate. Without one it stays visible but dimmed, with the
// reason, so a coach who has read about it can see why it is not there for this pair.

import { useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import {
  DEFAULT_DELAYS, WAIT_LIMITS, describeWait, moveWait, setRandom, type StartDelays, type Wait, type WaitKey,
} from '../ble/startPlan';
import { SOUND_MS_PER_M } from '../ble/v2constants';
import { useSettings } from '../settings/SettingsProvider';
import { INK_BRIGHT, INTERACTIVE, INTERACTIVE_FILL, LINE, MUTED, SURFACE } from '../theme';
import { SheetHost } from './SheetHost';

const WAITS: readonly { key: WaitKey; label: string }[] = [
  { key: 'marks', label: 'Start to “on your marks”' },
  { key: 'set', label: '“On your marks” to “set”' },
  { key: 'go', label: '“Set” to GO' },
];

export function StartChoice({
  available,
  reason,
  olderGate,
  locked,
  hideWaits = false,
}: {
  /** The start gate can play it. */
  available: boolean;
  /** Why not, once that is known; null before any gate has answered. */
  reason: string | null;
  /** The start gate plays "set" and GO only. */
  olderGate: boolean;
  /** A run is armed or going. */
  locked: boolean;
  /** A small phone needs the line for the time. */
  hideWaits?: boolean;
}) {
  const { goStart, setGoStart, startDelays } = useSettings();
  const [open, setOpen] = useState(false);
  const on = goStart && (available || !reason);
  return (
    <View style={styles.wrap}>
      <View style={styles.row}>
        <Text style={styles.label}>Starts on</Text>
        <Seg label="First gate" on={!on} disabled={locked} onPress={() => setGoStart(false)} />
        <Seg label="GO beep" on={on} disabled={locked || !!reason} onPress={() => setGoStart(true)} />
      </View>
      {reason ? <Text style={[styles.sub, styles.reason]}>{reason}</Text> : null}
      {on && !hideWaits ? (
        <Pressable
          onPress={() => setOpen(true)}
          disabled={locked}
          accessibilityRole="button"
          accessibilityLabel="Change the waits before each beep"
          style={({ pressed }) => [styles.waits, (pressed || locked) && styles.dim]}
        >
          <Text style={styles.waitsText} numberOfLines={1}>
            {`Waits: ${WAITS.map((w) => describeWait(startDelays[w.key])).join(', ')}`}
          </Text>
          <Text style={styles.link}>Change</Text>
        </Pressable>
      ) : null}
      <SheetHost visible={open} animationType="slide" onRequestClose={() => setOpen(false)}>
        <WaitSheet olderGate={olderGate} onClose={() => setOpen(false)} />
      </SheetHost>
    </View>
  );
}

function WaitSheet({ olderGate, onClose }: { olderGate: boolean; onClose: () => void }) {
  const { startDelays, setStartDelays, soundDistanceM, setSoundDistanceM } = useSettings();
  const change = (key: WaitKey, w: Wait) => setStartDelays({ ...startDelays, [key]: w } as StartDelays);
  return (
    <View style={styles.sheet}>
      <Pressable style={styles.backdrop} onPress={onClose} accessibilityLabel="Close" />
      <View style={styles.card}>
        <View style={styles.head}>
          <Text style={styles.title}>GO beep start</Text>
          <Pressable onPress={onClose} accessibilityRole="button" style={styles.done}>
            <Text style={styles.link}>Done</Text>
          </Pressable>
        </View>
        <ScrollView>
          <Text style={styles.sub}>
            {olderGate
              ? 'This gate has older software: it beeps for “set” and GO only, after the first two waits together. Timing starts at GO.'
              : 'The start gate beeps three times. Timing starts at GO, the long one.'}
          </Text>
          {WAITS.map(({ key, label }) => (
            <WaitRow key={key} waitKey={key} label={label} wait={startDelays[key]} onChange={(w) => change(key, w)} />
          ))}
          <View style={styles.item}>
            <Text style={styles.name}>Athlete to start gate</Text>
            <Stepper
              value={`${soundDistanceM.toFixed(1)} m`}
              label="Athlete to start gate"
              onLess={() => setSoundDistanceM(soundDistanceM - 0.5)}
              onMore={() => setSoundDistanceM(soundDistanceM + 0.5)}
            />
            <Text style={styles.sub}>
              The beep takes {(soundDistanceM * SOUND_MS_PER_M).toFixed(1)} ms to reach the athlete. That is taken
              off the time.
            </Text>
          </View>
          <Pressable
            onPress={() => setStartDelays(DEFAULT_DELAYS)}
            accessibilityRole="button"
            style={({ pressed }) => [styles.reset, pressed && styles.dim]}
          >
            <Text style={styles.link}>Use the default waits</Text>
          </Pressable>
        </ScrollView>
      </View>
    </View>
  );
}

function WaitRow({
  waitKey, label, wait, onChange,
}: {
  waitKey: WaitKey;
  label: string;
  wait: Wait;
  onChange: (w: Wait) => void;
}) {
  // Held here, not worked out from the numbers, so a range squeezed to one value stays a range.
  const [random, setRandomMode] = useState(wait.min < wait.max);
  const isRandom = random || wait.min < wait.max;
  const step = WAIT_LIMITS[waitKey].step;
  const show = (ms: number) => `${Number((ms / 1000).toFixed(1))} s`;
  const pick = (r: boolean) => {
    setRandomMode(r);
    onChange(setRandom(wait, r, waitKey));
  };
  return (
    <View style={styles.item}>
      <View style={styles.row}>
        <Text style={[styles.name, styles.grow]}>{label}</Text>
        <Seg label="Fixed" on={!isRandom} onPress={() => pick(false)} />
        <Seg label="Random" on={isRandom} onPress={() => pick(true)} />
      </View>
      {isRandom ? (
        <View style={styles.range}>
          <Stepper
            value={show(wait.min)}
            label={`${label}, shortest`}
            onLess={() => onChange(moveWait(wait, 'min', wait.min - step, waitKey))}
            onMore={() => onChange(moveWait(wait, 'min', wait.min + step, waitKey))}
          />
          <Text style={styles.sub}>to</Text>
          <Stepper
            value={show(wait.max)}
            label={`${label}, longest`}
            onLess={() => onChange(moveWait(wait, 'max', wait.max - step, waitKey))}
            onMore={() => onChange(moveWait(wait, 'max', wait.max + step, waitKey))}
          />
        </View>
      ) : (
        <Stepper
          value={show(wait.min)}
          label={label}
          onLess={() => onChange(moveWait(wait, 'both', wait.min - step, waitKey))}
          onMore={() => onChange(moveWait(wait, 'both', wait.min + step, waitKey))}
        />
      )}
    </View>
  );
}

function Stepper({
  value, label, onLess, onMore,
}: {
  value: string;
  label: string;
  onLess: () => void;
  onMore: () => void;
}) {
  return (
    <View style={styles.stepper}>
      <Pressable
        onPress={onLess}
        accessibilityRole="button"
        accessibilityLabel={`${label}: less`}
        style={({ pressed }) => [styles.step, pressed && styles.dim]}
      >
        <Text style={styles.stepText}>−</Text>
      </Pressable>
      <Text style={styles.value}>{value}</Text>
      <Pressable
        onPress={onMore}
        accessibilityRole="button"
        accessibilityLabel={`${label}: more`}
        style={({ pressed }) => [styles.step, pressed && styles.dim]}
      >
        <Text style={styles.stepText}>＋</Text>
      </Pressable>
    </View>
  );
}

function Seg({ label, on, disabled, onPress }: { label: string; on: boolean; disabled?: boolean; onPress: () => void }) {
  return (
    <Pressable
      onPress={onPress}
      disabled={disabled}
      accessibilityRole="button"
      accessibilityState={{ selected: on, disabled }}
      style={[styles.seg, on && styles.segOn, disabled && styles.dim]}
    >
      <Text style={[styles.segText, on && styles.segTextOn]}>{label}</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  wrap: { marginTop: 6 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  grow: { flex: 1 },
  label: { color: INK_BRIGHT, fontSize: 14, fontWeight: '600', flex: 1, paddingLeft: 12 },
  // 48pt: changed between reps, standing up.
  seg: { minHeight: 48, paddingHorizontal: 14, borderRadius: 10, backgroundColor: LINE, alignItems: 'center', justifyContent: 'center' },
  segOn: { backgroundColor: INTERACTIVE_FILL },
  segText: { color: INTERACTIVE, fontSize: 14, fontWeight: '600' },
  segTextOn: { color: INK_BRIGHT, fontWeight: '700' },
  waits: { minHeight: 48, flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 12 },
  waitsText: { color: MUTED, fontSize: 14, flex: 1 },
  sub: { color: MUTED, fontSize: 13, lineHeight: 18 },
  reason: { paddingHorizontal: 12, paddingVertical: 6 },
  link: { color: INTERACTIVE, fontSize: 15, fontWeight: '700' },
  dim: { opacity: 0.5 },
  sheet: { flex: 1, justifyContent: 'flex-end', alignItems: 'center' },
  backdrop: { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, backgroundColor: 'rgba(0,0,0,0.6)' },
  card: {
    width: '100%',
    maxWidth: 680,
    maxHeight: '85%',
    backgroundColor: SURFACE,
    borderTopLeftRadius: 16,
    borderTopRightRadius: 16,
    paddingHorizontal: 18,
    paddingTop: 8,
    paddingBottom: 30,
  },
  head: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  title: { color: INK_BRIGHT, fontSize: 18, fontWeight: '800' },
  done: { minHeight: 48, minWidth: 48, alignItems: 'flex-end', justifyContent: 'center' },
  item: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: LINE, paddingVertical: 12, marginTop: 12, gap: 8 },
  name: { color: INK_BRIGHT, fontSize: 15, fontWeight: '600' },
  range: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
  stepper: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  step: { minWidth: 48, minHeight: 48, borderRadius: 10, backgroundColor: LINE, alignItems: 'center', justifyContent: 'center' },
  stepText: { color: INTERACTIVE, fontSize: 18, fontWeight: '800' },
  value: { color: INK_BRIGHT, fontSize: 15, fontWeight: '700', minWidth: 48, textAlign: 'center', fontVariant: ['tabular-nums'] },
  reset: { minHeight: 48, justifyContent: 'center' },
});
