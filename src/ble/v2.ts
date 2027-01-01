// v2 raw-event pipeline (consumer side). Parses the gate's 7-byte event frames,
// reply frames, and heartbeats (docs/BLE-CONTRACT.md §7/§9/§10), and runs the
// APP-OWNED interpretation: a Mode-1 run engine that pairs BEAM_BREAK edges
// across gates and computes the split with wrap-safe modular subtraction.
//
// This is ADDITIVE: v2 frames arrive on the SAME Event characteristic the v1
// pipeline already monitors, and parseV2Frame returns null for v1 frames (their
// type bytes are disjoint), so the two pipelines never collide. Behind a dev
// flag the app runs this alongside v1 to compare the two splits live (§14).

import { sdiff32 } from './clockSync';
import { base64ToBytes } from './base64';
import {
  V2Evt,
  V2Link,
  V2Reply,
  CAP_HAS_DISPLAY,
  CAP_HAS_BUTTONS,
  CAP_BUZZER_WIRED,
  CAP_TIME_SYNCED,
  BUZZER_FLAG_START_SIGNAL,
  GI_LOW_BATT,
  GI2_BLOCKED,
  GI2_TIMING,
  V2Cmd,
  BeepPattern,
  CAP2_BEEP_CONFIG,
} from './v2constants';
import { BEEP_EVENTS, packSound, unpackSound, type BeepSound } from './beepSettings';

