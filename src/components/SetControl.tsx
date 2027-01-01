// Set awareness + deterministic set selection (SETS-G1). With several sets
// powered in one space, every gate advertises the same service, so a one-tap
// connect can land on the wrong set's bridge. This gives (1) a prominent badge of
// the set the phone is CURRENTLY controlling, and (2) a pre-connect picker that
// reads the g1-a3 scan-response set byte (FF FF 0N) so you can choose Set 1/2/3
// BEFORE connecting.
//
// It is also the app's ONE gate-connection control, and the ONE line that says how
// the gates are: set badge, a dot, each gate's battery, and a menu. Words appear only
// when something is wrong or still starting (gateBar.ts) — "Connected", "Both gates
// ready" and a second green dot all used to say what the dot says. Connect and Retry
// stay on the line, because a coach needs them mid-practice; Choose set and Disconnect
// are in the menu, because they do not.
//
// RECONNECT BEHAVIOUR IS UNCHANGED. Every button calls exactly the provider
// function ConnChip called — quickConnect, disconnect, connectTo — and
// GateProvider is untouched, so auto-reconnect after a drop is byte-identical.
//
// Deliberately ADDITIVE: the picker only ever calls the existing gate.connectTo /
// gate.disconnect — it does NOT touch quickConnect, auto-reconnect, or bring-up.
// After a pick, the app's normal last-gate stickiness + drop-reconnect keep the
// phone on that set. If a gate's set can't be read (mfg-data not surfaced), it
// still appears under "set unknown" and stays connectable, so the picker can
// never be worse than the plain one-tap connect.

import { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Modal, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import type { Device } from 'react-native-ble-plx';

import { useGate } from '../ble/GateProvider';
import { useV2 } from '../ble/V2Provider';
import { scanForGatesWithData, stopScan } from '../ble/bleClient';
import { gateStatus } from '../ble/gateBar';
import { parseAdvSet } from '../ble/v2';
import { CAP2_BATTERY } from '../ble/v2constants';
import {
  CAUTION,
  INTERACTIVE,
  INTERACTIVE_STRONG,
  LIVE,
  LIVE_BUSY,
  MUTED,
} from '../theme';

type Found = { device: Device; name: string; set: number | null; rssi: number };

const SET_COLORS: Record<number, string> = { 1: '#2563eb', 2: '#16a34a', 3: '#a855f7' };
const setColor = (s: number | null | undefined) => (s ? SET_COLORS[s] ?? '#475569' : '#475569');

export function SetControl() {
  const gate = useGate();
  const v2 = useV2();
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<'menu' | 'sets'>('menu');
  const link = gate.status;
  const connected = link === 'connected';
  const currentSet = v2.gates.find((g) => g.setNumber > 0)?.setNumber ?? null;
  const status = gateStatus({ link, phase: v2.phase, gates: v2.gates });
  // BATTERY ONLY WHERE A GATE SENSES ONE. A v2 board, or any gate on older
  // firmware, has no entry: no "--%", no empty slot, just the dot.
  const batteries = connected
    ? Object.entries(v2.hw)
        .filter(([, h]) => (h.caps2 & CAP2_BATTERY) !== 0 && h.batteryPct != null)
        .map(([id, h]) => ({
          id: Number(id),
          name: (v2.gates.find((g) => g.id === Number(id))?.role ?? (Number(id) === 1 ? 'start' : 'finish')) === 'start' ? 'Start' : 'Finish',
          pct: h.batteryPct as number,
          low: h.lowBattery,
        }))
        .sort((a, b) => a.id - b.id)
    : [];
  // SOMETHING IN FRONT OF A GATE: its beam has read broken for 3 s (g2 GATE_INFO).
  // A warning only — it never stops a drill, and it clears itself with the beam.
  // Worded for both causes: a fence or pole, or an athlete lining up in the beam.
  const blocked = connected
    ? v2.gates
        .filter((g) => g.id != null && g.role != null && v2.hw[g.id]?.blocked)
        .map((g) => (g.role === 'start' ? 'start' : 'finish'))
    : [];

  const onPick = useCallback(
    async (d: Device) => {
      setOpen(false);
      // Switch cleanly: drop the current link (no auto-reconnect) then connect the
      // chosen gate. connectTo stops any scan and runs a fresh bring-up for the set.
      try {
        if (gate.status === 'connected' || gate.status === 'reconnecting') await gate.disconnect();
      } catch {
        /* already gone */
      }
      gate.connectTo(d);
    },
    [gate],
  );

  return (
    <View>
      <View style={styles.wrap}>
        {connected && currentSet ? (
          <View style={[styles.badge, { backgroundColor: setColor(currentSet) }]}>
            <Text style={styles.badgeText}>SET {currentSet}</Text>
          </View>
        ) : (
          // A REAL STATE, not a shrug. Connected with no set means the gate did not
          // put a set byte in its advertisement, which is a fact about that gate and
          // not an error: Choose set still works, and lists it at the end.
          <View style={[styles.badge, styles.badgeMuted]}>
            <Text style={styles.badgeMutedText}>{connected ? 'SET UNKNOWN' : 'NO GATE'}</Text>
          </View>
        )}
        <View
          accessible
          accessibilityLabel={status.text ?? 'Gates ready'}
          style={[
            styles.statusDot,
            status.tone === 'ready' ? styles.dotOn : status.tone === 'busy' ? styles.dotBusy : styles.dotOff,
          ]}
        />
        {status.text ? (
          <Text style={styles.status} numberOfLines={2}>
            {status.text}
          </Text>
        ) : batteries.length ? (
          <Text
            style={styles.battery}
            numberOfLines={1}
            accessibilityLabel={batteries
              .map((b) => `${b.name} gate battery ${b.pct} percent${b.low ? ', low' : ''}`)
              .join(', ')}
          >
            {batteries.map((b, i) => (
              <Text key={b.id} style={b.low ? styles.batteryLow : undefined}>
                {i ? '   ' : ''}{b.name[0]} {b.pct}%{b.low ? ' low' : ''}
              </Text>
            ))}
          </Text>
        ) : null}
        {v2.armPending ? (
          <Text style={styles.status} numberOfLines={1}>starting sensors…</Text>
        ) : null}

        <View style={styles.spacer} />

        {connected && status.retry ? (
          <Pressable onPress={v2.bringUp} style={styles.tapTarget} accessibilityRole="button">
            <Text style={styles.action}>Retry</Text>
          </Pressable>
        ) : null}
        {/* quickConnect, not connectTo: this is the one-tap "bring the last gate
            back" path a coach reaches for when a gate drops mid-practice, and it
            has no equivalent in the set picker (which always scans and asks). */}
        {link === 'idle' ? (
          <Pressable
            onPress={gate.quickConnect}
            disabled={!gate.adapterOn}
            style={styles.tapTarget}
            accessibilityRole="button"
          >
            <Text style={[styles.action, !gate.adapterOn && styles.dimText]}>Connect</Text>
          </Pressable>
        ) : null}
        {link === 'reconnecting' ? (
          <Pressable onPress={gate.disconnect} style={styles.tapTarget} accessibilityRole="button">
            <Text style={styles.action}>Cancel</Text>
          </Pressable>
        ) : null}
        <Pressable
          onPress={() => {
            setView(connected ? 'menu' : 'sets'); // nothing to disconnect: go straight to the sets
            setOpen(true);
          }}
          style={styles.menuBtn}
          accessibilityRole="button"
          accessibilityLabel="Gate options"
        >
          <Text style={styles.menuGlyph}>⋯</Text>
        </Pressable>
      </View>
      {gate.connectNote ? <Text style={styles.connectNote}>{gate.connectNote}</Text> : null}
      {blocked.map((r) => (
        <Text key={r} style={styles.blockedLine} numberOfLines={1}>
          Something is in front of the {r} gate
        </Text>
      ))}
      <GateMenuModal
        visible={open}
        view={view}
        currentSet={currentSet}
        onClose={() => setOpen(false)}
        onChooseSet={() => setView('sets')}
        onDisconnect={() => {
          setOpen(false);
          gate.disconnect();
        }}
        onPick={onPick}
      />
    </View>
  );
}

// ONE modal with two contents. The set list opening as its own modal from the menu would
// ask iOS to present while the menu is still going away, and it drops one of the two.
function GateMenuModal({
  visible,
  view,
  currentSet,
  onClose,
  onChooseSet,
  onDisconnect,
  onPick,
}: {
  visible: boolean;
  view: 'menu' | 'sets';
  currentSet: number | null;
  onClose: () => void;
  onChooseSet: () => void;
  onDisconnect: () => void;
  onPick: (d: Device) => void;
}) {
  const [found, setFound] = useState<Record<string, Found>>({});
  const [scanning, setScanning] = useState(false);
  const foundRef = useRef<Record<string, Found>>({});
  const sigRef = useRef('');
  const stopTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const startScan = useCallback(() => {
    stopScan();
    foundRef.current = {};
    sigRef.current = '';
    setFound({});
    setScanning(true);
    scanForGatesWithData(
      (d) => {
        const set = parseAdvSet(d.manufacturerData);
        const prev = foundRef.current[d.id];
        const next: Found = {
          device: d,
          name: d.localName || d.name || d.id,
          // Never overwrite a known set with a later null (the set byte rides the
          // scan response and can be missing on some reports); keep the best rssi.
          set: set ?? prev?.set ?? null,
          rssi: typeof d.rssi === 'number' ? d.rssi : (prev?.rssi ?? -127),
        };
        foundRef.current = { ...foundRef.current, [d.id]: next };
        // Re-render only when the gate list or any resolved set changes — an
        // allow-duplicates scan fires constantly, and rssi jitter shouldn't churn.
        const sig = Object.keys(foundRef.current)
          .sort()
          .map((id) => `${id}:${foundRef.current[id].set ?? '?'}`)
          .join('|');
        if (sig !== sigRef.current) {
          sigRef.current = sig;
          setFound(foundRef.current);
        }
      },
      () => {
        stopScan();
        setScanning(false);
      },
    );
    if (stopTimer.current) clearTimeout(stopTimer.current);
    stopTimer.current = setTimeout(() => {
      stopScan();
      setScanning(false);
    }, 8000);
  }, []);

  const scanWanted = visible && view === 'sets';
  useEffect(() => {
    if (!scanWanted) return undefined;
    startScan();
    return () => {
      stopScan();
      setScanning(false);
      if (stopTimer.current) clearTimeout(stopTimer.current);
    };
  }, [scanWanted, startScan]);

  const items = Object.values(found);
  const bySet: Record<string, Found[]> = {};
  for (const it of items) {
    const key = it.set == null ? 'unknown' : String(it.set);
    (bySet[key] ??= []).push(it);
  }
  const strongestOf = (list: Found[]) => [...list].sort((a, b) => b.rssi - a.rssi)[0];
  const unknown = (bySet.unknown ?? []).sort((a, b) => b.rssi - a.rssi);

  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onClose}>
      <Pressable style={styles.backdrop} onPress={onClose}>
        {view === 'menu' ? (
        <Pressable style={styles.card} onPress={() => {}}>
          <Text style={styles.cardTitle}>{currentSet ? `Set ${currentSet}` : 'Gates'}</Text>
          <Pressable onPress={onChooseSet} style={({ pressed }) => [styles.menuRow, pressed && styles.dim]}>
            <Text style={styles.menuRowText}>Choose set</Text>
          </Pressable>
          <Pressable onPress={onDisconnect} style={({ pressed }) => [styles.menuRow, pressed && styles.dim]}>
            <Text style={styles.menuRowText}>Disconnect</Text>
          </Pressable>
          <Pressable onPress={onClose} style={({ pressed }) => [styles.closeBtn, pressed && styles.dim]}>
            <Text style={styles.closeText}>Close</Text>
          </Pressable>
        </Pressable>
        ) : (
        <Pressable style={styles.card} onPress={() => {}}>
          <Text style={styles.cardTitle}>Choose this phone&apos;s set</Text>
          <Text style={styles.cardSub}>
            Each station has its own set. Pick the set you want to control — the app connects to that
            set&apos;s gate and stays on it.
          </Text>

          <ScrollView style={styles.list} keyboardShouldPersistTaps="handled">
            {[1, 2, 3].map((n) => {
              const list = bySet[String(n)] ?? [];
              const has = list.length > 0;
              return (
                <Pressable
                  key={n}
                  disabled={!has}
                  onPress={() => has && onPick(strongestOf(list).device)}
                  style={({ pressed }) => [
                    styles.setRow,
                    !has && styles.setRowDim,
                    pressed && has && styles.setRowPressed,
                  ]}
                >
                  <View style={[styles.dot, { backgroundColor: setColor(n) }]} />
                  <Text style={styles.setLabel}>Set {n}</Text>
                  <View style={{ flex: 1 }} />
                  {currentSet === n ? <Text style={styles.current}>current</Text> : null}
                  <Text style={styles.setMeta}>
                    {has ? `${list.length} gate${list.length > 1 ? 's' : ''} · connect` : 'not seen'}
                  </Text>
                </Pressable>
              );
            })}

            {unknown.length ? (
              <>
                <Text style={styles.unknownHead}>Gates with no readable set</Text>
                {unknown.map((it) => (
                  <Pressable
                    key={it.device.id}
                    onPress={() => onPick(it.device)}
                    style={({ pressed }) => [styles.setRow, pressed && styles.setRowPressed]}
                  >
                    <View style={[styles.dot, styles.badgeMuted]} />
                    <Text style={styles.setLabel} numberOfLines={1}>
                      {it.name}
                    </Text>
                    <View style={{ flex: 1 }} />
                    <Text style={styles.setMeta}>connect</Text>
                  </Pressable>
                ))}
              </>
            ) : null}

            {items.length === 0 ? (
              <Text style={styles.empty}>
                {scanning ? 'Scanning for gates…' : 'No gates found. Power them and rescan.'}
              </Text>
            ) : null}
          </ScrollView>

          <View style={styles.footer}>
            <View style={styles.scanState}>
              {scanning ? <ActivityIndicator size="small" color={INTERACTIVE} /> : null}
              <Text style={styles.scanText}>{scanning ? 'Scanning…' : 'Scan complete'}</Text>
            </View>
            <Pressable onPress={startScan} hitSlop={8}>
              <Text style={styles.link}>Rescan</Text>
            </Pressable>
          </View>

          <Pressable onPress={onClose} style={({ pressed }) => [styles.closeBtn, pressed && styles.dim]}>
            <Text style={styles.closeText}>Close</Text>
          </Pressable>
        </Pressable>
        )}
      </Pressable>
    </Modal>
  );
}

