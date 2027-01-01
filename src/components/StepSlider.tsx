// A plain slider with − and ＋ for exact steps. DistanceSlider's mechanics (PanResponder, no
// native slider package) without its distance markings. Commits once, on release.

import { useMemo, useRef, useState } from 'react';
import { PanResponder, Pressable, StyleSheet, Text, View } from 'react-native';

import { INTERACTIVE, LINE, SURFACE_2 } from '../theme';

const THUMB = 28;

export function StepSlider({
  label, unit, value, min, max, step, disabled, onCommit,
}: {
  label: string;
  unit: string;
  value: number;
  min: number;
  max: number;
  step: number;
  disabled?: boolean;
  onCommit: (v: number) => void;
}) {
  const [trackW, setTrackW] = useState(0);
  const [drag, setDrag] = useState<number | null>(null);
  const shown = drag ?? value;
  const snap = (v: number) => Math.min(max, Math.max(min, min + Math.round((v - min) / step) * step));
  const at = (x: number) => snap(min + (x / Math.max(1, trackW - THUMB)) * (max - min));
  const x = ((shown - min) / (max - min)) * Math.max(0, trackW - THUMB);

  // PanResponder is built once; its handlers read the current props from here.
  const live = useRef({ at, disabled, onCommit, startX: 0 });
  Object.assign(live.current, { at, disabled, onCommit });
  const pan = useMemo(
    () =>
      PanResponder.create({
        onStartShouldSetPanResponder: () => !live.current.disabled,
        onMoveShouldSetPanResponder: () => !live.current.disabled,
        onPanResponderTerminationRequest: () => false, // the Settings scroll must not steal it
        onPanResponderGrant: (e) => {
          live.current.startX = e.nativeEvent.locationX - THUMB / 2;
          setDrag(live.current.at(live.current.startX));
        },
        onPanResponderMove: (_e, g) => setDrag(live.current.at(live.current.startX + g.dx)),
        onPanResponderRelease: (_e, g) => {
          setDrag(null);
          live.current.onCommit(live.current.at(live.current.startX + g.dx));
        },
        onPanResponderTerminate: () => setDrag(null),
      }),
    [],
  );
  const nudge = (d: number) => {
    const next = Math.min(max, Math.max(min, value + d));
    if (!disabled && next !== value) onCommit(next);
  };

  return (
    <View style={disabled && styles.dim}>
      <View style={styles.head}>
        <Text style={styles.label}>{label}</Text>
        <Text style={styles.value}>{shown}{unit}</Text>
      </View>
      <View style={styles.row}>
        <Pressable onPress={() => nudge(-step)} disabled={disabled} style={styles.btn} accessibilityLabel={`${label} down`}>
          <Text style={styles.btnText}>−</Text>
        </Pressable>
        <View
          style={styles.touch}
          onLayout={(e) => setTrackW(e.nativeEvent.layout.width)}
          {...pan.panHandlers}
          accessible
          accessibilityRole="adjustable"
          accessibilityLabel={label}
          accessibilityValue={{ text: `${shown}${unit}` }}
          accessibilityActions={[{ name: 'increment' }, { name: 'decrement' }]}
          onAccessibilityAction={(ev) => nudge(ev.nativeEvent.actionName === 'increment' ? step : -step)}
        >
          <View style={styles.track} pointerEvents="none">
            <View style={[styles.fill, { width: x + THUMB / 2 }]} />
          </View>
          {trackW > 0 ? <View pointerEvents="none" style={[styles.thumb, { left: x }]} /> : null}
        </View>
        <Pressable onPress={() => nudge(step)} disabled={disabled} style={styles.btn} accessibilityLabel={`${label} up`}>
          <Text style={styles.btnText}>＋</Text>
        </Pressable>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  dim: { opacity: 0.5 },
  head: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'baseline' },
  label: { color: '#ffffff', fontSize: 14 },
  value: { color: '#ffffff', fontSize: 16, fontWeight: '800', fontVariant: ['tabular-nums'] },
  row: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  btn: { width: 48, height: 48, borderRadius: 10, backgroundColor: '#243042', alignItems: 'center', justifyContent: 'center' },
  btnText: { color: '#e2e8f0', fontSize: 18, fontWeight: '800' },
  touch: { flex: 1, height: 48, justifyContent: 'center' },
  track: { height: 6, borderRadius: 3, backgroundColor: LINE, overflow: 'hidden' },
  fill: { position: 'absolute', left: 0, top: 0, bottom: 0, backgroundColor: INTERACTIVE },
  thumb: { position: 'absolute', width: THUMB, height: THUMB, borderRadius: THUMB / 2, backgroundColor: '#e2e8f0', borderWidth: 2, borderColor: SURFACE_2 },
});
