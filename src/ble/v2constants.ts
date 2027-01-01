// EqualSplit BLE/wire contract v2 — the "write-once dumb gate" raw-event layer.
// Mirrors the firmware #defines and docs/BLE-CONTRACT.md §5. Kept SEPARATE from
// the v1 constants.ts so that, at cutover (§13), deleting the v1 layer is a clean
// file removal. The frame-type number space is globally disjoint from v1
// (v1 commands 0x01–0x06, events 0x10–0x15/0x1e), so both share the BLE channels
// during the phased migration.

export const PROTO_VERSION_V2 = 2;

// Reuses the v1 GATT service/characteristics (only the frame bytes differ).
// Re-exported here so the v2 layer never imports from the v1 constants module.
export { UUID } from './constants';

/** Event frame types (gate → phone), 0x01–0x0F. Byte 0 of a 7-byte event. */
export enum V2Evt {
  BeamBreak = 0x01,
  BeamClear = 0x02,
  BuzzerFired = 0x03,
  ButtonPress = 0x04,
  /** fw_ver 5: what a gate's own run is doing. See GateRunSays. */
  GateRun = 0x05,
}

/** Link / discovery, 0x20–0x2F. */
export enum V2Link {
  Heartbeat = 0x20,
  TimeSync = 0x21, // gate↔gate only, never relayed to the app
  /** g2 firmware: per-gate hardware revision, caps2, battery and flags. Sent
   *  gate↔gate every 2 s and relayed to the app. Older firmware never sends it. */
  GateInfo = 0x22,
  /** g2: one live distance reading, sent only while a preview is running. */
  Dist = 0x23,
}

/** Commands (phone → bridge; targeted ones relayed gate→gate), 0x30–0x3F. */
export enum V2Cmd {
  AssignIds = 0x30,
  SetThreshold = 0x31,
  BuzzerFire = 0x32,
  ClearQueue = 0x33,
  Ping = 0x34,
  GetStatus = 0x35,
  SetParam = 0x36,
  /** RUN_HINT — display-only: tells the gate a run is armed/disarmed so its OLED
   *  can mirror a live run. The gate derives NO timing/validity from it. */
  RunHint = 0x37,
  /** g2: the app's timing session is armed (1) or not (0). Bridge-only. Drives the
   *  gates' TF-Luna power saving; an app that never sends it keeps them at 250 Hz. */
  Arm = 0x38,
  /** g2: play a feedback pattern on target gate(s) (rev 3 boards). */
  Beep = 0x39,
  /** g2: "set ... go" with a random delay; the gate emits BUZZER_FIRED (flags
   *  bit0) at the go tone. */
  StartSignal = 0x3a,
  StartBeeps = 0x3c,
  /** g2: live distance preview on (1) / off (0); the gate stops after 5 s unrefreshed
   *  and never runs it while anything is timing. */
  Preview = 0x3b,
}

/** Replies (gate → phone), 0x40–0x4F. */
export enum V2Reply {
  PingReply = 0x40,
  StatusReply = 0x41,
}

/** gate_id targeting: 0 = unassigned, 1..0xFE = assigned, 0xFF = all gates. */
export const GATE_ID_UNASSIGNED = 0x00;
export const GATE_ID_ALL = 0xff;

/** STATUS_REPLY caps bitfield (§9). */
export const CAP_HAS_DISPLAY = 0x01;
export const CAP_HAS_BUTTONS = 0x02;
export const CAP_BUZZER_WIRED = 0x04;
export const CAP_TIME_SYNCED = 0x08;

export const BATTERY_NOT_SENSED = 0xff;

/** caps2 — g2's capability byte (STATUS_REPLY[9], GATE_INFO[4]). Absent on older
 *  firmware, which the app reads as "no capabilities". */
export const CAP2_BATTERY = 0x01;
export const CAP2_BUZZER = 0x02;
export const CAP2_LUNA_LOWPOWER = 0x04;
export const CAP2_START_SIGNAL = 0x08;
export const CAP2_ARM = 0x10;
export const CAP2_RANGE_PREVIEW = 0x20;
/** GATE_INFO [10] carries GI2_TIMING (gate-g2-b5 on). */
export const CAP2_TIMING_ACK = 0x40;
/** Settable beeps, and a finish beep timed from the shared clock (gate-g2-b8 on, rev 3). */
export const CAP2_BEEP_CONFIG = 0x80;

/** GATE_INFO / STATUS_REPLY[10] flags. */
export const GI_LOW_BATT = 0x01;
export const GI_PHONE = 0x02;
export const GI_APP_ARMED = 0x04;
export const GI_LEGACY_APP = 0x08;
export const GI_SA_ACTIVE = 0x10;
export const GI_LUNA_LOW = 0x20;
export const GI_BUZZER_ON = 0x40;
/** Not in power saving, but not confirmed at 250 Hz either. A rep waits for it. */
export const GI_LUNA_WAKING = 0x80;
/** GATE_INFO [10] flags2: the beam has read broken for 3 s — something is in front. */
export const GI2_BLOCKED = 0x01;
/** flags2: the gate knows something is being timed, so its sensor will not slow down. */
export const GI2_TIMING = 0x02;
/** TF-Luna strength that means overexposed (sunlight). */
export const LUNA_AMP_SATURATED = 65535;

/** BUZZER_FIRED flags: which beep of the start signal this was. Marks and set: fw_ver 5. */
export const BUZZER_FLAG_START_SIGNAL = 0x01;
export const BUZZER_FLAG_MARKS = 0x02;
export const BUZZER_FLAG_SET = 0x04;

/** The g2 firmware version (gate-g2-b14) that plays "on your marks", reports its own button
 *  runs, and has a ninth sound. All caps2 bits were taken, so the version says it. */
export const FW_MODE2 = 5;
/** gate-g2-b15: takes a start as a list of beeps and waits (START_BEEPS). */
export const FW_START_BEEPS = 6;

/** GATE_RUN [6]. */
export const GATE_RUN_B1_ARMED = 1;
export const GATE_RUN_B2_GO = 2;

/** BEEP patterns. */
export enum BeepPattern {
  /** Drop a finish beep the gate is still waiting to play (gate-g2-b7). */
  CancelFinish = 0,
  Armed = 1,
  /** gate-g2-b7 plays it about 1 s after the crossing that gate last saw. */
  Finish = 2,
  Error = 3,
  Chirp = 4,
  /** b8: followed by the finish instant (shared clock, u32); plays 1 s after it. */
  FinishAt = 5,
  /** b8: report every sound, one GATE_INFO each. */
  Report = 7,
  /** b8: this plus the event number, followed by a packed sound: play it, save nothing. */
  Try = 16,
}

/** Speed of sound: 1 / 343 m/s = 2.915 ms per metre of distance from the buzzer. */
export const SOUND_MS_PER_M = 2.915;
