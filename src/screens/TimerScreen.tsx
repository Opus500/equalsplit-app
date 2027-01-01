// THE Timer: a two-gate run on the v2 raw-event engine.
//
// This was TimerV2Screen, behind a dev toggle, "the experimental one" — while the
// screen named TimerScreen was the v1 pipeline: opcodes 0x01–0x06, STATE/GO/FINISH
// events, the Status and LastResult characteristics. The firmware on every unit
// (gate-g1-a3, frozen lineage) deleted all of that in July; the v1 screen wrote
// its arm command into the void and nothing on it could ever work again. It
// looked fine for months only because the toggle was on on the development phone
// and App.tsx chose this screen on the toggle alone. The day dev mode went off
// for a coach-facing pass, the Timer tab was dead. Found on real gates.
//
// So this is the Timer, unconditionally, and the v1 screen is deleted rather than
// left as a fallback — a fallback that cannot work is a way to gate the working
// screen wrongly, and that is exactly what happened. Reaction mode (Mode 2, the
// phone-beep start) is shelved until the buzzer is wired at the PCB respin;
// docs/LATENCY.md is the design record for that era.
//
// Drives off the shared V2Provider session (auto discover/assign/sync/offset),
// arms the app-side engine, runs a live timer from the display offset, and saves
// each finish to history as mode 1, total = the gate-1→gate-2 split.