const styles = StyleSheet.create({
  connectNote: { color: MUTED, fontSize: 12, marginTop: -4, paddingBottom: 6 },
  wrap: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  badge: { borderRadius: 6, paddingHorizontal: 8, paddingVertical: 3 },
  badgeText: { color: '#fff', fontSize: 12, fontWeight: '800', letterSpacing: 0.5 },
  badgeMuted: { backgroundColor: '#243042' },
  badgeMutedText: { color: '#94a3b8', fontSize: 12, fontWeight: '700' },
  link: { color: INTERACTIVE, fontWeight: '700', fontSize: 13 },
  // NOT `dot` — the set list below already owns that name for its colour swatch.
  statusDot: { width: 9, height: 9, borderRadius: 5 },
  dotOn: { backgroundColor: LIVE },
  dotBusy: { backgroundColor: LIVE_BUSY },
  dotOff: { backgroundColor: '#64748b' },
  status: { color: MUTED, fontSize: 13, flexShrink: 1 },
  battery: { color: MUTED, fontSize: 13, flexShrink: 1, fontVariant: ['tabular-nums'] },
  batteryLow: { color: CAUTION, fontWeight: '700' },
  blockedLine: { color: CAUTION, fontSize: 12, fontWeight: '600', marginTop: -4, paddingBottom: 4 },
  menuBtn: { minWidth: 48, minHeight: 48, alignItems: 'flex-end', justifyContent: 'center' },
  menuGlyph: { color: INTERACTIVE, fontSize: 22, fontWeight: '800', paddingRight: 4 },
  menuRow: {
    minHeight: 52,
    justifyContent: 'center',
    backgroundColor: '#0b0e13',
    borderRadius: 10,
    paddingHorizontal: 14,
    marginTop: 10,
    borderWidth: 1,
    borderColor: '#243042',
  },
  menuRowText: { color: INTERACTIVE, fontSize: 16, fontWeight: '700' },
  spacer: { flex: 1 },
  // 48pt: a mid-rep control, pressed one-handed outdoors and sometimes gloved.
  // A BOX RATHER THAN SLOP, for the same reason as History's corner exits: this row
  // sits at the top of the screen and its slop reached off it. Connect is the control
  // a coach hits when a gate drops mid-practice, which is the worst moment to miss.
  tapTarget: { minHeight: 48, justifyContent: 'center', paddingHorizontal: 8 },
  action: { color: INTERACTIVE, fontWeight: '700', fontSize: 13 },
  dimText: { opacity: 0.4 },
  backdrop: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.6)',
    justifyContent: 'center',
    paddingHorizontal: 20,
  },
  card: { backgroundColor: '#161b22', borderRadius: 16, padding: 18, maxHeight: '80%' },
  cardTitle: { color: '#fff', fontSize: 17, fontWeight: '800' },
  cardSub: { color: '#94a3b8', fontSize: 13, lineHeight: 18, marginTop: 6, marginBottom: 8 },
  list: { flexGrow: 0 },
  setRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    backgroundColor: '#0b0e13',
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 14,
    marginTop: 8,
    borderWidth: 1,
    borderColor: '#243042',
  },
  setRowDim: { opacity: 0.4 },
  setRowPressed: { borderColor: INTERACTIVE_STRONG },
  dot: { width: 12, height: 12, borderRadius: 6 },
  setLabel: { color: '#e2e8f0', fontSize: 16, fontWeight: '700' },
  setMeta: { color: '#64748b', fontSize: 12 },
  current: { color: INTERACTIVE, fontSize: 11, fontWeight: '800', marginRight: 8 },
  unknownHead: { color: '#64748b', fontSize: 12, fontWeight: '700', marginTop: 14 },
  empty: { color: '#64748b', fontSize: 13, textAlign: 'center', paddingVertical: 20 },
  footer: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginTop: 14,
  },
  scanState: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  scanText: { color: '#94a3b8', fontSize: 12 },
  closeBtn: {
    marginTop: 12,
    backgroundColor: '#243042',
    borderRadius: 10,
    paddingVertical: 12,
    alignItems: 'center',
  },
  closeText: { color: '#cbd5e1', fontWeight: '700' },
  dim: { opacity: 0.5 },
});
