// A wait in seconds, as a slider. Plain JS on PanResponder, like DistanceSlider: a slider
// package would be a native module. No label of its own, so it can share a row.

import { useMemo, useRef, useState } from 'react';
import { PanResponder, StyleSheet, View, type LayoutChangeEvent } from 'react-native';

import { INTERACTIVE, LINE, SURFACE_2 } from '../theme';

const THUMB = 28;

export function WaitSlider({
  ms,
  min,
  max,
  step,
  label,
  disabled = false,
  onDrag,
  onCommit,
}: {
  ms: number;
  min: number;
  max: number;
  step: number;
  /** For VoiceOver. */
  label: string;
  disabled?: boolean;
  /** The value under the finger; null when the drag is over. */
  onDrag: (ms: number | null) => void;
  /** Once, on release. */
  onCommit: (ms: number) => void;
}) {
  const [trackW, setTrackW] = useState(0);
  const [drag, setDrag] = useState<number | null>(null);
  const shown = drag ?? ms;

  const fit = (v: number) => Math.min(max, Math.max(min, Math.round(v / step) * step));
  const room = Math.max(1, trackW - THUMB);
  const x = ((Math.min(max, Math.max(min, shown)) - min) / (max - min)) * room;

  // PanResponder is built once, so its handlers read everything through this.
  const live = useRef({ startX: 0, disabled, at: (_x: number): number => 0, move: (_v: number | null) => {}, onCommit });
  live.current.disabled = disabled;
  live.current.at = (px) => fit(min + (px / room) * (max - min));
  live.current.move = (v) => {
    setDrag(v);
    onDrag(v);
  };
  live.current.onCommit = onCommit;

  const pan = useMemo(
    () =>
      PanResponder.create({
        onStartShouldSetPanResponder: () => !live.current.disabled,
        onMoveShouldSetPanResponder: () => !live.current.disabled,
        onPanResponderTerminationRequest: () => false,
        onPanResponderGrant: (e) => {
          live.current.startX = e.nativeEvent.locationX - THUMB / 2;
          live.current.move(live.current.at(live.current.startX));
        },
        onPanResponderMove: (_e, g) => live.current.move(live.current.at(live.current.startX + g.dx)),
        onPanResponderRelease: (_e, g) => {
          const v = live.current.at(live.current.startX + g.dx);
          live.current.move(null);
          live.current.onCommit(v);
        },
        onPanResponderTerminate: () => live.current.move(null),
      }),
    [],
  );

  return (
    <View
      style={styles.touch}
      onLayout={(e: LayoutChangeEvent) => setTrackW(e.nativeEvent.layout.width)}
      {...pan.panHandlers}
      accessible
      accessibilityRole="adjustable"
      accessibilityLabel={label}
      accessibilityValue={{ text: `${shown / 1000} seconds` }}
      accessibilityState={{ disabled }}
      accessibilityActions={[{ name: 'increment' }, { name: 'decrement' }]}
      onAccessibilityAction={(e) => {
        if (!disabled) onCommit(fit(ms + (e.nativeEvent.actionName === 'increment' ? step : -step)));
      }}
    >
      <View style={styles.track} pointerEvents="none">
        <View style={[styles.fill, { width: x + THUMB / 2 }]} />
      </View>
      {trackW > 0 ? <View pointerEvents="none" style={[styles.thumb, { left: x }]} /> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  touch: { flex: 1, height: 48, justifyContent: 'center' },
  track: { height: 6, borderRadius: 3, backgroundColor: LINE, overflow: 'hidden' },
  fill: { position: 'absolute', left: 0, top: 0, bottom: 0, backgroundColor: INTERACTIVE },
  thumb: {
    position: 'absolute',
    width: THUMB,
    height: THUMB,
    borderRadius: THUMB / 2,
    backgroundColor: '#e2e8f0',
    borderWidth: 2,
    borderColor: SURFACE_2,
  },
});
