// "Mode 1 | Mode 2 | Quick start" on the Timer, and the settings of the last two.
//
// Mode 1: the clock starts at the first gate. Mode 2: the start gate beeps and the clock starts
// at GO. Quick start: GO is the only beep. The wait before the first beep is on the Timer,
// because it changes from run to run; the rest is in the sheet.
//
// Both need a buzzer on the START gate. Without one it stays visible but dimmed, with the
// reason, so a coach who has read about it can see why it is not there for this pair.

import { useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import {
  DEFAULT_DELAYS, WAIT_LIMITS, moveWait, seconds, setRandom, type GoStyle, type Wait, type WaitKey,
} from '../ble/startPlan';
import { SOUND_MS_PER_M } from '../ble/v2constants';
import { useSettings } from '../settings/SettingsProvider';
import { INK_BRIGHT, INTERACTIVE, INTERACTIVE_FILL, LINE, MUTED, SURFACE } from '../theme';
import { SheetHost } from './SheetHost';
import { WaitSlider } from './WaitSlider';

const WAITS: Record<GoStyle, readonly { key: WaitKey; label: string }[]> = {
  mode2: [
    { key: 'set', label: 'From “on your marks” to “set”' },
    { key: 'go', label: 'From “set” to GO' },
  ],
  quick: [{ key: 'quick', label: 'Wait before GO' }],
};

export function StartChoice({
  reason,
  quickReason,
  olderGate,
  locked,
  hideWaits = false,
}: {
  /** Why the start gate cannot play Mode 2, once that is known; null before any gate has answered. */
  reason: string | null;
  /** The same for Quick start. */
  quickReason: string | null;
  /** The start gate plays "set" and GO only. */
  olderGate: boolean;
  /** A run is armed or going. */
  locked: boolean;
  /** A small phone needs the line for the time. */
  hideWaits?: boolean;
}) {
  const { startMode, setStartMode, startDelays, setStartDelays } = useSettings();
  const [open, setOpen] = useState(false);
  const [dragMs, setDragMs] = useState<number | null>(null);
  const style: GoStyle | null =
    startMode === 'mode2' && !reason ? 'mode2' : startMode === 'quick' && !quickReason ? 'quick' : null;
  const first: WaitKey = style === 'quick' ? 'quick' : 'marks';
  const wait = startDelays[first];
  const fixed = wait.min === wait.max;
  const waitLabel = style === 'quick' ? 'Wait before GO' : 'Wait before “on your marks”';
  const why = reason ?? quickReason;
  const settings = (
    <Pressable
      onPress={() => setOpen(true)}
      disabled={locked}
      accessibilityRole="button"
      accessibilityLabel={style === 'quick' ? 'Quick start settings' : 'Mode 2 settings'}
      style={({ pressed }) => [styles.seg, pressed && styles.dim]}
    >
      <Text style={styles.segText}>Settings</Text>
    </Pressable>
  );
  return (
    <View style={styles.wrap}>
      <View style={styles.row}>
        <Seg wide label="Mode 1" on={!style} disabled={locked} onPress={() => setStartMode('mode1')} />
        <Seg wide label="Mode 2" on={style === 'mode2'} disabled={locked || !!reason} onPress={() => setStartMode('mode2')} />
        <Seg wide label="Quick start" on={style === 'quick'} disabled={locked || !!quickReason} onPress={() => setStartMode('quick')} />
      </View>
      {hideWaits ? null : (
        <Text style={[styles.sub, styles.says]}>
          {!style
            ? 'The clock starts as the athlete passes gate 1.'
            : style === 'quick'
              ? 'One beep: GO. The clock starts at GO.'
              : olderGate
                ? 'Two beeps: set, GO. The clock starts at GO.'
                : 'Three beeps: marks, set, GO. The clock starts at GO.'}
        </Text>
      )}
      {why ? <Text style={[styles.sub, styles.says]}>{why}</Text> : null}
      {style && !hideWaits ? (
        <View style={[styles.wait, locked && styles.dim]}>
          <View style={[styles.waitHead, !fixed && styles.waitAlone]}>
            <Text style={styles.waitLabel}>{waitLabel}</Text>
            <Text style={[styles.waitValue, styles.grow]}>
              {fixed ? seconds(dragMs ?? wait.min) : `${wait.min / 1000} to ${seconds(wait.max)}`}
            </Text>
            {fixed ? null : settings}
          </View>
          {/* A random wait has two ends, and they are set in the sheet. */}
          {fixed ? (
            <View style={styles.waitRow}>
              <WaitSlider
                key={first}
                ms={wait.min}
                {...WAIT_LIMITS[first]}
                label={waitLabel}
                disabled={locked}
                onDrag={setDragMs}
                onCommit={(ms) => setStartDelays({ ...startDelays, [first]: { min: ms, max: ms } })}
              />
              {settings}
            </View>
          ) : null}
        </View>
      ) : null}
      <SheetHost visible={open} animationType="slide" onRequestClose={() => setOpen(false)}>
        <WaitSheet style={style ?? 'mode2'} olderGate={olderGate} onClose={() => setOpen(false)} />
      </SheetHost>
    </View>
  );
}

function WaitSheet({ style, olderGate, onClose }: { style: GoStyle; olderGate: boolean; onClose: () => void }) {
  const { startDelays, setStartDelays, soundDistanceM, setSoundDistanceM } = useSettings();
  const [advanced, setAdvanced] = useState(false);
  const [resets, setResets] = useState(0); // a reset row starts over, with its Fixed | Random
  return (
    <View style={styles.sheet}>
      <Pressable style={styles.backdrop} onPress={onClose} accessibilityLabel="Close" />
      <View style={styles.card}>
        <View style={styles.head}>
          <Text style={styles.title}>{style === 'quick' ? 'Quick start settings' : 'Mode 2 settings'}</Text>
          <Pressable onPress={onClose} accessibilityRole="button" style={styles.done}>
            <Text style={styles.link}>Done</Text>
          </Pressable>
        </View>
        <ScrollView>
          <Text style={styles.sub}>
            {style === 'quick'
              ? 'The start gate beeps once, a long beep for GO. Choose how long it waits after you press Start.'
              : olderGate
              ? 'Your start gate has older software. It beeps for “set” and GO, but not for “on your marks”. Before “set” it waits for the time on the Timer plus the first time below.'
              : 'The start gate beeps three times: “on your marks”, “set”, then a long beep for GO. Choose how much time there is between them.'}
          </Text>
          {WAITS[style].map(({ key, label }) => (
            <WaitRow
              key={`${key}${resets}`}
              waitKey={key}
              label={label}
              wait={startDelays[key]}
              onChange={(w) => setStartDelays({ ...startDelays, [key]: w })}
            />
          ))}
          <Pressable
            onPress={() => {
              const back = WAITS[style].map(({ key }) => [key, DEFAULT_DELAYS[key]]);
              setStartDelays({ ...startDelays, ...Object.fromEntries(back) });
              setResets((n) => n + 1);
            }}
            accessibilityRole="button"
            style={({ pressed }) => [styles.reset, pressed && styles.dim]}
          >
            <Text style={styles.link}>{style === 'quick' ? 'Reset this time' : 'Reset both times'}</Text>
          </Pressable>
          <Pressable
            onPress={() => setAdvanced((a) => !a)}
            accessibilityRole="button"
            accessibilityState={{ expanded: advanced }}
            style={({ pressed }) => [styles.advanced, pressed && styles.dim]}
          >
            <Text style={[styles.name, styles.grow]}>Advanced</Text>
            <Text style={styles.link}>{advanced ? 'Hide' : 'Show'}</Text>
          </Pressable>
          {advanced ? (
            <View style={styles.distance}>
              <Text style={styles.name}>How far the athlete stands from the start gate</Text>
              <Stepper
                value={`${soundDistanceM.toFixed(1)} m`}
                label="How far the athlete stands from the start gate"
                onLess={() => setSoundDistanceM(soundDistanceM - 0.5)}
                onMore={() => setSoundDistanceM(soundDistanceM + 0.5)}
              />
              <Text style={styles.sub}>
                Sound takes a moment to travel, so the athlete hears GO slightly after the gate beeps. At this
                distance that is {(soundDistanceM * SOUND_MS_PER_M / 1000).toFixed(3)} seconds, and the app takes it
                off the time.
              </Text>
            </View>
          ) : null}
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
            value={seconds(wait.min)}
            label={`${label}, shortest`}
            onLess={() => onChange(moveWait(wait, 'min', wait.min - step, waitKey))}
            onMore={() => onChange(moveWait(wait, 'min', wait.min + step, waitKey))}
          />
          <Text style={styles.sub}>to</Text>
          <Stepper
            value={seconds(wait.max)}
            label={`${label}, longest`}
            onLess={() => onChange(moveWait(wait, 'max', wait.max - step, waitKey))}
            onMore={() => onChange(moveWait(wait, 'max', wait.max + step, waitKey))}
          />
        </View>
      ) : (
        <Stepper
          value={seconds(wait.min)}
          label={label}
          onLess={() => onChange(moveWait(wait, 'both', wait.min - step, waitKey))}
          onMore={() => onChange(moveWait(wait, 'both', wait.min + step, waitKey))}
        />
      )}
      <Text style={styles.sub}>
        {isRandom
          ? 'A different time each run, between these two, so nobody can guess it.'
          : 'The same time every run.'}
      </Text>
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

function Seg({
  label, on, wide, disabled, onPress,
}: {
  label: string;
  on: boolean;
  /** Takes its share of the row. */
  wide?: boolean;
  disabled?: boolean;
  onPress: () => void;
}) {
  return (
    <Pressable
      onPress={onPress}
      disabled={disabled}
      accessibilityRole="button"
      accessibilityState={{ selected: on, disabled }}
      style={[styles.seg, wide && styles.grow, on && styles.segOn, disabled && styles.dim]}
    >
      <Text style={[styles.segText, on && styles.segTextOn]}>{label}</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  wrap: { marginTop: 6 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  grow: { flex: 1 },
  // 48pt: changed between reps, standing up.
  seg: { minHeight: 48, paddingHorizontal: 12, borderRadius: 10, backgroundColor: LINE, alignItems: 'center', justifyContent: 'center' },
  segOn: { backgroundColor: INTERACTIVE_FILL },
  segText: { color: INTERACTIVE, fontSize: 14, fontWeight: '600' },
  segTextOn: { color: INK_BRIGHT, fontWeight: '700' },
  wait: { paddingHorizontal: 12, paddingTop: 2 },
  waitHead: { flexDirection: 'row', alignItems: 'baseline', gap: 10 },
  waitAlone: { alignItems: 'center' },
  waitLabel: { color: INK_BRIGHT, fontSize: 14 },
  waitValue: { color: INK_BRIGHT, fontSize: 16, fontWeight: '800', fontVariant: ['tabular-nums'] },
  waitRow: { flexDirection: 'row', alignItems: 'center', gap: 14 },
  sub: { color: MUTED, fontSize: 13, lineHeight: 18 },
  says: { paddingHorizontal: 12, paddingVertical: 6 },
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
  advanced: {
    minHeight: 48,
    flexDirection: 'row',
    alignItems: 'center',
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: LINE,
  },
  distance: { gap: 8, paddingBottom: 12 },
});
