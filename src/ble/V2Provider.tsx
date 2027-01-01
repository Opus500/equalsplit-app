// First-class v2 timing session (Stage 1 of the cutover). A context so the dev
// Lab now — and the main Timer in Stage 2 — share ONE v2 session/engine/offset
// off the shared GateProvider BLE link. Dormant (no subscription, no commands)
// until `active`, so while v1 remains the default the normal app is untouched.
//
// Automatic bring-up on connect: discover gates (heartbeats) -> provisional
// ASSIGN_IDS (distinct ids) -> GET_STATUS to learn caps -> final ASSIGN_IDS so
// the has_display gate is id 1 (start; swappable) -> CLEAR_QUEUE -> wait both
// time_synced -> PING display offset -> ready. IDs are RAM-only, so this re-runs
// on every (re)connect.

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';

import { useGate } from './GateProvider';
import { Evt } from './constants';
import { Alert } from 'react-native';

import { sendV2Frame } from './bleClient';
import {
  parseV2Frame,
  judgeSplit,
  V2RunEngine,
  StandaloneObserver,
  buildAssignIds,
  buildGetStatus,
  buildPing,
  buildClearQueue,
  buildRunHint,
  buildSetParam,
  PARAM_SET_NUMBER,
  PARAM_RESTORE_DEFAULTS,
  PARAM_BUZZER_ENABLE,
  StartSignalEngine,
  buildArm,
  buildBeep,
  buildFinishAt,
  buildTryBeep,
  buildStartSignal,
  buildCarriedWhole,
  buildFullStart,
  buildStartBeeps,
  buildCarried,
  buildPreview,
  type DistReading,
  type GateHw,
  type SignalRun,
  type SignalCue,
  type SignalState,
  PARAM_THRESHOLD_CM,
  type V2Frame,
  type V2Run,
  type StandaloneRun,
} from './v2';
import {
  DrillEngine,
  DRILL_L_DRILL,
  type DrillConfig,
  type DrillRun,
  type DrillState,
} from './drills';
import {
  RepeatEngine,
  RestRepEngine,
  REPEAT_CONTINUOUS,
  REPEAT_REST,
  type RepeatConfig,
  type RepInterval,
  type RepSet,
  type RepeatDiag,
  type RepeatState,
  type RestRep,
  type RestRepState,
  emptyDiag,
} from './repeats';
import {
  BATTERY_NOT_SENSED,
  GATE_ID_ALL,
  BeepPattern,
  CAP2_BEEP_CONFIG,
  CAP2_BUZZER,
  GI_BUZZER_ON,
  GI_LOW_BATT,
  GI_SA_ACTIVE,
  FW_MODE2,
  FW_START_BEEPS,
} from './v2constants';
import { runBringUp as bringUpSession } from './bringup';
import { GateBeeps } from './gateBeeps';
import {
  BEEP_EVENTS, PARAM_BEEP_BASE, beepCountOf, packSound, sameSound, type BeepSound,
} from './beepSettings';
import { pickWait, startSteps, type GoStyle, type StartDelays, type StartStep } from './startPlan';
import { SENSOR_WAIT_MS, sensorMessage, slowGates, unprovenGates, waitForSensors } from './sensorGate';
import { SessionWatch } from './sessionWatch';
import { gatesTooOld, OLD_MAX_SET, wholeSet } from './sets';
import { buildAnchor, gateUsToPhoneMs, type ClockAnchor, type PingSample } from './clockSync';
import { saveRun } from '../db/database';
import type { LastResult } from './events';

const perfNow = () =>
  typeof globalThis.performance?.now === 'function' ? globalThis.performance.now() : Date.now();
const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

const START_ID = 1;
const FINISH_ID = 2;

function macStrToBytes(mac: string): Uint8Array {
  return Uint8Array.from(mac.split(':').map((h) => parseInt(h, 16)));
}

// 'partial' = connected with FEWER than two live gates — a legitimate state
// (single-gate recovery, or waiting for the second gate to power on), NOT an
// error. Bring-up re-runs automatically when another gate appears.
export type V2Phase = 'idle' | 'discovering' | 'assigning' | 'syncing' | 'ready' | 'partial' | 'error';

export type GateView = {
  id: number | null;
  mac: string;
  role: 'start' | 'finish' | null;
  hasDisplay: boolean;
  timeSynced: boolean;
  thresholdCm: number;
  /** g1+: active radio set; 0 = f2 firmware without sets. */
  setNumber: number;
  /** g1+: a persisted set change awaits a power cycle. */
  rebootPending: boolean;
  /** was part of the session and has gone silent (switched off, flat, out of range) */
  lost: boolean;
};

export type Comparison = {
  id: string;
  atMs: number;
  v1Ms: number;
  v2Ms: number;
  deltaMs: number;
  synced: boolean;
};

type StatusView = {
  gateId: number;
  /** perfNow() when this status arrived — so a read-back can be told apart from
   *  a status that was already sitting here before a write. */
  receivedAt: number;
  thresholdCm: number;
  queueDepth: number;
  fwVer: number;
  timeSynced: boolean;
  hasDisplay: boolean;
  hasButtons: boolean;
  buzzerWired: boolean;
  setNumber: number;
  rebootPending: boolean;
};

/** The countdown: what has been heard, and when the next beep is due (perfNow), if known.
 *  full = false on older v3 firmware, which has no "on your marks". */
export type SignalCueView = { cue: SignalCue; nextAt: number | null; full: boolean };

/** A rep that was armed or running when the phone lost its gate. */
export type DroppedRep = { kind: 'timer' | 'drill'; at: number };

export type V2ContextValue = {
  active: boolean;
  // Ref-counted activation: each consumer (Timer, Lab) retains on mount and
  // releases on unmount. The session is dormant (no subscription, no commands)
  // while the count is 0, so v1-default users are untouched.
  retain: () => void;
  release: () => void;
  phase: V2Phase;
  connected: boolean;
  ready: boolean;
  gates: GateView[];
  swapRoles: boolean;
  setSwapRoles: (b: boolean) => void;
  engineState: string;
  running: { startUs: number; startAtMs: number } | null;
  lastRun: V2Run | null;
  comparisons: Comparison[];
  ping: { rttMs: number; offsetMs: number } | null;
  log: string[];
  bringUp: () => Promise<void>;
  /** Set when a disconnect ended a rep, so the screen can say so. The rep is gone
   *  either way; without this it simply vanished. */
  droppedRep: DroppedRep | null;
  arm: () => Promise<void>;
  armCompare: () => Promise<void>;
  resetEngine: () => void;
  clearComparisons: () => void;
  gateToPhoneMs: (gateUs: number) => number | null;
  // Drills (app-owned parameterized engine; firmware untouched). setDrill keeps
  // the engine's config current (so start-beam tracking uses the right gates)
  // BEFORE arming; armDrill arms with the given config; cancelDrill resets.
  drillState: DrillState;
  drillRunning: { startUs: number; startAtMs: number } | null;
  drillProgress: { counted: number; countN: number } | null;
  lastDrillRun: DrillRun | null;
  setDrill: (config: DrillConfig) => void;
  armDrill: (config: DrillConfig) => void;
  cancelDrill: () => void;
  // Rep sets (single-gate interval timing, src/ble/repeats.ts). Both gates stay
  // paired as normal; the engine simply ignores every frame from the gate it is
  // not timing, so this needs no partial bring-up and no set-splitting.
  repeatState: RepeatState;
  /** intervals collected SO FAR — nothing is stored until endRepeat(). */
  repeatIntervals: RepInterval[];
  /** the finished set, awaiting review-and-save on the screen. */
  lastRepSet: RepSet | null;
  /** targetLaps is a TARGET, never a terminal condition — see repeats.ts. */
  armRepeat: (config: RepeatConfig, targetLaps?: number | null) => void;
  // Repeats with rest: each rep is its OWN run, so there is no set to end and
  // nothing to review. Tap to arm, the crossing closes it, the screen saves it.
  restState: RestRepState;
  /** the rep just closed, awaiting save on the screen */
  lastRestRep: RestRep | null;
  armRestRep: (config: RepeatConfig) => void;
  cancelRestRep: () => void;
  clearLastRestRep: () => void;
  /** Explicit end — never a timeout. One gate cannot tell finishing a lap from
   *  walking back through the beam, so the coach says when the set is over. */
  endRepeat: () => void;
  cancelRepeat: () => void;
  /** Frame accounting for the Debug screen: tells 'nothing arriving' from
   *  'arriving and being rejected', and names which rejection. */
  repeatDiag: RepeatDiag;
  clearLastRepSet: () => void;
  /** The last run started with a gate's own button. Already saved by the provider. */
  lastStandaloneRun: StandaloneRun | null;
  /** g1 sets (SETS-G1 §4): persist SET_NUMBER on both gates, confirm via
   *  STATUS_REPLY reboot_pending, then instruct a power-cycle. In RECOVERY
   *  (single gate, no ready session) it acks against however many gates reply. */
  changeSet: (n: number) => Promise<void>;
  /** Recovery: RESTORE_DEFAULTS on all reachable gates (Set 1 on next boot). */
  restoreDefaults: () => Promise<void>;
  /** g2 firmware's hardware facts per gate id. A gate with older firmware has no
   *  entry, and nothing that depends on one is rendered for it. */
  hw: Record<number, GateHw>;
  /** A rep has been started and is waiting for the gates' sensors to confirm
   *  250 Hz (g2 power saving) before its engine arms. Usually a fraction of a
   *  second; shown in the gate header so a tap that seems to do nothing says why. */
  armPending: boolean;
  /** Start-signal run (rev 3 start gate): "set", random wait, "go". */
  signalState: SignalState;
  lastSignalRun: SignalRun | null;
  /** Starts the countdown: "on your marks", "set", go, all from the start gate. */
  startSignal: (soundCompMs: number, style: GoStyle, delays: StartDelays) => void;
  /** Where the countdown is, for the words on screen. null when none is running. */
  signalCue: SignalCueView | null;
  /** When the last start failed because its beeps never came. */
  signalFailedAt: number | null;
  cancelSignal: () => void;
  /** The run is SAVED: the finish beep on both gates, about a second after the crossing
   *  (rev 3; obeys the gate's buzzer setting; silent if a new rep has begun). finishUs is
   *  the crossing in the gates' shared clock. */
  finishBeep: (finishGateId: number, finishUs: number) => void;
  /** The run was discarded: drop its beep if the gate has not played it yet. */
  cancelFinishBeep: () => void;
  /** Feedback beeps on/off on every gate, persisted on the gate. */
  setBuzzerEnabled: (on: boolean) => Promise<void>;
  /** Gates whose sounds can be set (b8, rev 3), and what each last said it plays. */
  beepGateIds: number[];
  beepSounds: Record<number, Record<number, BeepSound>>;
  requestBeepSounds: () => void;
  /** Save one sound on every such gate. Resolves to the ids that did NOT confirm it. */
  setBeepSound: (event: number, sound: BeepSound) => Promise<number[]>;
  /** Play a sound on every such gate without saving it. */
  testBeep: (event: number, sound: BeepSound) => void;
  /** Set one gate's detection distance (cm) and confirm it by reading the gate's
   *  status back. Saved on the gate (SET_PARAM 0x0003, persist), so it survives a
   *  restart. Works on a3 firmware as well as later builds, and on the gate the
   *  phone is not connected to (the bridge relays targeted commands). */
  setDetectionDistance: (gateId: number, cm: number) => Promise<'confirmed' | 'mismatch' | 'no-reply'>;
  /** Live distance per gate id while a preview runs (g2, CAP2_RANGE_PREVIEW). */
  preview: Record<number, DistReading & { at: number }>;
  /** A screen showing the preview calls this while it is visible. Stopped on
   *  false, disconnect, and whenever a rep is armed; the gate also stops on its
   *  own 5 s after the last refresh. */
  setPreviewWanted: (on: boolean) => void;
};

