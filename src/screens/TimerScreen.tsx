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
// screen wrongly, and that is exactly what happened.
//
// THREE WAYS TO START (StartChoice). Mode 1: the clock starts at a crossing. Mode 2: the start
// gate plays "on your marks", "set" and GO, and the clock starts at GO in the gates' own
// clock. Quick start: the same with GO alone. A run started by letting go of the gate's button 2 is timed the same way, and is saved
// here too, for the athlete and drill on this screen.
//
// Drives off the shared V2Provider session (auto discover/assign/sync/offset),
// arms the app-side engine, runs a live timer from the display offset, and saves
// each finish to history as mode 1, total = the gate-1→gate-2 split.

import { useCallback, useEffect, useRef, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { activateKeepAwakeAsync, deactivateKeepAwake } from 'expo-keep-awake';

import { useGate } from '../ble/GateProvider';
import { useV2 } from '../ble/V2Provider';
import { judgeSplit, type SignalRun, type StandaloneRun, type V2Run } from '../ble/v2';
import type { GoStyle } from '../ble/startPlan';
import { CAP2_START_SIGNAL, FW_MODE2, FW_START_BEEPS, SOUND_MS_PER_M } from '../ble/v2constants';
import { findOrCreateDrill, getSetting, listDrills, saveRun, setSetting, type Drill } from '../db/database';
import { formatTags } from '../runs/format';
import { DrillPickerModal } from '../components/DrillPicker';
import { StartChoice } from '../components/StartChoice';
import { SetControl, type SetControlHandle } from '../components/SetControl';
import { UpNextStrip } from '../components/UpNextStrip';
import { RunActions } from '../components/RunActions';
import { TodayRuns } from '../components/TodayRuns';
import { useRoster } from '../roster/RosterProvider';
import { CHECK_TIME, FALSE_START } from '../runs/flags';
import { usePendingRun } from '../runs/PendingRunProvider';
import { useSettings } from '../settings/SettingsProvider';
import { runShareLine } from '../share';
import { gateHelp, lostFinishNote } from '../ble/gateBar';
import { CAUTION, INK, INTERACTIVE } from '../theme';
import { TimerFrame } from '../components/TimerFrame';
import { mainColumnWidth, readoutSize, useLayout } from '../layout';

const KEEP_AWAKE_TAG = 'equalsplit-run-v2';
const nowMs = () =>
  typeof globalThis.performance?.now === 'function' ? globalThis.performance.now() : Date.now();
/** The finished run on screen: the big number and everything under it. */
type Shown = {
  ms: number;
  name: string;
  drill: string;
  /** null until it is saved, so a run that could not be saved still shows its time */
  runId: string | null;
  /** runFlag's words when the run is saved but does not count */
  flag: string | null;
  splits: { label: string; ms: number }[];
  /** under the number, when it is not simply start to finish */
  unit?: string;
};

const fmt = (ms: number, dec: number) => (Math.max(0, ms) / 1000).toFixed(dec);

export default function TimerScreen({ onOpenHistory }: { onOpenHistory?: () => void } = {}) {
  const v2 = useV2();
  const { finishBeep } = v2;
  const gate = useGate();
  const setsRef = useRef<SetControlHandle>(null);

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
  const { devMode, startMode, startDelays, soundDistanceM } = useSettings();
  // GO BEEP: only when chosen AND the start gate says it can (v3 board on g2 firmware).
  // Otherwise this screen is exactly the plain Timer.
  const canBeep = (id: number) => ((v2.hw[id]?.caps2 ?? 0) & CAP2_START_SIGNAL) !== 0;
  const startFw = v2.hw[1]?.fwVer ?? 0;
  const canQuick = canBeep(1) && startFw >= FW_START_BEEPS;
  const goStyle: GoStyle | null =
    startMode === 'mode2' && canBeep(1) ? 'mode2' : startMode === 'quick' && canQuick ? 'quick' : null;
  const signalMode = goStyle !== null;
  // Not before the gates are set up: until then a missing buzzer only means "not heard yet".
  const noBeepReason =
    !v2.ready || canBeep(1)
      ? null
      : canBeep(2)
        ? 'Mode 2 and Quick start need the gate with the buzzer at the start. Yours is at the finish.'
        : 'Mode 2 and Quick start need a start gate with a buzzer.';
  const noQuickReason =
    noBeepReason ?? (canBeep(1) && !canQuick ? 'Quick start needs newer software on the start gate.' : null);
  const standaloneSavedRef = useRef<StandaloneRun | null>(null);
  const signalSavedRef = useRef<SignalRun | null>(null);
  const layout = useLayout();
  const { wide } = layout;
  // FITTED to the column it sits in, the same size Modes uses; phones keep the
  // fixed 76.
  const readout = wide ? { fontSize: readoutSize(mainColumnWidth(layout)) } : null;
  // A small phone has no room for the strips and a whole result at full size.
  const short = !wide && layout.height - layout.insets.top - layout.insets.bottom < 740;
  const [drill, setDrill] = useState<Drill | null>(null);
  const [tagOpen, setTagOpen] = useState(false);
  const [shown, setShown] = useState<Shown | null>(null);
  const [discarded, setDiscarded] = useState(false);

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

  // Every finished run lands here: on screen at once, then saved, then the lineup moves on.
  const commit = useCallback(
    (r: {
      totalMs: number;
      flag: string | null;
      splits: Shown['splits'];
      unit?: string;
      raw: object;
      /** false for a run the gate timed itself: it beeps for that on its own */
      beep?: boolean;
      finishGateId: number;
      finishUs: number;
    }) => {
      const who = currentAthleteRef.current;
      const dr = drillRef.current;
      const mine: Shown = {
        ms: r.totalMs,
        name: who?.display_name ?? '',
        drill: dr?.name ?? '',
        runId: null,
        flag: r.flag,
        splits: r.splits,
        unit: r.unit,
      };
      setShown(mine);
      saveRun({
        mode: 1,
        totalMs: r.totalMs,
        split1Ms: 0,
        split2Ms: 0,
        rawJson: JSON.stringify(r.raw),
        // 'suspect' keeps it out of averages, charts and bests (src/runs/flags.ts)
        status: r.flag ? 'suspect' : 'valid',
        athleteId: who?.id ?? null, // null = Unassigned; assignable later in History
        drillId: dr?.id ?? null,
      })
        .then((runId) => {
          // Only if it is still the one on screen: the next run may have started.
          setShown((s) => (s === mine ? { ...mine, runId } : s));
          if (r.beep !== false) finishBeep(r.finishGateId, r.finishUs);
          // Advance as soon as the run is COMMITTED. Discarding it calls
          // revertAdvance(), which puts this athlete back up — the cursor is not
          // held back waiting for the window to close.
          roster.completeRun();
          pendingRef.current.offerRun({
            runId,
            totalMs: r.totalMs,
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
    },
    [roster, finishBeep],
  );
  // No true time exists, so none is shown. The live clock is cleared too: it stops at its
  // last tick, which looks exactly like a result.
  const withhold = useCallback(() => {
    setShown(null);
    setLiveMs(0);
    setNote('The two gates were not in sync for that rep, so its time was not saved.');
  }, []);

  // Gate-to-gate run: total = the split, in the gates' own clock. A split too short to be a
  // person is saved all the same, marked to be checked.
  useEffect(() => {
    const run = v2.lastRun;
    if (!run || savedRef.current === run) return;
    savedRef.current = run;
    setDiscarded(false);
    const judged = run.synced ? judgeSplit(run.splitMs) : 'no-sync';
    if (judged === 'no-sync') {
      withhold();
      return;
    }
    commit({
      totalMs: Math.max(0, run.splitMs),
      flag: judged === 'check' ? CHECK_TIME : null,
      splits: [],
      raw: {
        engine: 'v2',
        startUs: run.startUs,
        finishUs: run.finishUs,
        splitMs: run.splitMs,
        synced: run.synced,
      },
      finishGateId: run.finishGateId,
      finishUs: run.finishUs,
    });
  }, [v2.lastRun, commit, withhold]);

  // Start-signal run: the live clock starts when the go is reported (the final
  // time is the gates', from the go tone plus the sound-travel compensation).
  useEffect(() => {
    if (v2.signalState !== 'running') return undefined;
    t0Ref.current = nowMs();
    setLiveMs(0);
    const id = setInterval(() => setLiveMs(Math.max(0, nowMs() - t0Ref.current)), 33);
    return () => clearInterval(id);
  }, [v2.signalState]);

  // A Mode 2 or Quick start run is an ordinary Timer run (mode 1, the drill it is tagged with) that says how it
  // started. The total is GO to the finish gate, less the sound's travel time. Everything it was
  // worked out from is kept in raw_json.
  //
  // FALSE START: saved and labelled, never stopped. If the only gate 1 crossing was before GO,
  // there is no time from GO to gate 1, so the number shown is gate 1 to gate 2.
  useEffect(() => {
    const run = v2.lastSignalRun;
    if (!run || signalSavedRef.current === run) return;
    signalSavedRef.current = run;
    setDiscarded(false);
    const judged = run.synced ? judgeSplit(run.totalMs) : 'no-sync';
    if (judged === 'no-sync') {
      withhold();
      return;
    }
    commit({
      totalMs: run.totalMs,
      flag: run.falseStart ? FALSE_START : judged === 'check' ? CHECK_TIME : null,
      unit: run.earlyMs != null ? 'seconds, gate 1 to gate 2' : undefined,
      splits:
        run.earlyMs != null
          ? [{ label: 'Crossed gate 1 before GO by', ms: run.earlyMs }]
          : [
              ...(run.split1Ms != null ? [{ label: 'GO → Gate 1', ms: run.split1Ms }] : []),
              ...(run.split2Ms != null ? [{ label: 'Gate 1 → Gate 2', ms: run.split2Ms }] : []),
            ],
      raw: {
        engine: 'start-signal',
        startSource: 'buzzer',
        startStyle: run.quick ? 'quick' : 'full',
        timeSource: 'gate',
        falseStart: run.falseStart,
        earlyMs: run.earlyMs,
        split1Ms: run.split1Ms,
        split2Ms: run.split2Ms,
        goUs: run.goUs,
        gate1Us: run.gate1Us,
        finishUs: run.finishUs,
        soundCompMs: run.soundCompMs,
        synced: run.synced,
      },
      finishGateId: run.finishGateId,
      finishUs: run.finishUs,
    });
  }, [v2.lastSignalRun, commit, withhold]);

  // A run started with the gate's button 2, and timed by the gate from the moment it was let go.
  useEffect(() => {
    const run = v2.lastStandaloneRun;
    if (!run || run.button !== 2 || standaloneSavedRef.current === run) return;
    standaloneSavedRef.current = run;
    setDiscarded(false);
    setNote(null);
    const judged = run.synced && run.totalMs > 0 ? judgeSplit(run.splitMs) : 'no-sync';
    if (judged === 'no-sync') {
      withhold();
      return;
    }
    commit({
      totalMs: run.totalMs,
      flag: judged === 'check' ? CHECK_TIME : null,
      splits: [
        { label: 'GO → First gate', ms: run.split1Ms ?? 0 },
        { label: 'Between gates', ms: run.splitMs },
      ],
      raw: {
        engine: 'v2',
        source: 'standalone',
        startSource: 'button',
        timeSource: 'gate',
        split1Ms: run.split1Ms,
        split2Ms: run.splitMs,
        goUs: run.goUs,
        startUs: run.startUs,
        finishUs: run.finishUs,
        startGateId: run.startGateId,
        finishGateId: run.finishGateId,
        synced: run.synced,
      },
      finishGateId: run.finishGateId,
      finishUs: run.finishUs,
      beep: false,
    });
  }, [v2.lastStandaloneRun, commit, withhold]);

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
    setShown(null);
    setNote('Connection lost. Run not timed.');
  }, [v2.droppedRep]);

  useEffect(() => {
    if (v2.signalFailedAt == null) return;
    setLiveMs(0);
    setNote('The start gate did not beep, so the start was cancelled. Check it is on, then try again.');
  }, [v2.signalFailedAt]);

  // The countdown's seconds. Only the first wait has a number: counting down to GO would tell
  // the athlete when it is coming.
  const cue = v2.signalCue;
  const countingTo = cue?.cue === 'none' ? cue.nextAt : null;
  const [clock, setClock] = useState(nowMs);
  useEffect(() => {
    if (countingTo == null) return undefined;
    setClock(nowMs());
    const id = setInterval(() => setClock(nowMs()), 200);
    return () => clearInterval(id);
  }, [countingTo]);

  const help = gateHelp({ link: gate.status, phase: v2.phase, gates: v2.gates });
  const sigWaiting = v2.signalState === 'waiting';
  const sigRunning = v2.signalState === 'running';
  // Tapped, and the sensors are still coming up to speed. Cancel has to work from here on.
  const sigPending = signalMode && v2.armPending;
  const armed = v2.engineState === 'armed' || sigWaiting || sigPending;
  const isRunning = v2.engineState === 'running' || sigRunning;
  const idleNow = v2.engineState === 'idle' && v2.signalState === 'idle' && !sigPending;
  const result = idleNow ? shown : null;
  const noGate = gate.status === 'idle';

  const doArm = useCallback(() => {
    setNote(null);
    setShown(null);
    setDiscarded(false);
    setDbg('');
    setLiveMs(0); // clear the live counter's last frame — no ghost number while armed
    // The next rep is starting, so the previous run settles — kept, not deleted.
    pending.settleForNextRep();
    if (goStyle) v2.startSignal(soundDistanceM * SOUND_MS_PER_M, goStyle, startDelays);
    else v2.arm();
  }, [v2, pending, goStyle, soundDistanceM, startDelays]);

  // Cancel lands on idle with no result, where the timer falls back to liveMs —
  // zero it too, or a cancelled run leaves the same stale frame on screen.
  const doCancel = useCallback(() => {
    setLiveMs(0);
    if (v2.signalState !== 'idle' || sigPending) v2.cancelSignal();
    v2.resetEngine();
  }, [v2, sigPending]);

  const big = result ? fmt(result.ms, 3) : fmt(liveMs, isRunning ? 2 : 3);
  const resultTags = result ? formatTags(result.name, result.drill) : '';

  // The arrangement is TimerFrame's, shared with the coach's Timer so the two
  // cannot drift — this screen had been given the inset and nothing else, and
  // on a Simulator with the engine toggle on it was the Timer being looked at.
  const strips = (
    <>
      {/* One line: set, dot, batteries, menu. Words only when something is wrong. */}
      <SetControl ref={setsRef} />

      {/* Who this run is for + who follows. Tap to jump to anyone. */}
      <UpNextStrip />

      <StartChoice
        reason={noBeepReason}
        quickReason={noQuickReason}
        olderGate={canBeep(1) && startFw < FW_MODE2}
        locked={armed || isRunning}
        hideWaits={short && (armed || isRunning || !!result)}
      />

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

  const hint =
    sigWaiting || sigPending
      ? ''
      : sigRunning
        ? (lostFinishNote(v2.gates, 2) ?? 'Cross the finish gate to stop the clock.')
        : v2.engineState === 'running'
          ? (lostFinishNote(v2.gates, 2) ?? 'Cross the finish gate to stop the clock.')
          : hintFor(noGate ? null : help, v2.phase, devMode);

  const stage = (
    <>
      {armed ? (
        sigWaiting || sigPending ? (
          <Text style={styles.cue}>
            {sigPending
              ? 'Getting the gates ready…'
              : cue?.cue === 'set'
                ? 'Set'
                : cue?.cue === 'marks'
                  ? 'On your marks'
                  : goStyle === 'quick'
                    ? 'Wait for GO'
                    : cue?.full && startDelays.marks.max === 0
                      ? 'Starting…'
                      : `${cue?.full === false ? 'Set' : 'On your marks'} in ${Math.max(1, Math.ceil(((countingTo ?? clock) - clock) / 1000))}`}
          </Text>
        ) : (
          <Text style={styles.phase}>Armed — run through the start gate</Text>
        )
      ) : null}
      {isRunning ? <Text style={sigRunning ? styles.cue : styles.phase}>{sigRunning ? 'GO!' : 'Running…'}</Text> : null}
      <Text style={[styles.timer, readout, result ? styles.timerDone : null, short && result ? styles.timerShort : null]}>{big}</Text>
      <Text style={styles.unit}>{result?.unit ?? 'seconds'}</Text>
      {resultTags ? <Text style={styles.resultTags}>{resultTags}</Text> : null}
      {result?.flag ? <Text style={styles.flag}>{result.flag}</Text> : null}

      {result?.splits.length ? (
        <View style={[styles.splits, short && styles.splitsShort]}>
          {result.splits.map((x) => (
            <Split key={x.label} label={x.label} ms={x.ms} />
          ))}
        </View>
      ) : null}

      {/* The time is on screen once: the big number. A plain run is one time, so there
          is no split row under it. */}
      <RunActions
        runId={result?.runId ?? null}
        share={result ? runShareLine(result.name, result.drill, result.ms, result.flag) : null}
        discarded={discarded && idleNow}
        onDiscard={() => {
          setDiscarded(true);
          setShown(null);
          setLiveMs(0);
        }}
      />

      {hint ? <Text style={[styles.hint, wide && styles.hintWide]}>{hint}</Text> : null}
      {note ? <Text style={styles.noteBad}>{note}</Text> : null}
      {devMode && dbg ? <Text style={styles.dbg}>{dbg}</Text> : null}
    </>
  );

  const controls = (
    <View style={styles.controls}>
      <TodayRuns onOpenHistory={onOpenHistory} />
      {!armed && !isRunning && noGate ? (
        // NEVER a set the coach did not pick: another set may be powered nearby.
        <Btn label="Choose set" onPress={() => setsRef.current?.chooseSet()} disabled={!gate.adapterOn} />
      ) : !armed && !isRunning ? (
        <Btn
          label={result ? 'Run again' : signalMode ? 'Start' : 'Arm gate'}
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

/** What to do next, under the time. Nothing when the button under it already says it. */
function hintFor(help: string | null, phase: string, devMode: boolean): string {
  // The Lab is the recovery tool for a stranded gate, and it is dev-only.
  if (help) return devMode && phase === 'partial' ? `${help} Or use Diagnostics → v2 Lab.` : help;
  return '';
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
  cue: { color: INK, fontSize: 30, fontWeight: '800', marginBottom: 8, textAlign: 'center' },
  flag: { color: CAUTION, fontSize: 16, fontWeight: '700', marginTop: 6 },
  phase: { color: INK, fontSize: 20, fontWeight: '700', marginBottom: 8 },
  timer: { color: '#fff', fontSize: 76, fontWeight: '800', fontVariant: ['tabular-nums'] },
  timerDone: { color: INK },
  timerShort: { fontSize: 56 },
  unit: { color: '#64748b', fontSize: 14, marginTop: -6 },
  splits: { marginTop: 20, width: '70%', alignItems: 'center' },
  splitsShort: { marginTop: 8 },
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