function u16(b: Uint8Array, o: number): number {
  return (b[o] | (b[o + 1] << 8)) & 0xffff;
}
function u32(b: Uint8Array, o: number): number {
  return (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
}
function putU32(b: Uint8Array, o: number, v: number): void {
  b[o] = v & 0xff;
  b[o + 1] = (v >>> 8) & 0xff;
  b[o + 2] = (v >>> 16) & 0xff;
  b[o + 3] = (v >>> 24) & 0xff;
}
function macHex(b: Uint8Array, o: number): string {
  return Array.from(b.subarray(o, o + 6))
    .map((x) => x.toString(16).padStart(2, '0'))
    .join(':');
}

// ---------------------------------------------------------------------------
// Frame parsing
// ---------------------------------------------------------------------------

export type V2Caps = {
  hasDisplay: boolean;
  hasButtons: boolean;
  buzzerWired: boolean;
  timeSynced: boolean;
  /** g1+: ACTIVE radio set 1–3; 0 = firmware without sets (f2-FROZEN). */
  setNumber: number;
  /** g1+: persisted SET_NUMBER differs from the active set — reboot to apply. */
  rebootPending: boolean;
};

/** g2 firmware's per-gate hardware facts. null on every older firmware — the app
 *  shows nothing it does not have a capability for. */
export type GateHw = {
  hwRev: number;
  caps2: number;
  /** 0–100, or null when the gate does not sense its battery. */
  batteryPct: number | null;
  /** cell millivolts, or null. */
  batteryMv: number | null;
  lowBattery: boolean;
  flags: number;
  fwVer: number;
  /** GATE_INFO [10] (a3-era g2 builds send 10 bytes: false). */
  blocked: boolean;
  /** GATE_INFO [10]: the gate has heard that a rep is armed. False before b5. */
  timing: boolean;
};

/** One live preview reading (DIST 0x23). */
export type DistReading = {
  gateId: number;
  /** cm; 0 = the sensor reports nothing in range */
  distCm: number;
  /** TF-Luna signal strength; 65535 = overexposed */
  amp: number;
  /** what the detection rule would say about this reading at the gate's cutoff */
  wouldTrigger: boolean;
  blocked: boolean;
};

export type V2Frame =
  | { kind: 'beam'; edge: 'break' | 'clear'; gateId: number; micros: number; flags: number }
  | { kind: 'buzzer'; gateId: number; micros: number; flags: number }
  | { kind: 'button'; gateId: number; micros: number; flags: number }
  | { kind: 'heartbeat'; mac: string; setNumber: number | null }
  | { kind: 'pingReply'; appMicros: number; gateMicros: number }
  | {
      kind: 'status';
      gateId: number;
      thresholdCm: number;
      batteryPct: number;
      queueDepth: number;
      fwVer: number;
      caps: V2Caps;
      /** g2 tail ([8] hw_rev, [9] caps2, [10] flags), or null on an 8-byte frame —
       *  older firmware, or an a3 bridge that relayed only the first 8 bytes. */
      ext: { hwRev: number; caps2: number; flags: number } | null;
    }
  /** beep: one of the gate's eight sounds; they take turns (b8, rev 3). */
  | { kind: 'gateInfo'; gateId: number; hw: GateHw; beep: { event: number; sound: BeepSound } | null }
  | ({ kind: 'dist' } & DistReading);

function parseCaps(c: number): V2Caps {
  return {
    hasDisplay: (c & CAP_HAS_DISPLAY) !== 0,
    hasButtons: (c & CAP_HAS_BUTTONS) !== 0,
    buzzerWired: (c & CAP_BUZZER_WIRED) !== 0,
    timeSynced: (c & CAP_TIME_SYNCED) !== 0,
    setNumber: (c >>> 4) & 0x07,
    rebootPending: (c & 0x80) !== 0,
  };
}

/** GATE_INFO [11] event, [12..15] its packed sound. */
function parseBeep(b: Uint8Array): { event: number; sound: BeepSound } | null {
  if (b.length < 16 || (b[4] & CAP2_BEEP_CONFIG) === 0 || b[11] >= BEEP_EVENTS.length) return null;
  const sound = unpackSound(u32(b, 12));
  return sound ? { event: b[11], sound } : null;
}

/** Parse one raw notification as a v2 frame. Returns null for v1/unknown frames
 *  (their type bytes are disjoint from v2's), so it is safe to call on EVERY
 *  Event notification and route by the result. */
export function parseV2Frame(b: Uint8Array): V2Frame | null {
  if (b.length < 1) return null;
  const type = b[0];
  switch (type) {
    case V2Evt.BeamBreak:
    case V2Evt.BeamClear:
      if (b.length < 7) return null;
      return {
        kind: 'beam',
        edge: type === V2Evt.BeamBreak ? 'break' : 'clear',
        gateId: b[1],
        micros: u32(b, 2),
        flags: b[6],
      };
    case V2Evt.BuzzerFired:
      if (b.length < 7) return null;
      return { kind: 'buzzer', gateId: b[1], micros: u32(b, 2), flags: b[6] };
    case V2Evt.ButtonPress:
      if (b.length < 7) return null;
      return { kind: 'button', gateId: b[1], micros: u32(b, 2), flags: b[6] };
    case V2Link.Heartbeat:
      if (b.length < 7) return null;
      // g1-a2+ heartbeats carry the sender's set in [7] (§10); 7-byte = f2/pre-sets.
      return { kind: 'heartbeat', mac: macHex(b, 1), setNumber: b.length >= 8 ? b[7] : null };
    case V2Reply.PingReply:
      if (b.length < 9) return null;
      return { kind: 'pingReply', appMicros: u32(b, 1), gateMicros: u32(b, 5) };
    case V2Reply.StatusReply:
      if (b.length < 8) return null;
      return {
        kind: 'status',
        gateId: b[1],
        thresholdCm: u16(b, 2),
        batteryPct: b[4],
        queueDepth: b[5],
        fwVer: b[6],
        caps: parseCaps(b[7]),
        ext: b.length >= 11 ? { hwRev: b[8], caps2: b[9], flags: b[10] } : null,
      };
    case V2Link.GateInfo:
      // [0] 0x22 [1] ver [2] gate_id [3] hw_rev [4] caps2 [5] battery % [6..7] mV
      // [8] flags [9] fw_ver. Version 1 is 10 bytes; a later version may append.
      if (b.length < 10 || b[1] < 1) return null;
      return {
        kind: 'gateInfo',
        gateId: b[2],
        hw: {
          hwRev: b[3],
          caps2: b[4],
          batteryPct: b[5] === 0xff ? null : Math.min(100, b[5]),
          batteryMv: u16(b, 6) || null,
          lowBattery: (b[8] & GI_LOW_BATT) !== 0,
          flags: b[8],
          fwVer: b[9],
          blocked: b.length >= 11 ? (b[10] & GI2_BLOCKED) !== 0 : false,
          timing: b.length >= 11 ? (b[10] & GI2_TIMING) !== 0 : false,
        },
        beep: parseBeep(b),
      };
    case V2Link.Dist:
      if (b.length < 7) return null;
      return {
        kind: 'dist',
        gateId: b[1],
        distCm: u16(b, 2),
        amp: u16(b, 4),
        wouldTrigger: (b[6] & 0x01) !== 0,
        blocked: (b[6] & 0x02) !== 0,
      };
    default:
      return null; // v1 frame or reserved/unknown — not ours
  }
}

/** g1-a3 advertises the ACTIVE set in the SCAN-RESPONSE manufacturer data:
 *  company id 0xFFFF (LE) + one byte = set (1..3) — i.e. the raw field is
 *  `FF FF 0N` (SETS-G1 §6a). Reads it from a ble-plx `Device.manufacturerData`
 *  (base64) DURING a scan, so a phone can be steered to the right set BEFORE
 *  connecting. Returns null for a non-g1-a3 gate, an unreadable field, or a
 *  scan report that hasn't carried the scan response yet (use an active,
 *  allow-duplicates scan so the response arrives — see scanForGatesWithData). */
export function parseAdvSet(manufacturerDataB64: string | null | undefined): number | null {
  if (!manufacturerDataB64) return null;
  let bytes: Uint8Array;
  try {
    bytes = base64ToBytes(manufacturerDataB64);
  } catch {
    return null;
  }
  if (bytes.length < 3) return null;
  if (bytes[0] !== 0xff || bytes[1] !== 0xff) return null; // company id 0xFFFF LE
  const set = bytes[2];
  return set >= 1 && set <= 3 ? set : null;
}

// ---------------------------------------------------------------------------
// Command builders (phone → gate, on the Command characteristic)
// ---------------------------------------------------------------------------

/** PING (0x34) — connected gate only, no target. app_micros echoed back so the
 *  app can match reply↔request and compute RTT for the display offset. */
export function buildPing(appMicros: number): Uint8Array {
  const f = new Uint8Array(5);
  f[0] = V2Cmd.Ping;
  putU32(f, 1, appMicros >>> 0);
  return f;
}

/** GET_STATUS (0x35) — target gate(s) reply STATUS_REPLY. */
export function buildGetStatus(target: number): Uint8Array {
  return new Uint8Array([V2Cmd.GetStatus, target & 0xff]);
}

/** RUN_HINT (0x37) — display-only. Tells target gate(s) a run is armed (1) or
 *  disarmed (0) so their OLED mirrors a live run. Non-authoritative: the gate
 *  derives no splits/validity from it; all timing stays in the event stream. */
export function buildRunHint(target: number, armed: boolean): Uint8Array {
  return new Uint8Array([V2Cmd.RunHint, target & 0xff, armed ? 1 : 0]);
}

/** SET_PARAM (0x36) — one runtime param (§8.1): target, flags(bit0 persist),
 *  param_id u16, value u32. */
export function buildSetParam(
  target: number,
  paramId: number,
  value: number,
  persist: boolean,
): Uint8Array {
  const f = new Uint8Array(9);
  f[0] = V2Cmd.SetParam;
  f[1] = target & 0xff;
  f[2] = persist ? 1 : 0;
  f[3] = paramId & 0xff;
  f[4] = (paramId >>> 8) & 0xff;
  putU32(f, 5, value >>> 0);
  return f;
}

/** param_id: detection distance in cm (a3+; firmware clamps 10–800, default 100). */
export const PARAM_THRESHOLD_CM = 0x0003;
/** param_id: radio set 1–3 → ch1/6/11 (g1, always-persist, reboot-to-apply). */
export const PARAM_SET_NUMBER = 0x0009;
/** param_id 0: restore ALL params to defaults, clearing NVS (Set 1 on next boot). */
export const PARAM_RESTORE_DEFAULTS = 0x0000;

/** param_id (g2): feedback beeps on/off (the start signal always sounds). */
export const PARAM_BUZZER_ENABLE = 0x000a;

/** ARM (0x38, g2) — bridge-only: the app's timing session is armed or not. */
export function buildArm(armed: boolean): Uint8Array {
  return new Uint8Array([V2Cmd.Arm, armed ? 1 : 0]);
}

/** BEEP (0x39, g2) — play a pattern on target gate(s). */
export function buildBeep(target: number, pattern: number): Uint8Array {
  return new Uint8Array([V2Cmd.Beep, target & 0xff, pattern & 0xff]);
}

function beepWithU32(target: number, pattern: number, v: number): Uint8Array {
  const f = new Uint8Array(7);
  f.set([V2Cmd.Beep, target & 0xff, pattern & 0xff]);
  putU32(f, 3, v >>> 0);
  return f;
}
/** BEEP 5 (b8) — the finish beep, 1 s after this instant in the gates' shared clock. */
export const buildFinishAt = (target: number, finishUs: number) => beepWithU32(target, BeepPattern.FinishAt, finishUs);
/** BEEP 16+ (b8) — play this sound as that event would, without saving it. */
export const buildTryBeep = (target: number, event: number, s: BeepSound) =>
  beepWithU32(target, BeepPattern.Try + event, packSound(s));

/** START_SIGNAL (0x3A, g2) — "set", a random wait in [minMs, maxMs], "go".
 *  maxMs 0 cancels a pending one. */
export function buildStartSignal(target: number, minMs: number, maxMs: number): Uint8Array {
  const a = minMs & 0xffff;
  const b = maxMs & 0xffff;
  return new Uint8Array([V2Cmd.StartSignal, target & 0xff, a & 0xff, a >>> 8, b & 0xff, b >>> 8]);
}

/** PREVIEW (0x3B, g2) — live distance preview on target gate(s). */
export function buildPreview(target: number, on: boolean): Uint8Array {
  return new Uint8Array([V2Cmd.Preview, target & 0xff, on ? 1 : 0]);
}

/** CLEAR_QUEUE (0x33) — target gate(s) empty the RAM event ring (session start). */
export function buildClearQueue(target: number): Uint8Array {
  return new Uint8Array([V2Cmd.ClearQueue, target & 0xff]);
}

/** SET_THRESHOLD (0x31) — target gate(s) set RAM threshold_cm. */
export function buildSetThreshold(target: number, distanceCm: number): Uint8Array {
  const d = distanceCm & 0xffff;
  return new Uint8Array([V2Cmd.SetThreshold, target & 0xff, d & 0xff, (d >>> 8) & 0xff]);
}

/** BUZZER_FIRE (0x32) — target gate drives the buzzer, emits BUZZER_FIRED. */
export function buildBuzzerFire(target: number, durationMs: number, pattern = 0): Uint8Array {
  const dur = durationMs & 0xffff;
  return new Uint8Array([V2Cmd.BuzzerFire, target & 0xff, dur & 0xff, (dur >>> 8) & 0xff, pattern & 0xff]);
}

/** ASSIGN_IDS (0x30) — count, then count×{mac:6, id:1}. The MAC list IS the
 *  targeting; each gate sets its id on a MAC match (§8). 2 gates = 16 bytes. */
export function buildAssignIds(entries: { mac: Uint8Array; id: number }[]): Uint8Array {
  const f = new Uint8Array(2 + entries.length * 7);
  f[0] = V2Cmd.AssignIds;
  f[1] = entries.length & 0xff;
  let p = 2;
  for (const e of entries) {
    f.set(e.mac.subarray(0, 6), p);
    f[p + 6] = e.id & 0xff;
    p += 7;
  }
  return f;
}

// ---------------------------------------------------------------------------
// Mode-1 run engine (APP-OWNED, §12) — pure, no React/BLE dependency
// ---------------------------------------------------------------------------

export type V2Run = {
  startGateId: number;
  finishGateId: number;
  startUs: number;
  finishUs: number;
  /** sdiff32(finishUs, startUs)/1000, rounded — wrap-safe across the ~71.6 min
   *  uint32 rollover. The number is only trustworthy when `synced` is true. */
  splitMs: number;
  /** Both gates in the shared clock? Cross-gate splits are withheld until true
   *  (§4). The start gate is the time master (always synced); the finish gate's
   *  flag comes from its STATUS_REPLY caps. */
  synced: boolean;
  startAtMs: number;
  finishAtMs: number;
};

/** Nobody covers a gate-to-gate distance in under 0.1 s: that is two beams tripped together.
 *  It is SAVED, but marked to be checked and kept out of bests (src/runs/flags.ts). */
export const MIN_SPLIT_MS = 100;
/** Two beams broken together can come out a hair backwards. Further back than this, a gate's
 *  clock restarted mid-run and there is no true time. Same limit as saSameClock in gate-g2. */
export const SAME_MOMENT_MS = 50;
export type SplitCheck = 'ok' | 'check' | 'no-sync';
export function judgeSplit(splitMs: number): SplitCheck {
  if (!Number.isFinite(splitMs) || splitMs <= -SAME_MOMENT_MS) return 'no-sync';
  return splitMs >= MIN_SPLIT_MS ? 'ok' : 'check';
}

export type V2EngineState = 'idle' | 'armed' | 'running';

/**
 * Mode 1: the first BEAM_BREAK on the start gate starts the run; the first
 * BEAM_BREAK on the finish gate completes it. BEAM_CLEAR is ignored. Additional
 * breaks on the active gate during a phase are ignored (edge pairing). The
 * caller arms the engine; on completion it returns to `idle` for the next arm.
 */
export class V2RunEngine {
  state: V2EngineState = 'idle';
  startGateId: number;
  finishGateId: number;
  /** Per-gate time-sync status, set from STATUS_REPLY caps. Unknown => false
   *  (withhold the split until a status confirms the gate is synced). */
  private synced = new Map<number, boolean>();
  private startUs = 0;
  private startAtMs = 0;
  /** Optional sink for completed runs (e.g. the dev comparison view). */
  onRun: ((run: V2Run) => void) | null = null;
  /** Fired when the run starts (armed → running), for a live timer. */
  onStart: ((startUs: number, startAtMs: number) => void) | null = null;

  constructor(startGateId = 1, finishGateId = 2) {
    this.startGateId = startGateId;
    this.finishGateId = finishGateId;
  }

  arm(): void {
    this.state = 'armed';
  }

  reset(): void {
    this.state = 'idle';
  }

  /** Record a gate's time-sync capability (from a STATUS_REPLY). */
  setSynced(gateId: number, synced: boolean): void {
    this.synced.set(gateId, synced);
  }

  /** Convenience: route a parsed frame. Status updates sync state; beam breaks
   *  drive the run engine. Returns a completed run if this frame finished one. */
  ingest(frame: V2Frame, atMs: number): V2Run | null {
    if (frame.kind === 'status') {
      this.setSynced(frame.gateId, frame.caps.timeSynced);
      return null;
    }
    if (frame.kind === 'beam' && frame.edge === 'break') {
      return this.onBeamBreak(frame.gateId, frame.micros, atMs);
    }
    return null; // clear/buzzer/button/heartbeat/pingReply are not run-driving here
  }

  onBeamBreak(gateId: number, micros: number, atMs: number): V2Run | null {
    if (this.state === 'armed' && gateId === this.startGateId) {
      this.startUs = micros;
      this.startAtMs = atMs;
      this.state = 'running';
      this.onStart?.(micros, atMs);
      return null;
    }
    if (this.state === 'running' && gateId === this.finishGateId) {
      const splitUs = sdiff32(micros, this.startUs);
      const run: V2Run = {
        startGateId: this.startGateId,
        finishGateId: this.finishGateId,
        startUs: this.startUs,
        finishUs: micros,
        splitMs: Math.round(splitUs / 1000),
        // start gate is the master (default true if we have no status for it)
        synced: (this.synced.get(this.startGateId) ?? true) && (this.synced.get(this.finishGateId) ?? false),
        startAtMs: this.startAtMs,
        finishAtMs: atMs,
      };
      this.state = 'idle';
      this.onRun?.(run);
      return run;
    }
    return null;
  }
}

// ---------------------------------------------------------------------------
// Runs started with a gate's own button (APP-OWNED)
// ---------------------------------------------------------------------------

export type StandaloneRun = {
  startGateId: number;
  finishGateId: number;
  startUs: number;
  finishUs: number;
  splitMs: number;
  synced: boolean;
  startAtMs: number;
  finishAtMs: number;
};

export type StandaloneState = 'idle' | 'armed' | 'running';

/** The gate ignores a second press this soon (SA_BTN_LOCK_MS). */
const PRESS_LOCK_MS = 500;
/** The gate gives up on a run with no finish after 30 s (standaloneTimeoutMs), plus slack. */
const GATE_RUN_MAX_MS = 31000;
/** How long a gate that cannot report its state (a3) is believed to be armed. */
const ARMED_MAX_MS = 5 * 60 * 1000;
/** A gate has to go on saying "not timing" for this long before it is believed. */
const IDLE_REPORT_MS = 1000;

/**
 * Follows the run a GATE is timing for itself, so it can be saved without anyone asking.
 * The pairing is the firmware's (`saOnEvent`): first break after the press starts it, first
 * break on the OTHER gate finishes it, same clock, same rounding, so the saved time is the
 * one on the gate's display.
 *
 * EVERY PRESS SENDS THE SAME MESSAGE, and most of them do not start a run: one dismisses a
 * result, one cancels. Saving is always on, so treating each press as a start would save a
 * "run" whenever someone pressed the button to clear the display and then walked back
 * through both gates. So this follows what the gate does with each press. Where it cannot
 * know (a cancel looks like a second try), it leans towards saving.
 *
 * Button 1 and button 2 look the same on this firmware, so a button 2 run is saved as its
 * gate-to-gate part.
 */
export class StandaloneObserver {
  state: StandaloneState = 'idle';
  private synced = new Map<number, boolean>();
  /** the gate whose button armed it */
  private owner = 0;
  /** gates still showing a result: their next press only dismisses it */
  private showing = new Set<number>();
  private actedAt = -Infinity;
  private idleSince: number | null = null;
  private startGateId = 0;
  private startUs = 0;
  private startAtMs = 0;
  onRun: ((run: StandaloneRun) => void) | null = null;

  setSynced(gateId: number, synced: boolean): void {
    this.synced.set(gateId, synced);
  }

  press(gateId: number, atMs: number): void {
    if (atMs - this.actedAt < PRESS_LOCK_MS) return;
    this.actedAt = atMs;
    this.idleSince = null;
    if (this.showing.delete(gateId)) return;
    if (this.state === 'running' && atMs - this.startAtMs <= GATE_RUN_MAX_MS) {
      if (gateId === this.owner) this.state = 'idle'; // the gate takes it as "cancel"
      return;
    }
    this.owner = gateId;
    this.state = 'armed';
  }

  /** GATE_INFO from a g2 gate: is it timing a run of its own? Ends one it gave up on. */
  gateSays(gateId: number, timing: boolean, atMs: number): void {
    if (this.state === 'idle' || gateId !== this.owner) return;
    if (timing) this.idleSince = null;
    else if (this.idleSince === null) this.idleSince = atMs;
    else if (atMs - this.idleSince >= IDLE_REPORT_MS) this.reset();
  }

  /** Another run has the gates. What their displays show does not change. */
  reset(): void {
    this.state = 'idle';
    this.idleSince = null;
  }

  /** The link ended, or a gate restarted: nothing is known about the displays either. */
  forget(): void {
    this.reset();
    this.showing.clear();
    this.actedAt = -Infinity;
  }

  /** Feed one BEAM edge. Returns a completed run if this finished one (also onRun).
   *  Unassigned gates are both id 0, so nothing completes before they have ids. */
  onBeam(edge: 'break' | 'clear', gateId: number, micros: number, atMs: number): StandaloneRun | null {
    if (edge !== 'break') return null;
    if (this.state === 'armed') {
      if (atMs - this.actedAt > ARMED_MAX_MS) {
        this.reset();
        return null;
      }
      this.startGateId = gateId;
      this.startUs = micros;
      this.startAtMs = atMs;
      this.state = 'running';
      return null;
    }
    if (this.state !== 'running' || gateId === this.startGateId) return null;
    const splitMs = Math.round(sdiff32(micros, this.startUs) / 1000);
    this.reset();
    if (splitMs > GATE_RUN_MAX_MS) return null; // the gate timed out first
    this.showing.add(this.owner);
    const run: StandaloneRun = {
      startGateId: this.startGateId,
      finishGateId: gateId,
      startUs: this.startUs,
      finishUs: micros,
      splitMs,
      // The gate only times a run of its own when both are synced, so trust that unless a
      // status says otherwise.
      synced: (this.synced.get(this.startGateId) ?? true) && (this.synced.get(gateId) ?? true),
      startAtMs: this.startAtMs,
      finishAtMs: atMs,
    };
    this.onRun?.(run);
    return run;
  }
}

// ---------------------------------------------------------------------------
// Start-signal run (g2, rev 3 start gate) — pure, no React/BLE dependency
// ---------------------------------------------------------------------------

export type SignalRun = {
  goUs: number;
  /** start-gate break, or null if the athlete never broke the start gate */
  gate1Us: number | null;
  finishUs: number;
  /** sound-travel compensation subtracted from the go instant, ms */
  soundCompMs: number;
  /** go -> start gate, compensated (reaction + first leg), ms; null if no gate-1 break */
  split1Ms: number | null;
  /** start gate -> finish gate, ms; null if no gate-1 break */
  split2Ms: number | null;
  /** go -> finish, compensated, ms */
  totalMs: number;
  synced: boolean;
  finishGateId: number;
};

export type SignalState = 'idle' | 'waiting' | 'running';

/**
 * The clock starts at the GO TONE, not at a beam. The start gate stamps
 * BUZZER_FIRED (flags bit0) in the shared clock at the instant the go tone
 * begins; the athlete hears it `distance / 343 m/s` later, so that much is added
 * to the go instant before anything is subtracted from it. A start-gate break
 * gives the first split; the finish-gate break ends the run. A start-gate break
 * BEFORE the go is ignored here — false-start handling is the screen's call.
 */
export class StartSignalEngine {
  state: SignalState = 'idle';
  startGateId: number;
  finishGateId: number;
  soundCompMs = 0;
  private synced = new Map<number, boolean>();
  private goUs = 0;
  private gate1Us: number | null = null;

  constructor(startGateId = 1, finishGateId = 2) {
    this.startGateId = startGateId;
    this.finishGateId = finishGateId;
  }

  arm(soundCompMs: number): void {
    this.soundCompMs = Math.max(0, soundCompMs);
    this.state = 'waiting';
    this.gate1Us = null;
  }

  reset(): void {
    this.state = 'idle';
    this.gate1Us = null;
  }

  setSynced(gateId: number, synced: boolean): void {
    this.synced.set(gateId, synced);
  }

  get goMicros(): number {
    return this.goUs;
  }

  /** Feed every parsed frame. Returns a completed run when this frame finished one. */
  ingest(frame: V2Frame): SignalRun | null {
    if (frame.kind === 'status') {
      this.setSynced(frame.gateId, frame.caps.timeSynced);
      return null;
    }
    if (frame.kind === 'buzzer') {
      if (this.state === 'waiting' && (frame.flags & BUZZER_FLAG_START_SIGNAL) !== 0) {
        this.goUs = frame.micros;
        this.state = 'running';
      }
      return null;
    }
    if (frame.kind !== 'beam' || frame.edge !== 'break' || this.state !== 'running') return null;
    if (frame.gateId === this.startGateId) {
      if (this.gate1Us === null) this.gate1Us = frame.micros;
      return null;
    }
    if (frame.gateId !== this.finishGateId) return null;
    const compUs = Math.round(this.soundCompMs * 1000);
    const heardUs = (this.goUs + compUs) >>> 0;
    const totalMs = Math.max(0, Math.round(sdiff32(frame.micros, heardUs) / 1000));
    const g1 = this.gate1Us;
    const run: SignalRun = {
      goUs: this.goUs,
      gate1Us: g1,
      finishUs: frame.micros,
      soundCompMs: this.soundCompMs,
      split1Ms: g1 === null ? null : Math.max(0, Math.round(sdiff32(g1, heardUs) / 1000)),
      split2Ms: g1 === null ? null : Math.max(0, Math.round(sdiff32(frame.micros, g1) / 1000)),
      totalMs,
      synced: (this.synced.get(this.startGateId) ?? true) && (this.synced.get(this.finishGateId) ?? false),
      finishGateId: this.finishGateId,
    };
    this.state = 'idle';
    this.gate1Us = null;
    return run;
  }
}
