// A gate's detection distance, as a slider.
//
// Plain JS on PanResponder, like the video scrubber: the app has no slider
// package, and adding one is a native module and a rebuild for one control.
//
// THE FAR PART OF THE TRACK IS MARKED, NOT THE NEAR PART LABELLED. Benewake rates
// the TF-Luna to 8 m on a 90%-reflective target but only 2.5 m on a 10% one, and
// gives no sunlight figure at all, so past 2.5 m a dark top in bright sun can be
// missed. That stretch is drawn differently and says so when the thumb is in it.
// Nothing calls the rest "reliable": the datasheet does not promise that either.

import { useEffect, useMemo, useRef, useState } from 'react';
import { PanResponder, StyleSheet, Text, View, type LayoutChangeEvent } from 'react-native';

import { CAUTION, FAINT, INK, INTERACTIVE, LINE, SURFACE_2 } from '../theme';

export const DISTANCE_MIN_CM = 30;
export const DISTANCE_MAX_CM = 400;
export const DISTANCE_DEFAULT_CM = 100;
export const DISTANCE_STEP_CM = 10;
/** Past this the datasheet's dark-target range is exceeded. */
export const DISTANCE_CAUTION_CM = 250;

const THUMB = 28;

const clampCm = (cm: number) =>
  Math.min(DISTANCE_MAX_CM, Math.max(DISTANCE_MIN_CM, Math.round(cm / DISTANCE_STEP_CM) * DISTANCE_STEP_CM));

export const formatMetres = (cm: number) => `${(cm / 100).toFixed(1)} m`;