import { useCallback, useEffect, useRef, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { activateKeepAwakeAsync, deactivateKeepAwake } from 'expo-keep-awake';

import { useGate } from '../ble/GateProvider';
import { useV2 } from '../ble/V2Provider';
import { isPlausibleSplit, type SignalRun, type V2Run } from '../ble/v2';
import { CAP2_START_SIGNAL, SOUND_MS_PER_M } from '../ble/v2constants';
import { findOrCreateDrill, getSetting, listDrills, saveRun, setSetting, type Drill } from '../db/database';
import { formatTags } from '../runs/format';
import { DrillPickerModal } from '../components/DrillPicker';
import { SetControl } from '../components/SetControl';
import { UpNextStrip } from '../components/UpNextStrip';
import { RunActions } from '../components/RunActions';
import { TodayRuns } from '../components/TodayRuns';
import { useRoster } from '../roster/RosterProvider';
import { usePendingRun } from '../runs/PendingRunProvider';
import { useSettings } from '../settings/SettingsProvider';
import { runShareLine } from '../share';
import { gateHelp } from '../ble/gateBar';
import {
  INK,
  INTERACTIVE,
} from '../theme';
import { TimerFrame } from '../components/TimerFrame';
import { mainColumnWidth, readoutSize, useLayout } from '../layout';

const KEEP_AWAKE_TAG = 'equalsplit-run-v2';
const nowMs = () =>
  typeof globalThis.performance?.now === 'function' ? globalThis.performance.now() : Date.now();
const fmt = (ms: number, dec: number) => (Math.max(0, ms) / 1000).toFixed(dec);

export default function TimerScreen({ onOpenHistory }: { onOpenHistory?: () => void } = {}) {
  const v2 = useV2();
  const { finishBeep } = v2;
  const gate = useGate();

  // Retain the v2 session while this screen is mounted (ref-counted with the Lab).
  useEffect(() => {
    v2.retain();
    return v2.release;
  }, [v2.retain, v2.release]);

  const roster = useRoster();
  const [liveMs, setLiveMs] = useState(0);
  const [dbg, setDbg] = useState('');
  /** What a coach has to be told about the last rep — a withheld or unsaved
   *  result. Separate from the raw trace, which goes behind dev mode; a run that
   *  was not written must not be silent because the trace is. The same split,
   *  and the same words, as Modes. */
  const [note, setNote] = useState<string | null>(null);
  const { devMode, startSignal, soundDistanceM } = useSettings();
  // START-SIGNAL MODE: only when the setting is on AND the start gate says it can
  // (rev 3 board on g2 firmware). Otherwise this screen is exactly the plain Timer.
  const signalMode = startSignal && ((v2.hw[1]?.caps2 ?? 0) & CAP2_START_SIGNAL) !== 0;
  /** Which kind of run the result on screen came from. */
  const [lastKind, setLastKind] = useState<'gate' | 'signal'>('gate');
  const signalSavedRef = useRef<SignalRun | null>(null);
  const layout = useLayout();
  const { wide } = layout;
  // FITTED to the column it sits in, the same size Modes uses; phones keep the
  // fixed 76.
  const readout = wide ? { fontSize: readoutSize(mainColumnWidth(layout)) } : null;
  const [drill, setDrill] = useState<Drill | null>(null);
  const [tagOpen, setTagOpen] = useState(false);
  /** The saved run whose time is on screen: what Discard under it deletes. */
  const [shownRunId, setShownRunId] = useState<string | null>(null);
  const [discarded, setDiscarded] = useState(false);
  const [finishedTags, setFinishedTags] = useState<{ name: string; drill: string } | null>(null);

  // Attribution comes from the roster queue now, not a free-text tag. Held in a
  // ref so the save effect reads whoever was up at the moment the run landed.
  const currentAthleteRef = useRef(roster.currentAthlete);
  currentAthleteRef.current = roster.currentAthlete;
  const pending = usePendingRun();
  const pendingRef = useRef(pending);
  pendingRef.current = pending;
  const drillRef = useRef(drill);
  const t0Ref = useRef(0);
  const savedRef = useRef<V2Run | null>(null);
  useEffect(() => {
    drillRef.current = drill;
  }, [drill]);

  // Hydrate the persisted drill (shared with the v1 Timer). The id is stored, not
  // the label, so renaming a drill can't leave the timer pointing at a stale name
  // that would fork a new record on the next save. Falls back to the pre-v3
  // 'current_drill' text once, resolving it to a record.
  useEffect(() => {
    (async () => {
      try {
        const id = await getSetting('current_drill_id');
        if (id) {
          const all = await listDrills({ kind: 'all' });
          setDrill(all.find((d) => d.id === id) ?? null);
          return;
        }
        const legacy = await getSetting('current_drill');
        if (legacy) {
          const d = await findOrCreateDrill(legacy);
          if (d) {
            setDrill(d);
            setSetting('current_drill_id', d.id).catch(() => {});
          }
        }
      } catch {
        /* defaults */
      }
    })();
  }, []);

  const applyDrill = useCallback((d: Drill | null) => {
    setDrill(d);
    setSetting('current_drill_id', d?.id ?? '').catch(() => {});
  }, []);

  // Live timer while running: t0 = the start break mapped to phone time (falls
  // back to its BLE arrival). The FINAL split uses gate timestamps, so this is
  // just for the running feel.
  useEffect(() => {
    if (!v2.running) return undefined;
    const startPhone = v2.gateToPhoneMs(v2.running.startUs) ?? v2.running.startAtMs;
    t0Ref.current = startPhone;
    setLiveMs(Math.max(0, nowMs() - startPhone));
    const id = setInterval(() => setLiveMs(Math.max(0, nowMs() - t0Ref.current)), 33);
    return () => clearInterval(id);
  }, [v2.running, v2.gateToPhoneMs]);

  // Save each new finished run (mode 1, total = split). Withhold if not synced.
  useEffect(() => {
    const run = v2.lastRun;
    if (!run || savedRef.current === run) return;
    savedRef.current = run;
    setLastKind('gate');
    setShownRunId(null);
    setDiscarded(false);
    if (!run.synced) {
      setDbg('gates not time-synced — result withheld (not saved)');
      setNote('The two gates were not in sync for that rep, so its time was not saved.');
      return;
    }
    if (!isPlausibleSplit(run.splitMs)) {
      setDbg(`split ${run.splitMs} ms — not a real run (not saved)`);
      setNote(
        run.splitMs < 0
          ? 'The two gates were not in sync for that rep, so its time was not saved.'
          : 'Both gates were crossed at almost the same moment, so that was not saved as a run.',
      );
      return;
    }
    const who = currentAthleteRef.current;
    const dr = drillRef.current;
    setFinishedTags({ name: who?.display_name ?? '', drill: dr?.name ?? '' });
    saveRun({
      mode: 1,
      totalMs: run.splitMs, // RAW gate-clock interval (g1→g2)
      split1Ms: 0,
      split2Ms: 0,
      rawJson: JSON.stringify({
        engine: 'v2',
        startUs: run.startUs,
        finishUs: run.finishUs,
        splitMs: run.splitMs,
        synced: run.synced,
      }),
      status: 'valid',
      athleteId: who?.id ?? null, // null = Unassigned; assignable later in History
      drillId: dr?.id ?? null,
    })
      .then((runId) => {
        setShownRunId(runId);
        finishBeep(run.finishGateId, run.finishUs);
        // Advance as soon as the run is COMMITTED. Discarding it calls
        // revertAdvance(), which puts this athlete back up — the cursor is not
        // held back waiting for the window to close.
        roster.completeRun();
        pendingRef.current.offerRun({
          runId,
          totalMs: run.splitMs,
          athleteName: who?.display_name ?? null,
          drillName: dr?.name ?? null,
          standalone: false,
          savedAt: Date.now(),
        });
      })
      .catch((e) => {
        setDbg(`SAVE FAILED: ${String(e)}`);
        setNote(
          'That rep was timed but could not be saved to history. The time above is correct — ' +
            'write it down before running another.',
        );
      });
  }, [v2.lastRun, roster, finishBeep]);

  // Start-signal run: the live clock starts when the go is reported (the final
  // time is the gates', from the go tone plus the sound-travel compensation).
  useEffect(() => {
    if (v2.signalState !== 'running') return undefined;
    t0Ref.current = nowMs();
    setLiveMs(0);
    const id = setInterval(() => setLiveMs(Math.max(0, nowMs() - t0Ref.current)), 33);
    return () => clearInterval(id);
  }, [v2.signalState]);

  // Save a start-signal run as an ordinary Timer run (mode 1, the drill it is
  // tagged with) marked "buzzer start" — startSource 'buzzer' in raw_json, which
  // History and the athlete page read through runStartSource. The total is go ->
  // finish gate with the sound-travel compensation taken off; the two splits and
  // the compensation are kept in raw_json so it can all be re-derived.
  useEffect(() => {
    const run = v2.lastSignalRun;
    if (!run || signalSavedRef.current === run) return;
    signalSavedRef.current = run;
    setLastKind('signal');
    setShownRunId(null);
    setDiscarded(false);
    if (!run.synced) {
      setDbg('gates not time-synced — result withheld (not saved)');
      setNote('The two gates were not in sync for that rep, so its time was not saved.');
      return;
    }
    if (!isPlausibleSplit(run.totalMs)) {
      setDbg(`total ${run.totalMs} ms — not a real run (not saved)`);
      setNote('The finish gate was crossed right after the go, so that was not saved as a run.');
      return;
    }
    const who = currentAthleteRef.current;
    const dr = drillRef.current;
    setFinishedTags({ name: who?.display_name ?? '', drill: dr?.name ?? '' });
    saveRun({
      mode: 1,
      totalMs: run.totalMs,
      split1Ms: 0,
      split2Ms: 0,
      rawJson: JSON.stringify({
        engine: 'start-signal',
        startSource: 'buzzer',
        timeSource: 'gate',
        split1Ms: run.split1Ms,
        split2Ms: run.split2Ms,
        goUs: run.goUs,
        gate1Us: run.gate1Us,
        finishUs: run.finishUs,
        soundCompMs: run.soundCompMs,
        synced: run.synced,
      }),
      status: 'valid',
      athleteId: who?.id ?? null,
      drillId: dr?.id ?? null,
    })
      .then((runId) => {
        setShownRunId(runId);
        finishBeep(run.finishGateId, run.finishUs);
        roster.completeRun();
        pendingRef.current.offerRun({
          runId,
          totalMs: run.totalMs,
          athleteName: who?.display_name ?? null,
          drillName: dr?.name ?? null,
          standalone: false,
          savedAt: Date.now(),
        });
      })
      .catch((e) => {
        setDbg(`SAVE FAILED: ${String(e)}`);
        setNote(
          'That rep was timed but could not be saved to history. The time above is correct — ' +
            'write it down before running another.',
        );
      });
  }, [v2.lastSignalRun, roster, finishBeep]);

  // Keep awake while armed or running.
  useEffect(() => {
    const busy =
      v2.engineState === 'armed' ||
      v2.engineState === 'running' ||
      v2.signalState !== 'idle';
    if (busy) activateKeepAwakeAsync(KEEP_AWAKE_TAG).catch(() => {});
    else deactivateKeepAwake(KEEP_AWAKE_TAG).catch(() => {});
  }, [v2.engineState, v2.signalState]);

  // THE PHONE LOST THE GATE MID-REP. The engine resets, and the clock used to stop at
  // its last live figure — a number that looks exactly like a result.
  useEffect(() => {
    if (v2.droppedRep?.kind !== 'timer') return;
    setLiveMs(0);
    setNote('The phone lost the gate during that rep, so it was not timed.');
  }, [v2.droppedRep]);

  const help = gateHelp({ link: gate.status, phase: v2.phase, gates: v2.gates });
  const sigWaiting = v2.signalState === 'waiting';
  const sigRunning = v2.signalState === 'running';
  const armed = v2.engineState === 'armed' || sigWaiting;
  const isRunning = v2.engineState === 'running' || sigRunning;
  const idleNow = v2.engineState === 'idle' && v2.signalState === 'idle';
  const showResult =
    !discarded && lastKind === 'gate' && !!v2.lastRun && v2.lastRun.synced && isPlausibleSplit(v2.lastRun.splitMs) && idleNow;
  const result = showResult ? v2.lastRun : null;
  const sigResult =
    !discarded && lastKind === 'signal' && v2.lastSignalRun && v2.lastSignalRun.synced && isPlausibleSplit(v2.lastSignalRun.totalMs) && idleNow
      ? v2.lastSignalRun
      : null;

  const doArm = useCallback(() => {
    setNote(null);
    setFinishedTags(null);
    setShownRunId(null);
    setDiscarded(false);
    setDbg('');
    setLiveMs(0); // clear the live counter's last frame — no ghost number while armed
    // The next rep is starting, so the previous run settles — kept, not deleted.
    pending.settleForNextRep();
    if (signalMode) v2.startSignal(soundDistanceM * SOUND_MS_PER_M);
    else v2.arm();
  }, [v2, pending, signalMode, soundDistanceM]);

  // Cancel lands on idle with no result, where the timer falls back to liveMs —
  // zero it too, or a cancelled run leaves the same stale frame on screen.
  const doCancel = useCallback(() => {
    setLiveMs(0);
    if (v2.signalState !== 'idle') v2.cancelSignal();
    v2.resetEngine();
  }, [v2]);

  const big = result
    ? fmt(result.splitMs, 3)
    : sigResult
      ? fmt(sigResult.totalMs, 3)
      : fmt(liveMs, isRunning ? 2 : 3);
  const shownMs = result ? result.splitMs : sigResult ? sigResult.totalMs : null;
  const finishedTagStr = finishedTags ? formatTags(finishedTags.name, finishedTags.drill) : '';

  // The arrangement is TimerFrame's, shared with the coach's Timer so the two
  // cannot drift — this screen had been given the inset and nothing else, and
  // on a Simulator with the engine toggle on it was the Timer being looked at.
  const strips = (
    <>
      {/* One line: set, dot, batteries, menu. Words only when something is wrong. */}
      <SetControl />

      {/* Who this run is for + who follows. Tap to jump to anyone. */}
      <UpNextStrip />

      {/* Drill label only — the athlete comes from the roster queue above. */}
      <Pressable style={styles.tagBar} onPress={() => setTagOpen(true)}>
        <Text style={[styles.tagBarText, !drill && styles.tagBarPlaceholder]} numberOfLines={1}>
          {drill?.name || '＋  Drill (optional)'}
        </Text>
        {drill ? (
          <Pressable onPress={() => applyDrill(null)} hitSlop={8}>
            <Text style={styles.tagClear}>✕</Text>
          </Pressable>
        ) : (
          <Text style={styles.tagSet}>Set</Text>
        )}
      </Pressable>

    </>
  );

  const stage = (
    <>
      {armed ? (
        <Text style={styles.phase}>{sigWaiting ? 'Set…' : 'Armed — run through the start gate'}</Text>
      ) : null}
      {isRunning ? <Text style={styles.phase}>{sigRunning ? 'Go!' : 'Running…'}</Text> : null}
      <Text style={[styles.timer, readout, result ? styles.timerDone : null]}>{big}</Text>
      <Text style={styles.unit}>seconds</Text>
      {(result || sigResult) && finishedTagStr ? <Text style={styles.resultTags}>{finishedTagStr}</Text> : null}

      {sigResult ? (
        <View style={styles.splits}>
          {sigResult.split1Ms != null ? (
            <Split label="Go → Gate 1" ms={sigResult.split1Ms} />
          ) : null}
          {sigResult.split2Ms != null ? (
            <Split label="Gate 1 → Gate 2" ms={sigResult.split2Ms} />
          ) : null}
        </View>
      ) : null}

      {/* The time is on screen once: the big number. A plain run is one time, so there
          is no split row under it. */}
      <RunActions
        runId={shownMs != null ? shownRunId : null}
        share={shownMs != null ? runShareLine(finishedTags?.name, finishedTags?.drill, shownMs) : null}
        discarded={discarded && idleNow}
        onDiscard={() => {
          setDiscarded(true);
          setLiveMs(0);
        }}
      />

      <Text style={[styles.hint, wide && styles.hintWide]}>
        {sigWaiting
          ? 'Listen for the go beep.'
          : sigRunning
            ? 'Cross the finish gate to stop the clock.'
            : hintFor(help, v2.phase, v2.engineState, !!(result || sigResult), devMode, signalMode)}
      </Text>
      {note ? <Text style={styles.noteBad}>{note}</Text> : null}
      {devMode && dbg ? <Text style={styles.dbg}>{dbg}</Text> : null}
    </>
  );

  const controls = (
    <View style={styles.controls}>
      <TodayRuns onOpenHistory={onOpenHistory} />
      {!armed && !isRunning ? (
        <Btn
          label={result || sigResult ? 'Run again' : signalMode ? 'Start signal' : 'Arm gate'}
          onPress={doArm}
          disabled={!v2.ready}
          kind="go"
        />
      ) : (
        <Btn label="Cancel" onPress={doCancel} kind="warn" />
      )}
    </View>
  );

  return (
    <TimerFrame strips={strips} stage={stage} controls={controls}>
      {/* Drill records (kind='manual'): the timer never offers L Drill /
          Shuttle Run, which is what item 5's trim actually means now. */}
      <DrillPickerModal
        visible={tagOpen}
        currentId={drill?.id ?? null}
        onClose={() => setTagOpen(false)}
        onPick={applyDrill}
      />
    </TimerFrame>
  );
}

/** What to do next, under the time. Nothing once a run is finished: the time and the
 *  Run again button already say it. */
function hintFor(
  help: string | null,
  phase: string,
  engineState: string,
  hasResult: boolean,
  devMode: boolean,
  signalMode = false,
): string {
  // The Lab is the recovery tool for a stranded gate, and it is dev-only.
  if (help) return devMode && phase === 'partial' ? `${help} Or use Diagnostics → v2 Lab.` : help;
  if (engineState === 'armed') return ''; // the line above the time says it
  if (engineState === 'running') return 'Cross the finish gate to stop the clock.';
  if (hasResult) return '';
  return signalMode
    ? 'Tap Start signal with the athlete set. The gate beeps set, then go.'
    : 'Tap Arm gate when the athlete is ready.';
}

function Split({ label, ms }: { label: string; ms: number }) {
  return (
    <View style={styles.splitRow}>
      <Text style={styles.splitLabel}>{label}</Text>
      <Text style={styles.splitVal}>{fmt(ms, 3)}s</Text>
    </View>
  );
}

function Btn({
  label,
  onPress,
  disabled,
  kind,
}: {
  label: string;
  onPress: () => void;
  disabled?: boolean;
  kind?: 'go' | 'warn';
}) {
  return (
    <Pressable
      onPress={onPress}
      disabled={disabled}
      style={({ pressed }) => [
        styles.btn,
        kind === 'go' && styles.btnGo,
        kind === 'warn' && styles.btnWarn,
        (disabled || pressed) && styles.dim,
      ]}
    >
      <Text style={styles.btnText}>{label}</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  // 48pt: a mid-rep control, pressed one-handed outdoors and sometimes gloved.
  tagBar: {
    minHeight: 48,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    backgroundColor: '#161b22',
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 9,
    marginTop: 6,
  },
  tagBarText: { color: '#e2e8f0', fontSize: 14, fontWeight: '600', flex: 1 },
  tagBarPlaceholder: { color: '#64748b', fontWeight: '400' },
  tagClear: { color: INTERACTIVE, fontSize: 15, fontWeight: '800' },
  tagSet: { color: INTERACTIVE, fontSize: 13, fontWeight: '700' },
  resultTags: { color: '#94a3b8', fontSize: 15, fontWeight: '600', marginTop: 6 },
  phase: { color: INK, fontSize: 20, fontWeight: '700', marginBottom: 8 },
  timer: { color: '#fff', fontSize: 76, fontWeight: '800', fontVariant: ['tabular-nums'] },
  timerDone: { color: INK },
  unit: { color: '#64748b', fontSize: 14, marginTop: -6 },
  splits: { marginTop: 20, width: '70%', alignItems: 'center' },
  splitRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingVertical: 4, width: '100%' },
  splitLabel: { color: '#94a3b8', fontSize: 15 },
  splitVal: { color: '#e2e8f0', fontSize: 15, fontVariant: ['tabular-nums'] },
  hint: { color: '#94a3b8', fontSize: 14, marginTop: 18, textAlign: 'center' },
  hintWide: { fontSize: 16 },
  dbg: { color: '#475569', fontSize: 11, marginTop: 8, textAlign: 'center', fontVariant: ['tabular-nums'] },
  // Legible, like Modes: a rep that was not written is the worst thing this
  // screen has to say.
  noteBad: { color: '#fca5a5', fontSize: 14, lineHeight: 20, marginTop: 10, textAlign: 'center', fontWeight: '600' },
  controls: { paddingBottom: 12 },
  btn: { backgroundColor: '#2563eb', paddingVertical: 16, borderRadius: 12, alignItems: 'center' },
  btnGo: { backgroundColor: '#16a34a' },
  btnWarn: { backgroundColor: '#b4541f' },
  btnText: { color: '#fff', fontWeight: '700', fontSize: 16 },
  dim: { opacity: 0.4 },
});