const V2Context = createContext<V2ContextValue | null>(null);

export function V2Provider({ children }: { children: ReactNode }) {
  const gate = useGate();
  const engineRef = useRef(new V2RunEngine(START_ID, FINISH_ID));
  const drillRef = useRef(new DrillEngine(DRILL_L_DRILL));
  const repeatRef = useRef(new RepeatEngine(REPEAT_CONTINUOUS));
  const restRef = useRef(new RestRepEngine(REPEAT_REST));
  const observerRef = useRef(new StandaloneObserver());
  const signalRef = useRef(new StartSignalEngine(START_ID, FINISH_ID));

  const [activeCount, setActiveCount] = useState(0);
  const active = activeCount > 0;
  const retain = useCallback(() => setActiveCount((c) => c + 1), []);
  const release = useCallback(() => setActiveCount((c) => Math.max(0, c - 1)), []);
  const [phase, setPhase] = useState<V2Phase>('idle');
  const [swapRoles, setSwapRoles] = useState(false);
  const [engineState, setEngineState] = useState<string>(engineRef.current.state);
  const [lastRun, setLastRun] = useState<V2Run | null>(null);
  const [comparisons, setComparisons] = useState<Comparison[]>([]);
  const [ping, setPing] = useState<{ rttMs: number; offsetMs: number } | null>(null);
  const [log, setLog] = useState<string[]>([]);
  const [gates, setGates] = useState<GateView[]>([]);
  const [running, setRunning] = useState<{ startUs: number; startAtMs: number } | null>(null);
  const [drillState, setDrillState] = useState<DrillState>('idle');
  const [drillRunning, setDrillRunning] = useState<{ startUs: number; startAtMs: number } | null>(
    null,
  );
  const [drillProgress, setDrillProgress] = useState<{ counted: number; countN: number } | null>(
    null,
  );
  const [lastDrillRun, setLastDrillRun] = useState<DrillRun | null>(null);
  const [lastStandaloneRun, setLastStandaloneRun] = useState<StandaloneRun | null>(null);
  const [repeatState, setRepeatState] = useState<RepeatState>('idle');
  const [repeatIntervals, setRepeatIntervals] = useState<RepInterval[]>([]);
  const [lastRepSet, setLastRepSet] = useState<RepSet | null>(null);
  const [repeatDiag, setRepeatDiag] = useState<RepeatDiag>(emptyDiag());
  const [restState, setRestState] = useState<RestRepState>('idle');
  const [lastRestRep, setLastRestRep] = useState<RestRep | null>(null);
  const [hw, setHw] = useState<Record<number, GateHw>>({});
  const [beepSounds, setBeepSounds] = useState<Record<number, Record<number, BeepSound>>>({});
  // The same, with when it was heard, for the read-back in setBeepSound.
  const beepWriteRef = useRef<Record<number, number>>({}); // latest write per event
  const beepHeardRef = useRef<Record<string, { sound: BeepSound; at: number }>>({});
  const hwRef = useRef(hw);
  hwRef.current = hw;
  const [signalState, setSignalState] = useState<SignalState>('idle');
  const [lastSignalRun, setLastSignalRun] = useState<SignalRun | null>(null);
  const [signalCue, setSignalCue] = useState<SignalCueView | null>(null);
  const [signalFailedAt, setSignalFailedAt] = useState<number | null>(null);
  const signalPlanRef = useRef<StartStep[]>([]);
  const signalTimers = useRef<ReturnType<typeof setTimeout>[]>([]); // the older start's wait, and the copies
  const signalWatch = useRef<ReturnType<typeof setTimeout> | null>(null);
  const signalSeq = useRef(Math.floor(Math.random() * 256)); // random, so an app restart never repeats one
  // When each g2 gate last reported on itself (perfNow), keyed by gate id.
  const hwHeardRef = useRef<Record<number, number>>({});
  const dropRestRepRef = useRef<(gateId: number) => boolean>(() => false);
  // Defined further down, and called from the event stream above them.
  const endCountdownRef = useRef<() => void>(() => {});
  const callOffSignalRef = useRef<() => void>(() => {});
  const beepHeardNowRef = useRef<(cue: SignalCue) => void>(() => {});
  const [armPending, setArmPending] = useState(false);
  const armPendingRef = useRef(armPending);
  armPendingRef.current = armPending;
  const [preview, setPreview] = useState<Record<number, DistReading & { at: number }>>({});
  const [previewWanted, setPreviewWanted] = useState(false);
  const [droppedRep, setDroppedRep] = useState<DroppedRep | null>(null);

  // Live mirrors (refs) so the async bring-up reads current values, not stale.
  const discoveredRef = useRef<Record<string, number>>({}); // mac -> lastSeenMs
  const hbSetRef = useRef<Record<string, number | null>>({}); // mac -> heartbeat set tag (g1-a2+)
  const hbMaxRef = useRef<Record<string, number>>({}); // mac -> highest set it accepts
  const statusesRef = useRef<Record<number, StatusView>>({}); // gate_id -> status
  const idToMacRef = useRef<Record<number, string>>({}); // our assignment map
  const anchorRef = useRef<ClockAnchor | null>(null);
  const swapRef = useRef(swapRoles);
  swapRef.current = swapRoles;
  const gateRef = useRef(gate);
  gateRef.current = gate;

  // Pairing (v2 run <-> v1 LastResult) + PING waiters + event de-dupe.
  const pendingV2 = useRef<{ splitMs: number; synced: boolean; atMs: number; token: number } | null>(
    null,
  );
  const runToken = useRef(0);
  const lastPairedRunIndex = useRef(-1);
  const expectV1Ref = useRef(false); // pair against v1 LastResult? (Lab comparison only)
  const cmpSeq = useRef(0);
  const pingWaiters = useRef<Map<number, (r: { gateMicros: number; atMs: number }) => void>>(
    new Map(),
  );
  const pingCounter = useRef(1);
  const recentKeys = useRef<Set<string>>(new Set());
  const recentKeyOrder = useRef<string[]>([]);

  /** Goes up when a connection ends. A bring-up belongs to ONE connection; when this
   *  moves on, whatever that bring-up is still waiting for no longer matters. */
  const connGen = useRef(0);
  /** the connGen whose bring-up is running, or null */
  const bringUpInFlight = useRef<number | null>(null);
  const watchRef = useRef(new SessionWatch());
  const broughtUpForConn = useRef(false);

  const pushLog = useCallback((msg: string) => {
    const t = new Date().toLocaleTimeString();
    setLog((prev) => [`${t}  ${msg}`, ...prev].slice(0, 200));
  }, []);

  // The set a status is about, whole. A gate without an id yet has no MAC here; every
  // heartbeat the bridge passes on is from its own set, so any of them will do.
  const statusSet = useCallback((s: StatusView): number => {
    const hb = hbSetRef.current;
    return wholeSet(s.setNumber, hb[idToMacRef.current[s.gateId]] ?? Object.values(hb)[0]);
  }, []);

  const rebuildGates = useCallback(() => {
    const byId = idToMacRef.current;
    const st = statusesRef.current;
    const out: GateView[] = [];
    const seen = new Set<string>();
    for (const idStr of Object.keys(byId)) {
      const id = Number(idStr);
      const mac = byId[id];
      seen.add(mac);
      const s = st[id];
      out.push({
        id,
        mac,
        role: id === START_ID ? 'start' : id === FINISH_ID ? 'finish' : null,
        hasDisplay: s?.hasDisplay ?? false,
        timeSynced: s?.timeSynced ?? false,
        thresholdCm: s?.thresholdCm ?? 0,
        setNumber: s ? statusSet(s) : hbSetRef.current[mac] ?? 0,
        rebootPending: s?.rebootPending ?? false,
        lost: watchRef.current.lostIds().includes(id),
      });
    }
    // Any discovered-but-unassigned gates (pre-bring-up / recovery). The set
    // comes from the heartbeat tag, so a stranded gate's set shows immediately.
    for (const mac of Object.keys(discoveredRef.current)) {
      if (seen.has(mac)) continue;
      out.push({
        id: null, mac, role: null, hasDisplay: false, timeSynced: false,
        thresholdCm: 0, setNumber: hbSetRef.current[mac] ?? 0, rebootPending: false,
        lost: false,
      });
    }
    out.sort((a, b) => (a.id ?? 99) - (b.id ?? 99));
    setGates(out);
  }, [statusSet]);

  // ---- event stream (only while active) --------------------------------
  useEffect(() => {
    if (!active) return undefined;
    const engine = engineRef.current;

    const emitComparison = (v1Ms: number, v2: { splitMs: number; synced: boolean }, atMs: number) => {
      cmpSeq.current += 1;
      const c: Comparison = {
        id: `${cmpSeq.current}`,
        atMs,
        v1Ms,
        v2Ms: v2.splitMs,
        deltaMs: v2.splitMs - v1Ms,
        synced: v2.synced,
      };
      setComparisons((prev) => [c, ...prev].slice(0, 50));
    };

    const pairV1 = (v1Ms: number, atMs: number, source: string): boolean => {
      const v2 = pendingV2.current;
      if (!v2) return false;
      if (Math.abs(atMs - v2.atMs) > 5000) return false;
      pendingV2.current = null;
      emitComparison(v1Ms, v2, Math.max(atMs, v2.atMs));
      pushLog(`paired via ${source}`);
      return true;
    };

    const pairViaLastResult = async (token: number, attempt: number) => {
      const cur = pendingV2.current;
      if (!cur || cur.token !== token) return;
      let lr: LastResult | null = null;
      try {
        lr = await gateRef.current.readLastResultNow();
      } catch {
        /* retry below */
      }
      if (!pendingV2.current || pendingV2.current.token !== token) return;
      if (lr && lr.runIndex !== lastPairedRunIndex.current) {
        lastPairedRunIndex.current = lr.runIndex;
        pairV1(lr.totalMs, perfNow(), `LastResult run#${lr.runIndex}`);
        return;
      }
      if (attempt < 4) setTimeout(() => pairViaLastResult(token, attempt + 1), 400);
    };

    engine.onStart = (startUs, startAtMs) => {
      setRunning({ startUs, startAtMs });
      setEngineState(engine.state);
    };

    engine.onRun = (run) => {
      setRunning(null);
      setLastRun(run);
      setEngineState(engine.state);
      // NO disarm hint here: the gate's mirror is in RESULT showing the split —
      // the readout for whoever is at the finish gate. Firmware auto-clears a
      // mirror result after ~4s; arm() clears any leftover before the next rep.
      pushLog(`v2 run split=${run.splitMs}ms${run.synced ? '' : ' (unsynced — withheld)'}`);
      if (!expectV1Ref.current) return; // Timer path: no v1 comparison
      runToken.current += 1;
      const token = runToken.current;
      pendingV2.current = { splitMs: run.splitMs, synced: run.synced, atMs: run.finishAtMs, token };
      setTimeout(() => pairViaLastResult(token, 0), 450);
    };

    // Drills (app-owned parameterized engine) — same event stream, own state.
    const drill = drillRef.current;
    drill.onStart = (startUs, startAtMs) => {
      setDrillRunning({ startUs, startAtMs });
      setDrillProgress({ counted: 0, countN: drill.config.countN });
      setDrillState(drill.state);
    };
    drill.onCount = (counted, countN) => setDrillProgress({ counted, countN });
    drill.onRun = (run) => {
      setDrillRunning(null);
      setLastDrillRun(run);
      setDrillState(drill.state);
      pushLog(`drill ${run.label}: ${run.splitMs}ms${run.synced ? '' : ' (unsynced — withheld)'}`);
    };

    // Rep sets — single gate, open-ended, ended by a button not a frame.
    const repeat = repeatRef.current;
    const rest = restRef.current;
    rest.onOpen = () => setRestState(rest.state);
    rest.onRep = (rep) => {
      if (dropRestRepRef.current(rep.gateId)) {
        setRestState(rest.state);
        return;
      }
      setLastRestRep(rep);
      setRestState(rest.state);
      pushLog(`rest rep: ${rep.ms}ms (hand-started)`);
    };
    repeat.onOpen = () => setRepeatState(repeat.state);
    repeat.onInterval = (interval, count) => pushLog(`lap ${count}: ${interval.ms}ms`);

    // Runs started with a gate's own button: always saved, while the phone is connected.
    const observer = observerRef.current;
    observer.onRun = (run) => {
      setLastStandaloneRun(run);
      // Button 2 is the coach timing whoever is up, so the Timer saves it, with the athlete and
      // drill it is showing (TimerScreen). Button 1 stays here.
      if (run.button === 2) return;
      if (!run.synced) {
        pushLog(`standalone run withheld (gates not synced)`);
        return;
      }
      const judged = judgeSplit(run.splitMs);
      if (judged === 'no-sync') {
        pushLog(`standalone ${run.splitMs}ms: a gate restarted mid-run, no true time`);
        return;
      }
      // Saved centrally (not per-screen): a B1 run can happen on any tab. Mode 1,
      // no tags; rawJson marks the source so it's distinguishable in History.
      //
      // Deliberately UNASSIGNED, and deliberately does NOT advance the queue:
      // nobody was driving the phone during a B1 run, so the current athlete may
      // be twenty minutes stale. A plausible wrong name is worse than a blank —
      // a blank prompts a fix in History, a wrong name never gets questioned.
      pushLog(`standalone run: ${run.splitMs}ms (gate ${run.startGateId}→${run.finishGateId})`);
      saveRun({
        mode: 1,
        totalMs: Math.max(0, run.splitMs),
        split1Ms: 0,
        split2Ms: 0,
        status: judged === 'ok' ? 'valid' : 'suspect',
        rawJson: JSON.stringify({
          engine: 'v2',
          source: 'standalone',
          startGateId: run.startGateId,
          finishGateId: run.finishGateId,
          startUs: run.startUs,
          finishUs: run.finishUs,
          splitMs: run.splitMs,
          synced: run.synced,
        }),
        drillType: 'Standalone',
      }).catch((e) => pushLog(`standalone save failed: ${String(e)}`));
    };

    const off = gate.subscribe((raw, parsed, atMs) => {
      if (expectV1Ref.current && parsed && parsed.type === Evt.Finish) {
        pairV1(parsed.totalMs, atMs, 'FINISH');
      }
      const f: V2Frame | null = parseV2Frame(raw);
      if (!f) return;
      if (f.kind === 'beam' || f.kind === 'buzzer' || f.kind === 'button') {
        const key = `${f.kind}:${f.gateId}:${f.micros}`;
        if (recentKeys.current.has(key)) return;
        recentKeys.current.add(key);
        recentKeyOrder.current.push(key);
        if (recentKeyOrder.current.length > 128) {
          const old = recentKeyOrder.current.shift();
          if (old) recentKeys.current.delete(old);
        }
      }
      if ('gateId' in f && f.gateId) watchRef.current.heardId(f.gateId, atMs);
      switch (f.kind) {
        case 'heartbeat':
          watchRef.current.heartbeat(f.mac, atMs);
          if (discoveredRef.current[f.mac] === undefined) pushLog(`discovered ${f.mac}`);
          discoveredRef.current[f.mac] = atMs;
          hbSetRef.current[f.mac] = f.setNumber; // g1-a2 heartbeats claim their set
          hbMaxRef.current[f.mac] = f.maxSet;
          rebuildGates();
          break;
        case 'status': {
          const synced = f.caps.timeSynced && watchRef.current.trustsClocks(atMs);
          statusesRef.current[f.gateId] = {
            gateId: f.gateId,
            receivedAt: atMs,
            thresholdCm: f.thresholdCm,
            queueDepth: f.queueDepth,
            fwVer: f.fwVer,
            timeSynced: synced,
            hasDisplay: f.caps.hasDisplay,
            hasButtons: f.caps.hasButtons,
            buzzerWired: f.caps.buzzerWired,
            setNumber: f.caps.setNumber,
            rebootPending: f.caps.rebootPending,
          };
          engine.setSynced(f.gateId, synced);
          drill.setSynced(f.gateId, synced);
          observer.setSynced(f.gateId, synced);
          signalRef.current.setSynced(f.gateId, synced);
          // g2 tail: only then does the gate have hardware facts to show. The
          // battery here is the reserved byte [4]; GATE_INFO refreshes it.
          if (f.ext && f.gateId) {
            const ext = f.ext;
            hwHeardRef.current[f.gateId] = perfNow();
            setHw((prev) => ({
              ...prev,
              [f.gateId]: {
                hwRev: ext.hwRev,
                caps2: ext.caps2,
                batteryPct: f.batteryPct === BATTERY_NOT_SENSED ? null : Math.min(100, f.batteryPct),
                batteryMv: prev[f.gateId]?.batteryMv ?? null,
                lowBattery: (ext.flags & GI_LOW_BATT) !== 0,
                flags: ext.flags,
                fwVer: f.fwVer,
                // The status tail has no flags2: keep what GATE_INFO last said.
                blocked: prev[f.gateId]?.blocked ?? false,
                timing: prev[f.gateId]?.timing ?? false,
              },
            }));
          }
          rebuildGates();
          break;
        }
        case 'gateInfo':
          if (f.gateId) {
            hwHeardRef.current[f.gateId] = perfNow();
            observer.gateSays(f.gateId, (f.hw.flags & GI_SA_ACTIVE) !== 0, atMs);
            setHw((prev) => ({ ...prev, [f.gateId]: f.hw }));
            if (f.beep) {
              const { event, sound } = f.beep;
              beepHeardRef.current[`${f.gateId}:${event}`] = { sound, at: perfNow() };
              setBeepSounds((prev) =>
                sameSound(prev[f.gateId]?.[event], sound)
                  ? prev
                  : { ...prev, [f.gateId]: { ...prev[f.gateId], [event]: sound } },
              );
            }
          }
          break;
        case 'dist':
          if (f.gateId) {
            const { kind: _k, ...r } = f;
            setPreview((prev) => ({ ...prev, [f.gateId]: { ...r, at: Date.now() } }));
          }
          break;
        case 'buzzer': {
          const before = signalRef.current.cue;
          const run = signalRef.current.ingest(f);
          if (signalRef.current.cue !== before) beepHeardNowRef.current(signalRef.current.cue);
          if (signalRef.current.state !== 'waiting') endCountdownRef.current();
          setSignalState(signalRef.current.state);
          if (run) setLastSignalRun(run);
          break;
        }
        case 'pingReply': {
          const w = pingWaiters.current.get(f.appMicros);
          if (w) {
            pingWaiters.current.delete(f.appMicros);
            w({ gateMicros: f.gateMicros, atMs });
          }
          break;
        }
        case 'beam':
          if (f.edge === 'break') {
            engine.onBeamBreak(f.gateId, f.micros, atMs);
            setEngineState(engine.state);
          }
          if (signalRef.current.state !== 'idle') { // before go too: that is how a false start shows
            const run = signalRef.current.ingest(f);
            setSignalState(signalRef.current.state);
            if (run) setLastSignalRun(run);
          }
          // Drills need BOTH edges (start on a CLEAR); the observer ignores clears.
          drill.ingest(f, atMs);
          setDrillState(drill.state);
          // Rep sets: only BREAKs on the timed gate matter, so gate 2 crossings
          // fall through untouched even though it is connected and advertising.
          if (repeat.ingest(f, atMs)) setRepeatIntervals([...repeat.intervals]);
          setRepeatState(repeat.state);
          // Only one of the two is ever armed, so whichever is live owns the tally.
          rest.ingest(f, atMs);
          setRestState(rest.state);
          setRepeatDiag({ ...(rest.state !== 'idle' || rest.diag.beam > repeat.diag.beam ? rest.diag : repeat.diag) });
          // The gate ignores a crossing while it shows STARTING, so the observer must too.
          // From fw_ver 5 the gate says when it stops being armed, so there is nothing to infer.
          if (observer.exact || observer.state !== 'armed' || !slowGates(hwRef.current).length) {
            observer.onBeam(f.edge, f.gateId, f.micros, atMs);
          }
          break;
        case 'button':
          // A gate button was pressed. A run the app is driving comes first.
          if (
            engine.state === 'idle' &&
            drill.state === 'idle' &&
            repeat.state === 'idle' &&
            rest.state === 'idle' &&
            signalRef.current.state === 'idle' &&
            (hwRef.current[f.gateId]?.fwVer ?? 0) < FW_MODE2 // the rest say what the press did
          ) {
            observer.press(f.gateId, atMs);
          }
          break;
        case 'gateRun':
          if (
            f.says === 'stopped' ||
            (engine.state === 'idle' &&
              drill.state === 'idle' &&
              repeat.state === 'idle' &&
              rest.state === 'idle' &&
              signalRef.current.state === 'idle')
          ) {
            observer.gateRun(f.gateId, f.says, f.micros, atMs);
          }
          break;
        default:
          break;
      }
    });
    return off;
  }, [active, gate.subscribe, pushLog, rebuildGates]);

  // ---- low-level helpers ------------------------------------------------
  const sendFrame = useCallback(async (bytes: Uint8Array) => {
    const d = gateRef.current.device;
    if (!d) throw new Error('not connected');
    await sendV2Frame(d, bytes);
  }, []);

  const waitFor = useCallback(
    async (pred: () => boolean, timeoutMs: number, pollMs = 120): Promise<boolean> => {
      const deadline = perfNow() + timeoutMs;
      while (perfNow() < deadline) {
        if (pred()) return true;
        await delay(pollMs);
      }
      return pred();
    },
    [],
  );

  const assign = useCallback(
    async (map: Record<number, string>) => {
      idToMacRef.current = { ...map };
      const entries = Object.keys(map).map((idStr) => ({
        mac: macStrToBytes(map[Number(idStr)]),
        id: Number(idStr),
      }));
      // ESP-NOW is unacked; send twice.
      await sendFrame(buildAssignIds(entries));
      await delay(150);
      await sendFrame(buildAssignIds(entries));
      watchRef.current.begin(map, perfNow());
      rebuildGates();
    },
    [sendFrame, rebuildGates],
  );

  const requestStatus = useCallback(async () => {
    await sendFrame(buildGetStatus(GATE_ID_ALL));
  }, [sendFrame]);

  const pingSync = useCallback(async () => {
    const d = gateRef.current.device;
    if (!d) return;
    const samples: PingSample[] = [];
    for (let i = 0; i < 6; i++) {
      const appMicros = pingCounter.current++ >>> 0;
      const tSend = perfNow();
      const got = await new Promise<{ gateMicros: number; atMs: number } | null>((resolve) => {
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const finish = (v: { gateMicros: number; atMs: number } | null) => {
          if (settled) return;
          settled = true;
          pingWaiters.current.delete(appMicros);
          if (timer) clearTimeout(timer);
          resolve(v);
        };
        pingWaiters.current.set(appMicros, (r) => finish(r));
        timer = setTimeout(() => finish(null), 400);
        sendV2Frame(d, buildPing(appMicros)).catch(() => finish(null));
      });
      if (got) {
        const rttMs = got.atMs - tSend;
        samples.push({ rttMs, gateUs: got.gateMicros, midPhoneMs: tSend + rttMs / 2 });
      }
      await delay(30);
    }
    const res = buildAnchor(samples);
    if (res) {
      anchorRef.current = res.anchor;
      setPing({ rttMs: res.minRttMs, offsetMs: res.anchor.g0Us / 1000 - res.anchor.p0Ms });
      pushLog(`ping minRtt=${res.minRttMs.toFixed(1)}ms (${samples.length} reply)`);
    } else {
      pushLog('ping: no replies');
    }
  }, [pushLog]);

  // Only gates HEARD RECENTLY count. Heartbeats arrive every 1-5s, so a gate
  // silent >12s is stale — without this, a gate discovered once and then powered
  // off still "exists" and bring-up can assign an id to a corpse (or, with 3+
  // gates ever seen, pick a dead one over a live one by MAC order).
  const liveMacs = useCallback(() => {
    const now = perfNow();
    return Object.keys(discoveredRef.current).filter((m) => now - discoveredRef.current[m] < 12000);
  }, []);

  // ---- automatic bring-up ----------------------------------------------
  // The steps live in ./bringup, where they run against fake gates in a test.
  const runBringUp = useCallback(async () => {
    const gen = connGen.current;
    if (bringUpInFlight.current === gen) return; // this connection's is running
    if (!gateRef.current.device) return;
    bringUpInFlight.current = gen;
    try {
      idToMacRef.current = {};
      setHw({}); // ids are about to be dealt again, perhaps to other gates
      setBeepSounds({});
      beepHeardRef.current = {};
      hwHeardRef.current = {};
      watchRef.current.stop();
      await bringUpSession({
        alive: () => connGen.current === gen && gateRef.current.device != null,
        liveMacs,
        status: (id) => statusesRef.current[id],
        clearStatuses: () => {
          statusesRef.current = {};
        },
        assign,
        requestStatus,
        clearQueue: () => sendFrame(buildClearQueue(GATE_ID_ALL)),
        pingSync,
        setPhase,
        log: pushLog,
        swapRoles: () => swapRef.current,
        now: perfNow,
        delay,
      });
    } finally {
      if (bringUpInFlight.current === gen) bringUpInFlight.current = null;
      if (connGen.current === gen) rebuildGates();
    }
  }, [assign, requestStatus, sendFrame, pingSync, pushLog, rebuildGates, liveMacs]);

  // Auto bring-up once per connection while active; FULL reset on disconnect —
  // every latch cleared (discovery, sets, statuses, ids, clock anchor, engine),
  // so a reconnect rebuilds from live truth instead of stale state.
  const connected = gate.status === 'connected';
  const connectedRef = useRef(connected);
  connectedRef.current = connected;
  useEffect(() => {
    if (!active || !connected) {
      if (!connected) {
        broughtUpForConn.current = false;
        connGen.current += 1; // any bring-up still running is for a link that is gone
        watchRef.current.stop();
        // A start still waiting on the sensors must not arm an engine on a dead link.
        const waiting = armPendingRef.current;
        armTokenRef.current += 1;
        setArmPending(false);
        const cut: DroppedRep['kind'] | null =
          engineRef.current.state !== 'idle' || signalRef.current.state !== 'idle' || waiting ? 'timer' : drillRef.current.state !== 'idle' ? 'drill' : null;
        if (cut) setDroppedRep({ kind: cut, at: Date.now() });
        discoveredRef.current = {};
        hbSetRef.current = {};
        hbMaxRef.current = {};
        statusesRef.current = {};
        idToMacRef.current = {};
        anchorRef.current = null;
        setPing(null);
        setGates([]);
        engineRef.current.reset();
        setEngineState(engineRef.current.state);
        setRunning(null);
        // Drill + standalone engines reset on disconnect too (no latched state
        // survives a link loss); last results are kept for display, like Mode 1.
        drillRef.current.reset();
        observerRef.current.forget();
        setDrillState('idle');
        setDrillRunning(null);
        setDrillProgress(null);
        endCountdownRef.current();
        signalRef.current.reset();
        setSignalState('idle');
        setHw({});
        setBeepSounds({});
        beepHeardRef.current = {};
        hwHeardRef.current = {};
        armSentRef.current = null;
        setPhase('idle');
      }
      return;
    }
    if (broughtUpForConn.current) return;
    broughtUpForConn.current = true;
    runBringUp();
  }, [active, connected, runBringUp]);

  // Re-assembly: whenever discovery changes (gates list rebuilds on every
  // heartbeat) and we're sitting in 'partial'/'error' with two live gates now
  // visible, re-run bring-up. Kills the order-dependence: power gates in any
  // order, connect whenever — the session assembles itself when possible.
  useEffect(() => {
    if (!active || !connected) return;
    if (phase !== 'partial' && phase !== 'error') return;
    if (bringUpInFlight.current === connGen.current) return;
    // Ids are out, so this is a set-up pair with a gate gone quiet: the session watch
    // below brings it back. Setting up again here would interrupt a rep.
    if (phase === 'partial' && Object.keys(idToMacRef.current).length >= 2) return;
    if (liveMacs().length >= 2) {
      pushLog('second gate appeared — re-running bring-up');
      runBringUp();
    }
  }, [gates, phase, active, connected, runBringUp, liveMacs, pushLog]);

  // SESSION WATCH (./sessionWatch). The phone holds a link to one gate; this notices
  // when the OTHER one goes silent or restarts. It also keeps asking for status while
  // a clock is not synced: that flag only ever arrived during bring-up, so a gate that
  // synced a moment later had every rep withheld for the rest of the session.
  useEffect(() => {
    if (!active || !connected || (phase !== 'ready' && phase !== 'partial')) return undefined;
    const giveIdsBack = (which: number[]) => {
      pushLog(`gate ${which.join(', ')} restarted — giving it its id back`);
      watchRef.current.restarted(which, perfNow());
      observerRef.current.forget();
      const map = { ...idToMacRef.current };
      for (const id of Object.keys(map).map(Number)) {
        // Unsynced until it says otherwise: its clock may have restarted from zero.
        const st = statusesRef.current[id];
        if (st) statusesRef.current[id] = { ...st, timeSynced: false };
        engineRef.current.setSynced(id, false);
        drillRef.current.setSynced(id, false);
        observerRef.current.setSynced(id, false);
        signalRef.current.setSynced(id, false);
      }
      return assign(map).then(requestStatus);
    };
    let busy = false;
    const t = setInterval(() => {
      const ids = Object.keys(idToMacRef.current).map(Number);
      if (busy || ids.length < 2 || bringUpInFlight.current === connGen.current) return;
      const { verdict, ids: which } = watchRef.current.verdict(perfNow());
      let job: Promise<void> | null = null;
      if (verdict === 'restarted') {
        job = giveIdsBack(which);
      } else if (
        verdict === 'probe' ||
        ids.some((id) => statusesRef.current[id] && !statusesRef.current[id]!.timeSynced)
      ) {
        job = requestStatus();
      }
      // A gate that was only out of range still has its id and its clock: say it is back
      // and touch nothing, so a rep in progress is not withheld.
      const lost = watchRef.current.lostIds();
      if (lost.length && phase === 'ready') {
        pushLog(`gate ${lost.join(', ')} has not been heard for 20 s`);
        // Its battery, blocked and sensor flags are now old news. hwHeardRef keeps it: a
        // rep that needs this gate must not start without hearing from it.
        setHw((prev) => Object.fromEntries(Object.entries(prev).filter(([id]) => !lost.includes(Number(id)))));
        setPhase('partial');
        rebuildGates();
      } else if (!lost.length && phase === 'partial') {
        pushLog('the missing gate is back');
        setPhase('ready');
        rebuildGates();
      }
      if (job) {
        busy = true;
        job.catch(() => {}).finally(() => {
          busy = false;
        });
      }
    }, 2000);
    return () => clearInterval(t);
  }, [active, connected, phase, assign, requestStatus, pushLog, rebuildGates]);

  const bringUp = useCallback(async () => {
    broughtUpForConn.current = true; // we are driving it explicitly
    await runBringUp();
  }, [runBringUp]);

  // AT MOST ONE ENGINE OWNS THE GATES. Every arm calls this first. The Timer and the
  // drills used to leave Modes' two repeat engines alone, so a rest rep armed and
  // forgotten there was closed by the next Timer runner's crossing — saving a run
  // nobody ran and moving the queue on an athlete.
  // A repeat set with laps in it is ENDED, not thrown away: it goes to review.
  const standDown = useCallback(() => {
    setDroppedRep(null); // that was the last rep; its note must not return over this one
    observerRef.current.reset();
    engineRef.current.reset();
    setEngineState(engineRef.current.state);
    setRunning(null);
    drillRef.current.reset();
    setDrillState(drillRef.current.state);
    setDrillRunning(null);
    setDrillProgress(null);
    if (signalRef.current.state !== 'idle') callOffSignalRef.current(); // no "go" for nobody
    setSignalFailedAt(null);
    restRef.current.reset();
    setRestState(restRef.current.state);
    if (repeatRef.current.state !== 'idle') {
      const laps = repeatRef.current.intervals.length;
      if (laps) setLastRepSet(repeatRef.current.end(perfNow()));
      else repeatRef.current.reset();
      setRepeatState(repeatRef.current.state);
      setRepeatIntervals([]);
      pushLog(`rep set ended by another start (${laps} lap(s) kept for review)`);
    }
  }, [pushLog, sendFrame]);

  // ---- g2: the GO beep start ----------------------------------------------
  /** No more copies, no watchdog, no words: go was heard, or the start is off. */
  const endCountdown = useCallback(() => {
    signalTimers.current.forEach(clearTimeout);
    signalTimers.current = [];
    if (signalWatch.current) clearTimeout(signalWatch.current);
    signalWatch.current = null;
    setSignalCue(null);
  }, []);
  endCountdownRef.current = endCountdown;
  /** Each message three times: the link between the gates has no acknowledgement. */
  const sendThrice = useCallback(
    (bytes: Uint8Array) => {
      const send = () => void sendFrame(bytes).catch(() => {});
      send();
      for (const ms of [60, 120]) signalTimers.current.push(setTimeout(send, ms));
    },
    [sendFrame],
  );
  const callOffSignal = useCallback(() => {
    endCountdown();
    signalRef.current.reset();
    setSignalState('idle');
    const off = buildStartSignal(GATE_ID_ALL, 0, 0);
    const fw = hwRef.current[START_ID]?.fwVer ?? null;
    // A start gate that has gone quiet may be either kind, so it gets both.
    if (fw === null || fw >= FW_MODE2) sendThrice(buildCarried(off));
    if (fw === null || fw < FW_MODE2) void sendFrame(off).catch(() => {});
  }, [endCountdown, sendThrice, sendFrame]);
  callOffSignalRef.current = callOffSignal;
  /** The next beep is due in `ms`. If 3 s later nothing has come, the gate is not playing. */
  const expectBeep = useCallback(
    (ms: number) => {
      if (signalWatch.current) clearTimeout(signalWatch.current);
      signalWatch.current = setTimeout(() => {
        pushLog('start: no beep from the start gate');
        callOffSignalRef.current();
        setSignalFailedAt(Date.now());
      }, ms + 3000);
    },
    [pushLog],
  );
  beepHeardNowRef.current = (cue) => {
    const steps = signalPlanRef.current;
    const at = steps.findIndex((s) => s.cue === cue);
    const next = at < 0 ? undefined : steps[at + 1];
    if (!next) return;
    // A sound can last 5 s (five beeps of a second), and the waits count from its end.
    const lengthMs = (event: number) => {
      const s = beepHeardRef.current[`${START_ID}:${event}`]?.sound ?? BEEP_EVENTS[event].def;
      return s.ms * s.count + 100 * (s.count - 1);
    };
    const nextIn = lengthMs(steps[at].event) + next.wait.max;
    expectBeep(nextIn);
    setSignalCue((c) => ({ cue, nextAt: cue === 'marks' ? perfNow() + nextIn : null, full: c?.full ?? true }));
  };

  // ---- g2: beeps for app-timed reps (gateBeeps.ts) ------------------------
  // The gate beeps by itself only for its own B1/B2 runs. An app rep is the app's to
  // announce: armed once an engine really is waiting, finished once the run is saved.
  const beepsRef = useRef<GateBeeps | null>(null);
  if (!beepsRef.current) {
    beepsRef.current = new GateBeeps({
      send: (gateId, pattern, finishUs) =>
        void sendFrame(
          pattern === BeepPattern.FinishAt ? buildFinishAt(gateId, finishUs ?? 0) : buildBeep(gateId, pattern),
        ).catch(() => {}),
      buzzer: (gateId) => {
        const caps2 = hwRef.current[gateId]?.caps2 ?? 0;
        return (caps2 & CAP2_BUZZER) === 0 ? 'none' : (caps2 & CAP2_BEEP_CONFIG) !== 0 ? 'timed' : 'old';
      },
      gateIds: [START_ID, FINISH_ID],
      busy: () =>
        armPendingRef.current ||
        engineRef.current.state !== 'idle' ||
        drillRef.current.state !== 'idle' ||
        repeatRef.current.state !== 'idle' ||
        restRef.current.state !== 'idle' ||
        signalRef.current.state !== 'idle',
      now: perfNow,
      later: (fn, ms) => void setTimeout(fn, ms),
    });
  }
  const beeps = beepsRef.current;
  const finishBeep = useCallback(
    (finishGateId: number, finishUs: number) => beeps.finished(finishGateId, finishUs),
    [beeps],
  );
  const cancelFinishBeep = useCallback(() => beeps.cancelFinish(), [beeps]);

  // v2-only arm (Timer). No gate command needed — v2 gates emit edges always;
  // arming is purely the app-side engine waiting for the start-gate break.
  const arm = useCallback(async () => {
    expectV1Ref.current = false;
    setRunning(null);
    // At most ONE app engine armed at a time: a Mode-1 arm cancels any lingering
    // drill arm (and the standalone watch), so a forgotten arm can't later fire.
    standDown();
    engineRef.current.arm();
    setEngineState(engineRef.current.state);
    // Display-only mirror hints (RUN_HINT 0x37), clear-then-arm IN ORDER: the
    // gate only mirror-arms from READY, so a re-arm inside the ~4s mirror-RESULT
    // window needs the clear first or the arm hint is dropped (rep won't mirror).
    // The clear can never touch a real B1/B2 standalone run (§8.2).
    sendFrame(buildRunHint(GATE_ID_ALL, false))
      .then(() => sendFrame(buildRunHint(GATE_ID_ALL, true)))
      .catch(() => {});
    beeps.armed(START_ID);
    pushLog('armed (v2, Mode 1)');
  }, [pushLog, sendFrame, standDown, beeps]);

  // Lab/acceptance arm: also arm v1 (arm1) so the gate produces its result to
  // pair against, and enable the LastResult comparison for this run.
  const armCompare = useCallback(async () => {
    expectV1Ref.current = true;
    setRunning(null);
    standDown();
    engineRef.current.arm();
    setEngineState(engineRef.current.state);
    sendFrame(buildRunHint(GATE_ID_ALL, false)) // clear-then-arm, same as arm()
      .then(() => sendFrame(buildRunHint(GATE_ID_ALL, true)))
      .catch(() => {});
    try {
      await gateRef.current.arm1();
      pushLog('armed (v1 + v2, Mode 1)');
    } catch (e) {
      pushLog(`arm failed: ${String(e)}`);
    }
  }, [pushLog, sendFrame, standDown]);

  const resetEngine = useCallback(() => {
    engineRef.current.reset();
    setEngineState(engineRef.current.state);
    setRunning(null);
    pendingV2.current = null;
    // Clear any mirror-arm on the gates (display-only).
    sendFrame(buildRunHint(GATE_ID_ALL, false)).catch(() => {});
  }, [sendFrame]);

  // ---- drills (app-owned parameterized engine) --------------------------
  // No gate command: v2 gates emit edges always, so a drill is purely the app-
  // side engine interpreting them (no RUN_HINT — the gate stays on its idle/
  // standalone screen; all drill UI is on the phone).
  const setDrill = useCallback((config: DrillConfig) => {
    drillRef.current.setConfig(config);
  }, []);

  const armDrill = useCallback(
    (config: DrillConfig) => {
      // Supersede the standalone watch AND any Mode-1 arm (mutual exclusion).
      standDown();
      drillRef.current.setConfig(config);
      drillRef.current.arm();
      setDrillState(drillRef.current.state);
      setDrillRunning(null);
      setDrillProgress(null);
      beeps.armed(config.startGateId);
      pushLog(`drill armed: ${config.label} (lockout ${config.lockoutMs}ms)`);
    },
    [pushLog, standDown, beeps],
  );

  const cancelDrill = useCallback(() => {
    drillRef.current.reset();
    setDrillState(drillRef.current.state);
    setDrillRunning(null);
    setDrillProgress(null);
  }, []);

  // --- rep sets -------------------------------------------------------------
  const armRepeat = useCallback(
    (config: RepeatConfig, targetLaps: number | null = null) => {
      // Same mutual exclusion the drills use: one timing engine owns the gates.
      standDown();
      setLastRepSet(null);
      repeatRef.current.reset();
      repeatRef.current.setConfig(config);
      // perfNow, NOT Date.now: this must be the same clock the BLE layer stamps
      // frames with, or every rest crossing fails its lockout by ~1.8e12 ms.
      repeatRef.current.arm(perfNow(), targetLaps);
      setRepeatState(repeatRef.current.state);
      setRepeatIntervals([]);
      setRepeatDiag(repeatRef.current.diag);
      beeps.armed(config.gateId);
      pushLog(
        `rep set armed: ${config.title} on gate ${config.gateId} (lockout ${config.lockoutMs}ms` +
          `${targetLaps ? `, target ${targetLaps}` : ''})`,
      );
    },
    [pushLog, standDown, beeps],
  );

  // --- repeats with rest: one tap, one crossing, one run --------------------
  const armRestRep = useCallback(
    (config: RepeatConfig) => {
      // Same mutual exclusion as every other engine: one owns the gates.
      standDown();
      setLastRestRep(null);
      restRef.current.setConfig(config);
      // perfNow, NOT Date.now: this must be the clock the BLE layer stamps frames
      // with, or the crossing fails its lockout by ~1.8e12 ms.
      restRef.current.arm(perfNow());
      setRestState(restRef.current.state);
      setRepeatDiag({ ...restRef.current.diag });
      pushLog(`rep armed: ${config.title} on gate ${config.gateId} (hand start)`);
    },
    [pushLog, standDown],
  );

  const cancelRestRep = useCallback(() => {
    restRef.current.reset();
    setRestState(restRef.current.state);
  }, []);

  const clearLastRestRep = useCallback(() => setLastRestRep(null), []);

  const endRepeat = useCallback(() => {
    if (repeatRef.current.state === 'idle') return;
    const set = repeatRef.current.end(perfNow());
    setRepeatState(repeatRef.current.state);
    setRepeatIntervals([]);
    setLastRepSet(set);
    pushLog(`rep set ended: ${set.intervals.length} interval(s), total ${set.totalMs}ms`);
  }, [pushLog]);

  const cancelRepeat = useCallback(() => {
    repeatRef.current.reset();
    setRepeatState(repeatRef.current.state);
    setRepeatIntervals([]);
  }, []);

  const clearLastRepSet = useCallback(() => setLastRepSet(null), []);

  const clearComparisons = useCallback(() => setComparisons([]), []);

  const gateToPhoneMs = useCallback((gateUs: number): number | null => {
    return anchorRef.current ? gateUsToPhoneMs(gateUs, anchorRef.current) : null;
  }, []);

  // g1 set change, closed loop (SETS-G1 §4): SET_PARAM(SET_NUMBER, all gates,
  // always-persist on the gate side) → fresh GET_STATUS → both gates must show
  // either reboot_pending (new set persisted) or already-active-on-n. Command
  // relay is single-shot, so this ack IS the reliability mechanism — a missing
  // ack means retry, not hope. Apply = power-cycle both gates (reboot-to-apply).
  const changeSet = useCallback(
    async (n: number) => {
      // Normal session: expect BOTH gates to ack. RECOVERY (no ready session —
      // e.g. a solitary gate stranded on the wrong set): ack against however
      // many gates actually reply (>=1). This is the phone path that rescues a
      // bare gate (no buttons, no display) — see SETS-G1 §4.
      const expected = phase === 'ready' ? 2 : 1;
      // Older firmware turns "Set 4" into Set 3 and then acks it, so every gate that
      // could hear the command is checked first. Outside a ready session the second
      // gate may not have been heard yet: heartbeats come at most 5 s apart.
      if (n > OLD_MAX_SET) {
        if (phase !== 'ready') {
          pushLog(`set → ${n}: checking which gates are here…`);
          await delay(5500);
        }
        const heard = Object.fromEntries(liveMacs().map((m) => [m, hbMaxRef.current[m] ?? OLD_MAX_SET]));
        const old = gatesTooOld(n, heard);
        if (old.length || !Object.keys(heard).length) {
          pushLog(old.length ? `Set ${n} NOT sent: ${old.join(', ')} needs newer firmware (Set ${heard[old[0]]} is its highest)` : `Set ${n} NOT sent: no gate heard — retry`);
          return;
        }
      }
      pushLog(`set → ${n}: writing (persist, all gates)…`);
      try {
        await sendFrame(buildSetParam(GATE_ID_ALL, PARAM_SET_NUMBER, n, true));
        await delay(300); // relay + NVS commit
        statusesRef.current = {};
        await sendFrame(buildGetStatus(GATE_ID_ALL));
        const acked = (s: StatusView) => (statusSet(s) === n ? !s.rebootPending : s.rebootPending);
        const ok = await waitFor(() => {
          const sts = Object.values(statusesRef.current);
          return sts.length >= expected && sts.every(acked);
        }, 2500);
        rebuildGates();
        const got = Object.values(statusesRef.current).length;
        if (ok) pushLog(`Set ${n} persisted on ${got} gate(s) — power-cycle to apply`);
        else pushLog(`Set ${n}: acked by ${got}/${expected} — retry (f2 firmware has no sets)`);
      } catch (e) {
        pushLog(`set change failed: ${String(e)}`);
      }
    },
    [phase, sendFrame, waitFor, pushLog, rebuildGates, statusSet, liveMacs],
  );

  // Recovery: restore ALL params to defaults on every reachable gate — NVS
  // cleared, Set 1 on next boot. The BLE-side twin of the B1-at-boot escape,
  // and the only recovery a bare (buttonless) gate has.
  const restoreDefaults = useCallback(async () => {
    pushLog('restore defaults: writing (all gates)…');
    try {
      await sendFrame(buildSetParam(GATE_ID_ALL, PARAM_RESTORE_DEFAULTS, 0, false));
      await delay(300);
      statusesRef.current = {};
      await sendFrame(buildGetStatus(GATE_ID_ALL));
      await waitFor(() => Object.keys(statusesRef.current).length >= 1, 2000);
      rebuildGates();
      const got = Object.values(statusesRef.current).length;
      pushLog(`defaults restored on ${got} gate(s) (Set 1 next boot) — power-cycle`);
    } catch (e) {
      pushLog(`restore failed: ${String(e)}`);
    }
  }, [sendFrame, waitFor, pushLog, rebuildGates]);

  // ---- g2: ARM session ---------------------------------------------------
  // ARMED FROM THE MOMENT A REP IS STARTED UNTIL IT ENDS — any engine armed or
  // running, or a start waiting on the sensors. An open timing screen with nothing
  // started is NOT armed, and the gates may sit in power saving under it. Every
  // engine counts, so no mode can be forgotten.
  //
  // Refreshed every 30 s because the gate expires an un-refreshed ARM after 90 s
  // (an app killed mid-rep must not hold the sensors at 250 Hz). The FIRST message
  // on a ready session is sent even when not armed: it is how a g2 gate learns
  // this app speaks ARM at all. Until then it assumes an app that arms only on the
  // phone, and keeps 250 Hz.
  const armSentRef = useRef<boolean | null>(null);
  const sessionActive =
    armPending ||
    engineState !== 'idle' ||
    drillState !== 'idle' ||
    repeatState !== 'idle' ||
    restState !== 'idle' ||
    signalState !== 'idle';
  useEffect(() => {
    // A running rep keeps its ARM alive whatever the session is doing: the refresh used
    // to stop when the session left "ready", and 90 s later the gate that was still
    // timing a rep set was free to drop its sensor to 10 Hz.
    if (!connected || (phase !== 'ready' && !sessionActive)) return undefined;
    const send = (on: boolean) => {
      armSentRef.current = on;
      sendFrame(buildArm(on)).catch(() => {});
    };
    if (armSentRef.current !== sessionActive) send(sessionActive);
    if (!sessionActive) return undefined;
    const t = setInterval(() => send(true), 30000);
    return () => clearInterval(t);
  }, [connected, phase, sessionActive, sendFrame]);

  // LIVE DISTANCE PREVIEW. Runs while a screen wants it, the session is ready,
  // and nothing is timing — a rep being started ends it at once (and the gate
  // refuses it while anything is timing). Refreshed every 2 s; the gate drops it
  // 5 s after the last refresh, so a killed app cannot leave it running.
  const previewOn = previewWanted && connected && phase === 'ready' && !sessionActive;
  useEffect(() => {
    if (!previewOn) {
      if (connected) sendFrame(buildPreview(GATE_ID_ALL, false)).catch(() => {});
      setPreview({});
      return undefined;
    }
    const send = () => sendFrame(buildPreview(GATE_ID_ALL, true)).catch(() => {});
    send();
    const t = setInterval(send, 2000);
    return () => clearInterval(t);
  }, [previewOn, connected, sendFrame]);

  // A REP DOES NOT START ON A SLOW SENSOR (sensorGate.ts). ARM goes out at once; the
  // engine arms only when every g2 gate the rep uses has proved it is at 250 Hz. If one
  // has not within 2.5 s, NOTHING is armed and the coach is told, with a way to retry. It
  // used to arm anyway and say so only in the log. A gate on older firmware never slows
  // its sensor, so it never holds a rep.
  const armTokenRef = useRef(0);
  const armNeedRef = useRef<number[] | null>(null);
  const retryRef = useRef<(() => void) | null>(null);
  const restWaitRef = useRef(0); // the arm token of a rest rep whose sensor is not proved yet
  const sayNotReady = useCallback((gates: number[], what: 'not-started' | 'stopped', retry: (() => void) | null) => {
    const m = sensorMessage(gates, what, START_ID);
    // An alert, not a line on screen: the coach is about to say "go", and may be on any tab.
    Alert.alert(m.title, m.body, retry ? [{ text: 'Cancel', style: 'cancel' }, { text: 'Try again', onPress: retry }] : [{ text: 'OK' }]);
  }, []);
  const beginSensorWait = useCallback(
    (need: number[] | null) => {
      const token = ++armTokenRef.current;
      armNeedRef.current = need;
      beeps.cancelFinish(); // the last run's beep must not sound over this rep
      armSentRef.current = true;
      sendFrame(buildArm(true)).catch(() => {});
      const unproven = () => unprovenGates(hwRef.current, hwHeardRef.current, perfNow(), need);
      const wait = () => {
        setArmPending(true);
        return waitForSensors({ unproven, current: () => armTokenRef.current === token, now: perfNow, delay }).then((r) => {
          if (r.result !== 'cancelled') setArmPending(false);
          return r;
        });
      };
      return { token, proven: unproven().length === 0, wait };
    },
    [sendFrame, beeps],
  );
  const afterSensorsReady = useCallback(
    (fn: () => void, label: string, need: number[] | null = null) => {
      const retry = () => {
        // The alert can outlive the link. With no gates there is nothing to wait for,
        // and an engine armed on a dead link never fires.
        if (!connectedRef.current) Alert.alert('Not connected', 'Reconnect the gates, then start again.');
        else afterSensorsReady(fn, label, need);
      };
      retryRef.current = retry;
      const { proven, wait } = beginSensorWait(need);
      if (proven) {
        setArmPending(false); // an earlier start may still have been waiting
        fn();
        return;
      }
      void wait().then((r) => {
        if (r.result === 'cancelled') return;
        if (r.result === 'ready') {
          pushLog(`${label}: sensors at 250 Hz after ${Math.round(r.ms)} ms`);
          fn();
          return;
        }
        pushLog(`${label}: NOT armed, no proof of 250 Hz from gate ${r.gates.join(', ')}`);
        sayNotReady(r.gates, 'not-started', retry);
      });
    },
    [beginSensorWait, sayNotReady, pushLog],
  );
  const cancelPendingArm = useCallback(() => {
    armTokenRef.current += 1;
    setArmPending(false);
  }, []);
  const armGated = useCallback(async () => {
    afterSensorsReady(() => void arm(), 'Timer');
  }, [afterSensorsReady, arm]);
  const armCompareGated = useCallback(async () => {
    afterSensorsReady(() => void armCompare(), 'Lab');
  }, [afterSensorsReady, armCompare]);
  const armDrillGated = useCallback(
    (config: DrillConfig) => afterSensorsReady(() => armDrill(config), config.label),
    [afterSensorsReady, armDrill],
  );
  // One gate times a rep set, so only that gate has to be ready.
  const armRepeatGated = useCallback(
    (config: RepeatConfig, targetLaps: number | null = null) =>
      afterSensorsReady(() => armRepeat(config, targetLaps), config.title, [config.gateId]),
    [afterSensorsReady, armRepeat],
  );
  // A REST REP CANNOT WAIT: its START IS THE TAP, and holding it would shorten the time.
  // Its crossing is a lap away, long after a healthy sensor is back. So it starts, and is
  // stopped if the sensor has not proved itself in the same 2.5 s.
  const armRestRepNow = useCallback(
    (config: RepeatConfig) => {
      const { token, proven, wait } = beginSensorWait([config.gateId]);
      restWaitRef.current = proven ? 0 : token;
      armRestRep(config);
      if (proven) {
        setArmPending(false);
        return;
      }
      void wait().then((r) => {
        if (r.result === 'cancelled') return;
        restWaitRef.current = 0;
        if (r.result === 'ready') return;
        cancelRestRep();
        pushLog(`rest rep stopped: no proof of 250 Hz from gate ${r.gates.join(', ')}`);
        sayNotReady(r.gates, 'stopped', null);
      });
    },
    [beginSensorWait, armRestRep, cancelRestRep, sayNotReady, pushLog],
  );
  // Crossed before its sensor was proved: the time cannot be trusted, so it is not a rep.
  dropRestRepRef.current = (gateId) => {
    if (!restWaitRef.current || restWaitRef.current !== armTokenRef.current) return false;
    restWaitRef.current = 0;
    cancelPendingArm();
    pushLog('rest rep not saved: crossed before the sensor was at 250 Hz');
    sayNotReady([gateId], 'stopped', null);
    return true;
  };

  // ARMED, AND A SENSOR SLOWS DOWN OR STOPS before anyone has started: the same rule, so
  // stand the rep down and say so. A rep already running is left alone.
  const waitingForStart =
    engineState === 'armed' || drillState === 'armed' || repeatState === 'armed' || signalState === 'waiting';
  useEffect(() => {
    if (!waitingForStart) return;
    const gates = slowGates(hw, armNeedRef.current);
    if (!gates.length) return;
    cancelPendingArm();
    standDown();
    sendFrame(buildRunHint(GATE_ID_ALL, false)).catch(() => {}); // the gate's display too
    pushLog(`stood down: gate ${gates.join(', ')} reports a slow sensor`);
    sayNotReady(gates, 'stopped', retryRef.current);
  }, [waitingForStart, hw, cancelPendingArm, standDown, sendFrame, pushLog, sayNotReady]);

  // ---- g2: start signal, beeps, buzzer setting ---------------------------
  const startSignal = useCallback(
    (soundCompMs: number, style: GoStyle, delays: StartDelays) => {
      const tappedAt = perfNow();
      afterSensorsReady(() => {
        const fw = hwRef.current[START_ID]?.fwVer ?? 0;
        if (style === 'quick' && fw < FW_START_BEEPS) return; // the Timer does not offer it
        standDown();
        endCountdown(); // copies of a cancel still on their way would stop this one
        // The coach's wait began with the tap, not when the sensors were ready.
        // Longer than the sensors are ever given means this is "Try again": wait in full.
        const since = perfNow() - tappedAt;
        const left = (ms: number) => Math.max(0, Math.round(ms - (since > SENSOR_WAIT_MS + 100 ? 0 : since)));
        const { min: goMinMs, max: goMaxMs } = delays.go;
        const full = fw >= FW_MODE2;
        // Gates before fw_ver 6 pick only the last wait, so the app picks the others.
        const marksMs = pickWait(delays.marks);
        const setMs = pickWait(delays.set);
        signalSeq.current = (signalSeq.current + 1) & 0xff;
        signalRef.current.arm(soundCompMs, goMinMs, style === 'quick');
        setSignalState(signalRef.current.state);
        if (fw >= FW_START_BEEPS) {
          const steps = startSteps(style, delays).map((s, i) =>
            i ? s : { ...s, wait: { min: left(s.wait.min), max: left(s.wait.max) } },
          );
          signalPlanRef.current = steps;
          const list = steps.map((s) => ({ sound: s.event, minMs: s.wait.min, maxMs: s.wait.max }));
          sendThrice(buildCarriedWhole(buildStartBeeps(START_ID, list, signalSeq.current)));
          setSignalCue({ cue: 'none', nextAt: perfNow() + steps[0].wait.max, full });
          expectBeep(steps[0].wait.max);
          pushLog(`start: ${steps.map((s) => `${s.cue} ${s.wait.min}-${s.wait.max}`).join(', ')} ms`);
          return;
        }
        signalPlanRef.current = startSteps(style, { ...delays, set: { min: setMs, max: setMs } });
        if (full) {
          const wait = left(marksMs);
          sendThrice(buildCarried(buildFullStart(START_ID, { marksMs: wait, setMs, goMinMs, goMaxMs }, signalSeq.current)));
          setSignalCue({ cue: 'none', nextAt: perfNow() + wait, full });
          expectBeep(wait);
        } else {
          // Older v3 firmware plays "set" the moment it is asked, so the phone does the waiting.
          const wait = left(marksMs + setMs);
          setSignalCue({ cue: 'none', nextAt: perfNow() + wait, full });
          signalTimers.current.push(
            setTimeout(() => {
              signalRef.current.setAsked();
              void sendFrame(buildStartSignal(START_ID, goMinMs, goMaxMs)).catch(() => {});
              setSignalCue({ cue: 'set', nextAt: null, full });
              expectBeep(goMaxMs + 1000);
            }, wait),
          );
        }
        pushLog(`start: marks ${marksMs} ms, set ${setMs} ms, go ${goMinMs}-${goMaxMs} ms${full ? '' : ' (older gate)'}`);
      }, 'start');
    },
    [afterSensorsReady, standDown, endCountdown, sendThrice, expectBeep, sendFrame, pushLog],
  );
  const cancelSignal = useCallback(() => {
    cancelPendingArm();
    callOffSignal();
  }, [cancelPendingArm, callOffSignal]);
  // Gone with the provider: a timer must not write to a link that has closed.
  useEffect(() => () => endCountdownRef.current(), []);
  const setBuzzerEnabled = useCallback(
    async (on: boolean) => {
      await sendFrame(buildSetParam(GATE_ID_ALL, PARAM_BUZZER_ENABLE, on ? 1 : 0, true));
      // Optimistic: GATE_INFO confirms within ~2 s.
      setHw((prev) => {
        const next: Record<number, GateHw> = {};
        for (const [k, v] of Object.entries(prev)) {
          next[Number(k)] = { ...v, flags: on ? v.flags | GI_BUZZER_ON : v.flags & ~GI_BUZZER_ON };
        }
        return next;
      });
    },
    [sendFrame],
  );

  // THE GATE'S SOUNDS. Only ever sent to gates that report CAP2_BEEP_CONFIG, one by one, so
  // a v2 board or older firmware hears nothing about it. Success is the gate saying it back
  // after the write, for the same reason as the detection distance below.
  const beepGateIds = useMemo(
    () => Object.keys(hw).map(Number).filter((id) => (hw[id].caps2 & CAP2_BEEP_CONFIG) !== 0),
    [hw],
  );
  const beepGateIdsRef = useRef(beepGateIds);
  beepGateIdsRef.current = beepGateIds;
  const requestBeepSounds = useCallback(() => {
    for (const id of beepGateIdsRef.current) sendFrame(buildBeep(id, BeepPattern.Report)).catch(() => {});
  }, [sendFrame]);
  const setBeepSound = useCallback(
    async (event: number, sound: BeepSound): Promise<number[]> => {
      const ids = beepGateIdsRef.current.filter((id) => event < beepCountOf(hwRef.current[id]?.fwVer));
      const seq = (beepWriteRef.current[event] = (beepWriteRef.current[event] ?? 0) + 1);
      const writeAt = perfNow();
      const left = () =>
        ids.filter((id) => {
          const h = beepHeardRef.current[`${id}:${event}`];
          return !(h && h.at > writeAt && sameSound(h.sound, sound));
        });
      for (let attempt = 0; attempt < 3 && left().length; attempt++) {
        try {
          for (const id of left()) {
            // A newer change to this sound owns it now: an older retry must not undo it.
            if (beepWriteRef.current[event] !== seq) return [];
            await sendFrame(buildSetParam(id, PARAM_BEEP_BASE + event, packSound(sound), true));
          }
        } catch {
          return ids;
        }
        await waitFor(() => !left().length || beepWriteRef.current[event] !== seq, 1000, 50);
      }
      return left();
    },
    [sendFrame, waitFor],
  );
  const testBeep = useCallback(
    (event: number, sound: BeepSound) => {
      for (const id of beepGateIdsRef.current) {
        if (event < beepCountOf(hwRef.current[id]?.fwVer)) sendFrame(buildTryBeep(id, event, sound)).catch(() => {});
      }
    },
    [sendFrame],
  );

  // DETECTION DISTANCE. ESP-NOW is unacked, and the gate that is not the bridge
  // only hears this through a relay, so success is decided by READING IT BACK: a
  // status from that gate that arrived after the write and carries the new value.
  // Up to three attempts, ~1.2 s each.
  const setDetectionDistance = useCallback(
    async (gateId: number, cm: number): Promise<'confirmed' | 'mismatch' | 'no-reply'> => {
      const want = Math.round(cm);
      let last: StatusView | undefined;
      for (let attempt = 0; attempt < 3; attempt++) {
        const writeAt = perfNow();
        try {
          await sendFrame(buildSetParam(gateId, PARAM_THRESHOLD_CM, want, true));
          await delay(60);
          await sendFrame(buildGetStatus(gateId));
        } catch {
          return 'no-reply';
        }
        const fresh = () => {
          const st = statusesRef.current[gateId];
          return st != null && st.receivedAt > writeAt ? st : undefined;
        };
        await waitFor(() => fresh()?.thresholdCm === want, 1200);
        last = fresh();
        if (last?.thresholdCm === want) {
          rebuildGates();
          pushLog(`gate ${gateId} detection distance ${want} cm confirmed`);
          return 'confirmed';
        }
      }
      rebuildGates();
      pushLog(
        last
          ? `gate ${gateId} reports ${last.thresholdCm} cm after asking for ${want} cm`
          : `gate ${gateId}: no status after setting ${want} cm`,
      );
      return last ? 'mismatch' : 'no-reply';
    },
    [sendFrame, waitFor, rebuildGates, pushLog],
  );

  const value: V2ContextValue = {
    active,
    retain,
    release,
    phase,
    connected,
    ready: phase === 'ready',
    gates,
    swapRoles,
    setSwapRoles,
    engineState,
    running,
    lastRun,
    comparisons,
    ping,
    log,
    bringUp,
    arm: armGated,
    droppedRep,
    armCompare: armCompareGated,
    resetEngine: () => {
      cancelPendingArm();
      resetEngine();
    },
    clearComparisons,
    gateToPhoneMs,
    drillState,
    drillRunning,
    drillProgress,
    lastDrillRun,
    setDrill,
    armDrill: armDrillGated,
    cancelDrill: () => {
      cancelPendingArm();
      cancelDrill();
    },
    repeatState,
    repeatIntervals,
    lastRepSet,
    armRepeat: armRepeatGated,
    endRepeat,
    cancelRepeat: () => {
      cancelPendingArm();
      cancelRepeat();
    },
    clearLastRepSet,
    repeatDiag,
    restState,
    lastRestRep,
    armRestRep: armRestRepNow,
    cancelRestRep: () => {
      cancelPendingArm();
      cancelRestRep();
    },
    clearLastRestRep,
    lastStandaloneRun,
    changeSet,
    restoreDefaults,
    hw,
    armPending,
    signalState,
    lastSignalRun,
    startSignal,
    signalCue,
    signalFailedAt,
    cancelSignal,
    finishBeep,
    cancelFinishBeep,
    setBuzzerEnabled,
    beepGateIds,
    beepSounds,
    requestBeepSounds,
    setBeepSound,
    testBeep,
    setDetectionDistance,
    preview,
    setPreviewWanted,
  };

  return <V2Context.Provider value={value}>{children}</V2Context.Provider>;
}

export function useV2(): V2ContextValue {
  const ctx = useContext(V2Context);
  if (!ctx) throw new Error('useV2 must be used within a V2Provider');
  return ctx;
}