export function DistanceSlider({
  label,
  valueCm,
  onCommit,
  disabled,
  status,
  reading,
}: {
  label: string;
  /** The value the gate last reported. */
  valueCm: number;
  /** Called once, on release, with the new value. */
  onCommit: (cm: number) => void;
  disabled?: boolean;
  /** One short line under the slider: "Saved on gate", "Saving…", an error. */
  status?: { text: string; tone: 'ok' | 'busy' | 'bad' } | null;
  /** The gate's live reading (g2 preview), or undefined when the gate cannot
   *  preview — then nothing is drawn for it. null = preview running, no fresh
   *  reading yet. */
  reading?: { distCm: number; amp: number } | null;
}) {
  const [trackW, setTrackW] = useState(0);
  const [dragCm, setDragCm] = useState<number | null>(null);
  const shown = dragCm ?? clampCm(valueCm || DISTANCE_DEFAULT_CM);

  // Refs, because PanResponder is built once and its handlers would otherwise
  // close over the first render's width and value.
  const live = useRef({ trackW, shown, disabled, onCommit, startX: 0 });
  live.current.trackW = trackW;
  live.current.shown = shown;
  live.current.disabled = disabled;
  live.current.onCommit = onCommit;

  const span = DISTANCE_MAX_CM - DISTANCE_MIN_CM;
  const xOf = (cm: number, w: number) => ((cm - DISTANCE_MIN_CM) / span) * Math.max(0, w - THUMB);
  const cmOf = (x: number, w: number) => clampCm(DISTANCE_MIN_CM + (x / Math.max(1, w - THUMB)) * span);

  const pan = useMemo(
    () =>
      PanResponder.create({
        onStartShouldSetPanResponder: () => !live.current.disabled,
        onMoveShouldSetPanResponder: () => !live.current.disabled,
        // The slider owns a horizontal drag; the Settings scroll must not steal it.
        onPanResponderTerminationRequest: () => false,
        onPanResponderGrant: (e) => {
          const x = e.nativeEvent.locationX - THUMB / 2;
          live.current.startX = x;
          setDragCm(cmOf(x, live.current.trackW));
        },
        onPanResponderMove: (_e, g) => {
          setDragCm(cmOf(live.current.startX + g.dx, live.current.trackW));
        },
        onPanResponderRelease: (_e, g) => {
          const cm = cmOf(live.current.startX + g.dx, live.current.trackW);
          setDragCm(null);
          live.current.onCommit(cm);
        },
        onPanResponderTerminate: () => setDragCm(null),
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  const far = shown > DISTANCE_CAUTION_CM;

  // LIVE READING, judged against the value ON THE SLIDER — the same rule the gate
  // uses (0 < distance <= cutoff), so dragging shows what the new value would do.
  // 0 is the sensor's "nothing in range" (strength below 100), never 0 m; 65535
  // strength is the sensor overexposed by sunlight.
  const sat = reading != null && reading.amp === 65535;
  const nothing = reading != null && !sat && reading.distCm === 0;
  const inside = reading != null && !sat && reading.distCm > 0 && reading.distCm <= shown;
  // Something STAYING inside the cutoff for 2 s is a fixed object (or someone
  // standing in the lane), not a person passing.
  const insideSince = useRef<number | null>(null);
  const [heldInside, setHeldInside] = useState(false);
  useEffect(() => {
    if (!inside) {
      insideSince.current = null;
      setHeldInside(false);
      return undefined;
    }
    if (insideSince.current == null) insideSince.current = Date.now();
    const left = 2000 - (Date.now() - insideSince.current);
    if (left <= 0) {
      setHeldInside(true);
      return undefined;
    }
    const t = setTimeout(() => setHeldInside(true), left);
    return () => clearTimeout(t);
  }, [inside, reading]);
  const liveText =
    reading === undefined
      ? null
      : reading === null
        ? 'Reading the sensor…'
        : sat
          ? 'Too much sunlight'
          : nothing
            ? 'Nothing in range'
            : `${formatMetres(reading.distCm)}, ${inside ? 'would trigger' : 'clear'}`;
  const cautionLeft = xOf(DISTANCE_CAUTION_CM, trackW) + THUMB / 2;

  return (
    <View style={[styles.wrap, disabled && styles.dim]}>
      <View style={styles.head}>
        <Text style={styles.label}>{label}</Text>
        <Text style={[styles.value, far && styles.valueFar]}>{formatMetres(shown)}</Text>
      </View>
      <View
        style={styles.touch}
        onLayout={(e: LayoutChangeEvent) => setTrackW(e.nativeEvent.layout.width)}
        {...pan.panHandlers}
        accessible
        accessibilityRole="adjustable"
        accessibilityLabel={`${label} detection distance`}
        accessibilityValue={{ text: formatMetres(shown) }}
        accessibilityActions={[{ name: 'increment' }, { name: 'decrement' }]}
        onAccessibilityAction={(ev) => {
          if (disabled) return;
          const d = ev.nativeEvent.actionName === 'increment' ? DISTANCE_STEP_CM : -DISTANCE_STEP_CM;
          onCommit(clampCm(shown + d));
        }}
      >
        <View style={styles.track} pointerEvents="none">
          <View style={[styles.fill, { width: xOf(shown, trackW) + THUMB / 2 }]} />
          {trackW > 0 ? (
            <View style={[styles.caution, { left: cautionLeft }]} />
          ) : null}
        </View>
        {trackW > 0 ? (
          <View pointerEvents="none" style={[styles.thumb, { left: xOf(shown, trackW) }]} />
        ) : null}
      </View>
      <View style={styles.scale} pointerEvents="none">
        <Text style={styles.scaleText}>{formatMetres(DISTANCE_MIN_CM)}</Text>
        <Text style={styles.scaleText}>{formatMetres(DISTANCE_MAX_CM)}</Text>
      </View>
      {liveText ? (
        <Text style={[styles.live, inside && styles.liveInside, sat && styles.liveSun]}>{liveText}</Text>
      ) : null}
      {heldInside ? (
        <Text style={styles.farNote}>
          Something is sitting inside this distance — a fence, wall or pole, or someone standing in
          the lane. A gate held like this never sees a crossing.
        </Text>
      ) : null}
      {far ? (
        <Text style={styles.farNote}>
          Less reliable past 2.5 m, especially with dark clothing or bright sun.
        </Text>
      ) : null}
      {status ? (
        <Text
          style={[
            styles.status,
            status.tone === 'ok' && styles.statusOk,
            status.tone === 'bad' && styles.statusBad,
          ]}
        >
          {status.text}
        </Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { gap: 4 },
  dim: { opacity: 0.5 },
  head: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'baseline' },
  label: { color: '#cbd5e1', fontSize: 14 },
  value: { color: INK, fontSize: 16, fontWeight: '800', fontVariant: ['tabular-nums'] },
  valueFar: { color: CAUTION },
  // 48pt tall touch area around a 6pt track: dragged standing at a gate.
  touch: { height: 48, justifyContent: 'center' },
  track: { height: 6, borderRadius: 3, backgroundColor: LINE, overflow: 'hidden' },
  fill: { position: 'absolute', left: 0, top: 0, bottom: 0, backgroundColor: INTERACTIVE },
  // The far stretch: a CAUTION band laid over the track from 2.5 m to the end.
  caution: { position: 'absolute', top: 0, bottom: 0, right: 0, backgroundColor: CAUTION, opacity: 0.45 },
  thumb: {
    position: 'absolute',
    width: THUMB,
    height: THUMB,
    borderRadius: THUMB / 2,
    backgroundColor: '#e2e8f0',
    borderWidth: 2,
    borderColor: SURFACE_2,
  },
  scale: { flexDirection: 'row', justifyContent: 'space-between', marginTop: -6 },
  scaleText: { color: FAINT, fontSize: 11 },
  farNote: { color: CAUTION, fontSize: 12, lineHeight: 17 },
  live: { color: '#cbd5e1', fontSize: 13, fontVariant: ['tabular-nums'] },
  liveInside: { color: INTERACTIVE, fontWeight: '700' },
  liveSun: { color: CAUTION },
  status: { color: FAINT, fontSize: 12 },
  statusOk: { color: '#86efac' },
  statusBad: { color: '#fca5a5', fontWeight: '600' },
});
