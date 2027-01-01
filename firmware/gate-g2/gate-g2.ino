// ============================================================================
// EqualSplit — SYMMETRIC WRITE-ONCE GATE (v2 only)  — see docs/BLE-CONTRACT.md
// ----------------------------------------------------------------------------
// One binary, both gates. It:
//   * timestamps raw beam edges in a SHARED gate-network clock and BROADCASTS
//     them (every gate broadcasts its OWN events, spaced N-times for loss),
//   * relays every gate's events up to the app over BLE when a phone connects
//     (any gate can be the bridge — the one the phone happens to connect to),
//   * runs a lowest-MAC time-master election (symmetric TIME_SYNC),
//   * consumes the SAME event stream itself to time a run with NO phone
//     (standalone consumer, §12.1 — display gates only),
//   * accepts the frozen v2 command set incl. SET_PARAM (§8.1) with NVS persist.
// The app owns all meaning (modes, splits, timeouts). There is no v1 here.
//
// g2 (v3 board) adds, without changing any frame a3 gates or a3-era apps read:
//   * a hardware revision in NVS ("hw"/"rev", default 2), set once over USB serial
//     with `HWREV 3`. Rev 2 behaves as a3 did, except for TF-Luna power saving.
//   * rev 3: battery sense on GPIO34 (220k/220k), buzzer via LEDC on GPIO13.
//     Rev 3 never touches GPIO25; rev 2 never touches GPIO13 or GPIO34.
//   * TF-Luna 250 Hz verified at boot, power saving (10 Hz) only when nothing is
//     timing — see lunaWantLowPower() for the rule and why it is conservative.
//   * GATE_INFO 0x22 (gate<->gate, relayed to the app), ARM 0x38, BEEP 0x39,
//     START_SIGNAL 0x3A; three bytes appended to STATUS_REPLY. Old firmware drops
//     unknown types (default: break); old apps parse by minimum length.
//
// BUMP FW_BUILD every change. __DATE__/__TIME__ auto-update only on a REAL
// recompile, so a stale build cache is caught by an old compile timestamp.
#ifndef EQ_BAD_VERSION
#define FW_BUILD "gate-g2-b16-update (b15 + 8 sets + updates from the phone)"
#else
#define FW_BUILD "gate-g2-BAD-for-the-bench (must go back by itself)"
#endif
// Naming: field units run gate-g1-a3 ("a3" in comments below means that build).
// g2 bench builds are b1, b2, ... so they never read as the field firmware.
// (The unflashed g2 dev builds before b1 were called g2-a1..a3.)
// b13 is the 8-set build, which b14 and b15 do not contain. b16 has both, and updates.
// PARTITIONS: Minimal SPIFFS (1.9 MB app x2 for updates, 128 KB SPIFFS), from
// partitions.csv beside this file - the core copies it over whatever the IDE menu
// says. NVS (0x9000, 0x5000) and otadata (0xe000) sit at the SAME offsets as in the
// default table, so HWREV and every setting survive the switch, provided "Erase All
// Flash Before Sketch Upload" stays Disabled. The menu still sets the compile-time
// SIZE CHECK, so it must match - an #error, because the IDE hides #warning unless
// Preferences > Compiler warnings is raised, and a quiet mismatch is the failure:
#ifndef ARDUINO_PARTITION_min_spiffs
#error "Select Tools > Partition Scheme > Minimal SPIFFS (1.9MB APP with OTA/128KB SPIFFS)"
#endif
// ============================================================================

#include <Wire.h>
#include <U8g2lib.h>
#include <WiFi.h>
#include <esp_now.h>
#include <esp_mac.h>       // esp_efuse_mac_get_default() — factory MAC from eFuse
#include <esp_wifi.h>      // esp_wifi_set_channel() — pin the ESP-NOW channel
#include <Preferences.h>   // NVS wrapper for SET_PARAM persistence (§8.1)
#include <NimBLEDevice.h>  // "NimBLE-Arduino"
#include <esp_sleep.h>       // g2: was this boot a B1 wake?
#include <driver/rtc_io.h>   // g2: pull-up on the B1 wake pin during deep sleep
#include <esp_ota_ops.h>     // g2-b16: updates from the phone (gate_update.h)
#include <esp_partition.h>
#include <esp_timer.h>
#include <mbedtls/ecdsa.h>
#include <mbedtls/sha256.h>
struct UpdKeep;              // the IDE writes its list of functions here, above gate_update.h
#ifndef EQ_SIM
#include "update_key.h"      // who may sign one
#endif

// ESP-NOW peers must share ONE WiFi channel; a broadcast only reaches same-channel
// gates. Also disable modem-sleep: passive broadcast RX needs the radio awake
// (contract §15 — load-bearing, F1 proved omitting it silently kills the network).
//
// g1: the channel IS the set (docs/SETS-G1.md). Derived from params.setNumber at
// BOOT only (reboot-to-apply, contract §8.1 SET_NUMBER). There are three mutually
// non-overlapping 2.4 GHz channels legal worldwide (1, 6, 11), so sets take them in
// turn and SHARE them from Set 4 up: 1,4,7→ch1  2,5,8→ch6  3,6→ch11. What keeps sets
// apart is the membership filter (§5b), which goes by set number, not by channel.
// No runtime channel change ever: channel and peer registration cannot drift.
//
// TO ADD MORE SETS raise SET_MAX, here and in gate-g1/gate-g2 alike, and MAX_SETS in
// src/ble/sets.ts. Never renumber or move a set that has shipped: 1-3 are what a3 uses.
#ifndef SET_MAX
#define SET_MAX 8
#endif
static_assert(SET_MAX >= 3 && SET_MAX <= 255, "the set number travels in one byte");
uint8_t espnowChannel   = 1;   // set in setup() from params.setNumber
uint8_t bootedSetNumber = 1;   // the set we actually came up on (STATUS caps bits 4-6)
static uint8_t setToChannel(uint8_t s) {
  static const uint8_t CH[3] = {1, 6, 11};
  return CH[(s - 1) % 3];
}

// ===================== v2 wire constants (FROZEN, §5) =======================
#define V2_FW_VER 7   // g2 (v3 board). proto_ver stays 2: existing frames unchanged, new types added.
                      // 5: START_SIGNAL with "on your marks", GATE_RUN, a ninth sound.
                      // 6: START_BEEPS, and commands of up to CMD_BYTES_MAX bytes.
                      // 7: updates from the phone, and set numbers 1-8.
// Events 0x01-0x0F
#define V2_BEAM_BREAK    0x01
#define V2_BEAM_CLEAR    0x02
#define V2_BUZZER_FIRED  0x03
#define V2_BUTTON_PRESS  0x04
#define V2_GATE_RUN      0x05    // g2: this gate's own run, [6] = one of GR_*. Any bridge relays it, a3 too
#define GR_STOPPED 0             // cancelled or timed out. A finished run needs no message: its beams say it
#define GR_B1_ARMED 1            // button 1: the next crossing starts it
#define GR_B2_GO 2               // button 2 released; the stamp is the exact GO the display counts from
#define BF_GO 0x01               // BUZZER_FIRED flags: which beep of the start signal this is
#define BF_MARKS 0x02
#define BF_SET 0x04
#define BF_STEP_SHIFT 4          // bits 4-7: which step of START_BEEPS, from 1. 0 for a START_SIGNAL
// Link / discovery 0x20-0x2F
#define V2_HEARTBEAT     0x20
#define V2_TIME_SYNC     0x21
// Commands 0x30-0x3F
#define V2_ASSIGN_IDS    0x30
#define V2_SET_THRESHOLD 0x31
#define V2_BUZZER_FIRE   0x32
#define V2_CLEAR_QUEUE   0x33
#define V2_PING          0x34
#define V2_GET_STATUS    0x35
#define V2_SET_PARAM     0x36
#define V2_RUN_HINT      0x37    // display-only mirror arm/disarm hint (contract §8.2)
// Replies 0x40-0x4F
#define V2_PING_REPLY    0x40
#define V2_STATUS_REPLY  0x41
// TIME_SYNC subtypes — firmware-internal payload (type 0x21 frozen, payload not)
#define TS_PING 0x01
#define TS_PONG 0x02

#define GATE_ID_ALL 0xFF

// SET_PARAM param_ids (§8.1). Only the "wired" ones act; reserved ids are no-ops
// in THIS frozen firmware (the NUMBER is reserved so a future firmware could use it).
#define PID_RESTORE_DEFAULTS   0x0000
#define PID_BEAM_DEBOUNCE_US   0x0001
#define PID_THRESHOLD_CM       0x0003
#define PID_STANDALONE_TMO_MS  0x0004
#define PID_EVENT_REBROADCAST  0x0008
#define PID_SET_NUMBER         0x0009   // g1: radio set 1-3 → ch1/6/11; reboot-to-apply, always-persist
// g2 params: stored in their OWN NVS namespace ("eqx"), not in the a3 blob, whose
// size is pinned by static_assert for the f2->g1 migration.
#define PID_BUZZER_ENABLE      0x000A   // 0/1: feedback beeps (start signal always sounds)
#define PID_OLED_DIM_S         0x000B   // seconds idle before the OLED dims, 0 = never
#define PID_OLED_OFF_S         0x000C   // seconds idle before the OLED turns off, 0 = never
#define PID_AUTO_OFF_MIN       0x000D   // minutes idle before deep sleep, 0 = never (default)
// Not a setting: the rest of the frame, from [5], is a command to run. An a3 gate with the
// phone drops commands it does not know but passes every SET_PARAM on whole, so this is how
// START_SIGNAL gets through one. b14 on. An a3 gate passes on 32 bytes at most.
#define PID_COMMAND            0x00FF
// The same, from b15 on, and passed on as it came. Every build does that with this number, b14
// too (it drops a command it does not know out of 0x00FF), so a new command reaches the gate that
// knows it through any older one. START_BEEPS, and anything newer, goes this way.
#define PID_COMMAND_WHOLE      0x00FE
// 0x0010 + event: one beep's pitch, length and count, packed (soundPack). 0 = its default.
// Rev 3 only, and never while timing.
#define PID_BEEP_BASE          0x0010

// g2 frame types. Old firmware ignores all of these (v2HandleFrame / v2ExecCommand
// default: break); the old app's parser returns null for unknown types.
#define V2_GATE_INFO     0x22   // link: per-gate hw rev, caps2, battery, flags
#define V2_ARM           0x38   // cmd (bridge only): app timing session armed/disarmed
#define V2_BEEP          0x39   // cmd (targeted): play a feedback pattern
#define V2_START_SIGNAL  0x3A   // cmd (targeted): "set ... go", BUZZER_FIRED at go
#define V2_START_BEEPS   0x3C   // cmd (targeted): a start as a list of beeps and waits, the last one GO
#define V2_PREVIEW       0x3B   // cmd (targeted): live distance preview on/off
#define V2_DIST          0x23   // link: one live distance reading (preview only)
#define GATE_INFO_VER    1

// caps2 — the new capability byte (STATUS_REPLY[9], GATE_INFO[4]). The a3 caps byte
// is full, so these live in a byte old apps never read.
#define CAP2_BATTERY       0x01
#define CAP2_BUZZER        0x02
#define CAP2_LUNA_LOWPOWER 0x04
#define CAP2_START_SIGNAL  0x08
#define CAP2_ARM           0x10
#define CAP2_RANGE_PREVIEW 0x20   // PREVIEW 0x3B / DIST 0x23, and GATE_INFO[10] BLOCKED
#define CAP2_TIMING_ACK    0x40   // GATE_INFO[10] carries GI2_TIMING
#define CAP2_BEEP_CONFIG   0x80   // PID_BEEP_BASE, BEEP 5 / 7 / 16+, and GATE_INFO[11..15]

// GATE_INFO / STATUS_REPLY[10] flags.
#define GI_LOW_BATT    0x01
#define GI_PHONE       0x02   // a phone is connected to THIS gate (it is a bridge)
#define GI_APP_ARMED   0x04   // the connected app has armed a timing session
#define GI_LEGACY_APP  0x08   // a phone is connected that has never sent ARM (old app)
#define GI_SA_ACTIVE   0x10   // standalone / mirror run armed or running, or start signal
#define GI_LUNA_LOW    0x20   // this gate's TF-Luna is in power saving right now
#define GI_BUZZER_ON   0x40   // feedback beeps enabled
#define GI_LUNA_WAKING 0x80   // not in power saving, but not confirmed at 250 Hz either
// GATE_INFO [10] flags2 (the [8] flags byte is full)
#define GI2_BLOCKED    0x01   // the beam has read broken for BLOCKED_HOLD_MS: something is in front
#define GI2_TIMING     0x02   // this gate knows a run is armed or running here or on a partner, so its
                              // sensor will not slow down: the proof an arm waits for
#define GI2_CAN_UPDATE 0x04   // takes updates over UUID_UPDATE (b16 on)
#define GI2_UPDATING   0x08   // updating, or a new version is on trial: this gate cannot time now

// ===================== GATT (end-state, §3) =================================
#define UUID_SERVICE  "7E5D0001-9A1B-4C2D-8E3F-1A2B3C4D5E6F"
#define UUID_COMMAND  "7E5D0002-9A1B-4C2D-8E3F-1A2B3C4D5E6F"
#define UUID_EVENT    "7E5D0003-9A1B-4C2D-8E3F-1A2B3C4D5E6F"
#define UUID_UPDATE   "7E5D0006-9A1B-4C2D-8E3F-1A2B3C4D5E6F"   // g2-b16: gate_update.h
// (0004 LastResult / 0005 Status are v1-only and intentionally gone — the app
//  uses PING_REPLY 0x40 for the clock offset and STATUS_REPLY 0x41 for status.)

// ===================== hardware pins ========================================
#define LUNA_RX     16
#define LUNA_TX     17
#define BUTTON1_PIN 32   // v2 board: moved off strapping pin IO15
#define BUTTON2_PIN 4             // reserved (still emits BUTTON_PRESS)
#define BUZZER_PIN  25            // REV 2 ONLY: a3's declared buzzer pin, kept for rev 2 parity
#define BUZZER_PIN_V3 13          // REV 3: low-side MOSFET, active HIGH, external pulldown
#define BATT_PIN_V3   34          // REV 3: ADC1, cell / 2 through 220k/220k + 100nF
#ifndef EQ_CPU_80MHZ
#define EQ_CPU_80MHZ 0            // 80 MHz is OFF until LOOPSTAT on hardware shows it is safe
#endif
#define OLED_I2C_ADDR 0x3C

U8G2_SH1106_128X64_NONAME_F_HW_I2C u8g2(U8G2_R0, U8X8_PIN_NONE);
bool has_display = false;         // feature-detected in setup (§6)

// ===================== BLE state ============================================
NimBLECharacteristic* chEvent = nullptr;
NimBLECharacteristic* chUpdate = nullptr;
volatile bool bleConnected = false;
bool bleUp = false;               // it started advertising at power-up

// Deferred conn-param request (tight 15ms interval shrinks clock-sync error).
// Requesting inside onConnect broke the iOS link, so we DEFER and fire once from
// loop() after the link settles. updateConnParams only requests — a decline just
// keeps current params (no drop), so it is safe to fail.
volatile bool connParamPending = false;
uint16_t pendingConnHandle = 0;
unsigned long connParamDueMs = 0;
const unsigned long CONN_PARAM_DELAY_MS = 3000;

// ===================== identity & election =================================
uint8_t bcastMAC[] = {0xFF,0xFF,0xFF,0xFF,0xFF,0xFF};
uint8_t myMac[6]   = {0};
uint8_t v2GateId   = 0;           // 0 = unassigned until ASSIGN_IDS

// Lowest-MAC time-master election. MASTER (offset 0, always synced, answers
// TS_PING) if our MAC is the lowest we've heard, else FOLLOWER (pings the master,
// applies TS_PONG). Boot = master until a lower MAC's heartbeat demotes us.
volatile int32_t clkOffset = 0;
volatile bool    timeSynced = true;
bool     isMaster = true;
uint8_t  lowestMac[6] = {0};
uint32_t tsMinRtt = 0xFFFFFFFFUL;          // round trip of the sample in use
uint32_t tsCandRtt = 0xFFFFFFFFUL;         // best sample of the current 10 s window
int32_t  tsCandOff = 0;
uint32_t tsSeq = 0;
unsigned long lastTsPingMs = 0, lastTsResetMs = 0;

// g1-a2: membership + liveness (SETS-G1 §5b). The a1 bench test proved the
// channel is a FILTER (~25-40dB), not a wall — at close range the radio delivers
// FCS-valid frames from the other set's channel, which poisoned the count, the
// election (noteMac ate leaked heartbeats), and threatened standalone pairing.
// Fix: heartbeats carry the sender's set ([7], contract §10); receivers classify
// each MAC and drop every non-heartbeat frame from a non-member sender.
// TWO CLOCKS, deliberately separate: liveness (count/NO_GATE/refusal) uses the
// 5s window; classification (member vs foreign) is STICKY for the whole boot —
// sets can't change without a reboot (reboot-to-apply), so silence carries no
// classification information. A 6s-silent partner drops from the COUNT but its
// next frame still passes the FILTER; it can never be misread as foreign.
#define PEER_SLOTS 6                       // partner + strays + foreign-set gates
uint8_t       peerMacs[PEER_SLOTS][6];
uint8_t       peerSet[PEER_SLOTS];         // classified set (sticky; from heartbeats)
unsigned long peerLastMs[PEER_SLOTS];      // liveness stamp; 0 = empty slot
const unsigned long PEER_TIMEOUT_MS = 5000;

// ===================== runtime params + NVS persistence (§8.1) =============
struct Params {
  uint32_t beamDebounceUs;      // 0x0001
  uint16_t thresholdCm;         // 0x0003 (also settable via SET_THRESHOLD 0x31)
  uint32_t standaloneTimeoutMs; // 0x0004
  uint8_t  rebroadcastN;        // 0x0008 (total sends per event, incl. the first)
  uint8_t  setNumber;           // 0x0009 (g1) — occupies what was v1 zero-padding, so
                                //   every shared field keeps its offset (migration, §3)
};
Params params;
Preferences prefs;
#define PARAM_MAGIC 0x45510001UL      // 'EQ' + rev
#define PARAM_VER   2                 // 1 = f2-FROZEN blob (migrated on load, SETS-G1 §3)
struct PersistBlob { uint32_t magic; uint16_t ver; uint16_t crc; Params p; };
// The v1→v2 in-place migration relies on this exact layout; if either assert ever
// fires, the migration in paramsLoad() must be rewritten, not the assert deleted.
static_assert(sizeof(Params) == 16, "Params layout must match the f2 (v1) blob");
static_assert(sizeof(PersistBlob) == 24, "PersistBlob layout must match the f2 (v1) blob");

bool detectDisplay();
// ===================== g2: hardware revision, extra params ==================
uint8_t hwRev = 2;                 // NVS "hw"/"rev"; missing = 2 (every unit in the field)
struct ExtParams { uint8_t buzzerEnable; uint16_t oledDimS; uint16_t oledOffS; uint16_t autoOffMin; };
ExtParams xp = { 1, 60, 300, 0 };
void extParamsDefaults() { xp.buzzerEnable = 1; xp.oledDimS = 60; xp.oledOffS = 300; xp.autoOffMin = 0; }

// ===================== g2: TF-Luna command engine ==========================
// Benewake commands (from the TF-Luna manual, per Louis): frame rate 0x03, power
// saving 0x35. The reply echoes the setting. NEVER send save-settings (0x11): all
// of this is runtime only, so the sensor's flash is never written.
const uint8_t LUNA_RATE_250[6] = { 0x5A, 0x06, 0x03, 0xFA, 0x00, 0x5D };
const uint8_t LUNA_PS_ON_10[6] = { 0x5A, 0x06, 0x35, 0x0A, 0x00, 0x9F };
const uint8_t LUNA_PS_OFF[6]   = { 0x5A, 0x06, 0x35, 0x00, 0x00, 0x95 };
enum LunaPend { LP_NONE, LP_PS_ON, LP_PS_OFF, LP_RATE };
LunaPend lunaPend = LP_NONE;
unsigned long lunaPendMs = 0;
uint8_t  lunaTries = 0;
uint8_t  lunaPsOnFails = 0;        // consecutive PS-on failures; 3 = give up until reboot
bool     lunaLow = false;          // true only once PS-on is CONFIRMED by its echo
bool     lunaWaking = false;       // PS-off sent, full rate not yet confirmed
bool     lunaSlow = false;         // awake, but measured under 200 frames/s for 2 s (or silent)
bool     lunaLowOk = true;         // false after repeated PS-on failure (caps2 bit cleared)
bool     lunaRateOk = false;       // 250 Hz echo seen since the last wake / boot
uint8_t  lunaEcho[8]; uint8_t lunaEchoLen = 0; bool lunaEchoNew = false;
// frame parser state (readLuna is now a byte-wise state machine: 0x59 data frames
// and 0x5A command replies share the UART)
uint8_t  lunaBuf[16]; uint8_t lunaPos = 0; uint8_t lunaNeed = 0;
// rate measurement
uint32_t lunaFramesThisSec = 0, lunaFps = 0;
uint32_t lunaBytesNow = 0, lunaBadNow = 0, lunaBytesSec = 0, lunaBadSec = 0;   // for the LUNA test only
uint8_t  lunaSlowSecs = 0;         // consecutive 1 s windows under 200 frames at full rate
unsigned long lunaRepairMs = 0;
unsigned long lunaFpsWindowMs = 0;
unsigned long lunaWakeSentUs = 0, lunaLastFrameUs = 0;
uint16_t lunaFastRun = 0;          // consecutive frames < 6 ms apart since a wake
long     lunaLastWakeMs = -1;      // measured PS-off -> sustained 250 Hz, for LOOPSTAT
unsigned long lunaIdleSinceMs = 0; // when the power-saving conditions last became true
// last valid data frame, for the preview (detection never reads these)
uint16_t lunaLastDist = 0, lunaLastAmp = 0;
bool     lunaHaveFrame = false;

// ===================== g2: distance preview + blocked flag =================
// Preview: one DIST frame per sensor frame at the 10 Hz power-saving rate, or one
// every 100 ms at 250 Hz. Runs only while the app refreshes PREVIEW (5 s timeout,
// so a dead app stops it) and NEVER while anything is timing: timingActive()
// ends it at once, ARM included.
unsigned long previewUntilMs = 0, previewLastSentMs = 0;
const unsigned long PREVIEW_TTL_MS = 5000;
const unsigned long PREVIEW_PERIOD_MS = 100;
// Blocked: the beam has read broken, without a clear, for this long. Derived from
// the detection state itself, so it works at 10 Hz as at 250 Hz. It never touches
// a run; it is a flag the app shows, and it clears with the first clear.
unsigned long beamBrokenSinceMs = 0;
const unsigned long BLOCKED_HOLD_MS = 3000;
bool     gateBlocked = false;
uint8_t  lastInfoFlags2 = 0xFF;

// ===================== g2: app session (ARM), peers' info ==================
bool     appArmSeen = false;       // this phone connection has sent ARM at least once
bool     appArmed = false;
unsigned long appArmRefreshMs = 0;
const unsigned long APP_ARM_TTL_MS = 90000;   // app refreshes every 30 s; a killed app expires
bool     lastBleConnected = false;
uint8_t  peerInfoFlags[PEER_SLOTS];   // indexed like the peer table
uint8_t  peerInfoPct[PEER_SLOTS];
unsigned long peerInfoMs[PEER_SLOTS];
uint8_t  peerInfoCaps[PEER_SLOTS], peerInfoFlags2[PEER_SLOTS];
unsigned long peerFirstMs[PEER_SLOTS];
// A live partner that has sent no GATE_INFO for this long is older firmware (it sends one
// every 2 s), and older firmware never slows its sensor.
const unsigned long PEER_NO_INFO_MS = 8000;
const unsigned long PEER_INFO_FRESH_MS = 6000;
uint8_t  lastInfoFlags = 0xFF;
unsigned long lastInfoMs = 0, infoRepeatDueMs = 0;
const unsigned long GATE_INFO_PERIOD_MS = 2000;

// ===================== g2: battery (rev 3) =================================
uint32_t battAccum = 0; uint8_t battN = 0;
unsigned long battNextMs = 0;
float    battCal = 1.0f;           // meter / reading, NVS "hw"/"bcal", set by BATTCAL
float    battEmaMv = 0;            // smoothed CELL millivolts (pin x2)
uint16_t battMv = 0;               // published cell mV, 0 = no reading yet
uint8_t  battPct = 0xFF;           // published %, 0xFF = not sensed
bool     battLow = false;
unsigned long battLowBeepMs = 0;
struct BattShown { uint8_t pct; bool low; };   // what the display shows; pct 0xFF = nothing

// ===================== g2: buzzer (rev 3) ==================================
// Nine sounds. The app sets each one's pitch, length and count, and the gate keeps them.
// Loudness (PWM duty out of 1023; 511 is half on, the loudest there is) and the gap between
// beeps are fixed here. Every sound sets its own duty and pitch as it starts, so none can
// carry over to the next. The passive buzzer is rated at 2000 Hz: loudest there, much
// quieter away from it.
enum BeepEvent { EV_POWERON, EV_ARMED, EV_B2GO, EV_FINISH, EV_TIMEOUT, EV_LOWBAT, EV_SET, EV_GO, EV_MARKS, EV_COUNT };
const uint8_t EV_OLD_COUNT = 8;      // b8 to b12 know these. Stored apart, so an older build still reads its own
struct Sound { uint16_t hz; uint16_t ms; uint8_t n; };
const uint16_t LOUD  = 511;
const uint16_t MID   = 256;                                             // "on your marks" and "set": a little under go
const uint16_t QUIET = 102;                                             // 10%. Raise if too faint, lower if too loud
const uint16_t BUZZER_HZ = 2000;
const Sound EV_DEFAULT[EV_COUNT] = {
  {2000, 60, 1},  {2000, 80, 1},  {2000, 300, 1}, {2000, 120, 2},       // power-on, armed, B2 released, finish
  {2000, 400, 1}, {2000, 150, 3}, {2000, 100, 1}, {2000, 800, 1},       // timeout, low battery, "set", "go"
  {2000, 100, 1} };                                                     // "on your marks"
const Sound GO_BEFORE_B14 = {2000, 300, 1};
const uint16_t EV_DUTY[EV_COUNT]  = { QUIET, QUIET, LOUD, QUIET, QUIET, QUIET, MID, LOUD, MID };
const uint16_t EV_GAP_MS[EV_COUNT] = { 100, 100, 100, 60, 100, 100, 100, 100, 100 };
const uint16_t SND_HZ_MIN = 1000, SND_HZ_MAX = 4000, SND_MS_MIN = 30, SND_MS_MAX = 1000;
const uint8_t  SND_N_MAX = 5;
Sound    evSound[EV_COUNT];
uint8_t  infoEv = 0;               // the sound GATE_INFO describes next: they take turns
uint8_t  infoEvLeft = 0; unsigned long infoEvNextMs = 0;   // the app asked for all of them
// what is playing
bool     plOn = false, plSounding = false, plFirst = false;   // plFirst: start signal / BUZZER_FIRE, nothing may cut in
uint8_t  plLeft = 0;
uint16_t plDuty = 0, plMs = 0, plGapMs = 0, plHz = 0;         // plHz: what the PWM timer is set to
unsigned long plEndMs = 0;
// The finish beep waits, so nothing sounds as the runner crosses. Any new arm cancels it.
// Both gates play it, timed from the finish instant in the clock they share.
const unsigned long FINISH_BEEP_MS = 1000;
bool     finBeepPending = false;
unsigned long finBeepAtMs = 0;
unsigned long finBeepCmdMs = 0;    // last finish BEEP 2 taken from the app (it sends two copies); 0 = none
unsigned long lastBreakMs = 0;     // this gate's last beam break, for the beep only, never for a time
uint32_t finLastUs = 0; bool finLastValid = false;            // the finish already taken: later copies are ignored
uint32_t saFinishUs = 0;           // finish instant of this gate's own run
uint8_t  finTellLeft = 0; unsigned long finTellAtMs = 0;      // telling the partner, in three copies, starting
const unsigned long FIN_TELL_DELAY_MS = 100, FIN_TELL_GAP_MS = 60;   // once the crossing's own messages are out
// start signal
bool     ssPending = false;        // from START_SIGNAL to "go"
// One beep of a start, and the wait before it: random from minMs to maxMs, counted from the
// end of the beep before (the first from the command). The last one is GO.
struct StartStep { Sound snd; uint16_t duty, gapMs, minMs, maxMs; uint8_t bf; };
const uint8_t SS_MAX = 12;
StartStep ssStep[SS_MAX]; uint8_t ssCount = 0, ssNext = 0;
unsigned long ssAtMs = 0;          // when step ssNext sounds
uint8_t  ssSeq = 0; unsigned long ssSeqMs = 0; bool ssSeqValid = false;   // the app sends each start in copies
bool     ssFromPhone = false;      // this gate's phone asked for one: if it leaves, call it off

// ===================== g2: power, OLED, serial, loop stats ================
unsigned long lastActivityMs = 0;  // buttons, state changes, phone, ARM
uint8_t  oledLevel = 2;            // 2 = full, 1 = dim, 0 = off
char     serBuf[24]; uint8_t serPos = 0;
unsigned long loopLastUs = 0, loopMaxUs = 0;
// bring-up tests in progress (testService); 0 = not running
unsigned long btnTestEndMs = 0, watchEndMs = 0, watchLastMs = 0, oledTestEndMs = 0;
uint8_t  btnSeen = 0;              // bit0/1 = B1/B2 pressed, bit2/3 = released again

// ===================== beam / button / buzzer emit state ===================
bool v2LastBeam = false;
unsigned long v2DebounceUs = 0;
bool v2B1Last = false, v2B2Last = false;
unsigned long v2B1Deb = 0, v2B2Deb = 0;
bool buzzerOn = false;
unsigned long buzzerOffMs = 0;
unsigned long lastHeartbeatMs = 0;

// ===================== command handoff (NimBLE task -> loop) ===============
// A RING, not one slot: the app writes ARM + RUN_HINT + RUN_HINT back to back when a
// rep starts, and a loop pass can last several ms, so one slot silently dropped the
// earlier ones (a dropped ARM leaves the sensor free to go to 10 Hz mid-rep).
// Single producer (NimBLE task), single consumer (loop).
#define V2_CMD_SLOTS 12
#define CMD_BYTES_MAX 64            // one command, from the phone or the radio. It was 32 up to b14, and is in a3
uint8_t v2CmdBuf[V2_CMD_SLOTS][CMD_BYTES_MAX];
uint8_t v2CmdLen[V2_CMD_SLOTS];
volatile uint8_t v2CmdHead = 0, v2CmdTail = 0;

// ===================== inbound ESP-NOW staging =============================
#define V2_RX_SLOTS 8
uint8_t v2Rx[V2_RX_SLOTS][CMD_BYTES_MAX];
uint8_t v2RxLen[V2_RX_SLOTS];
uint8_t v2RxMac[V2_RX_SLOTS][6];           // g1: radio src_addr, for peer tracking
volatile uint8_t v2RxHead = 0, v2RxTail = 0;

// ===================== BLE relay ring (drains to app) ======================
#define V2_QUEUE_LEN 64
uint8_t evQ[V2_QUEUE_LEN][7];
volatile uint16_t evQHead = 0, evQTail = 0;

// ===================== received-event dedup (N-rebroadcast + relay) ========
#define SEEN_SLOTS 32
uint8_t seenKey[SEEN_SLOTS][6];   // type, gate_id, micros[4]
uint8_t seenIdx = 0;

// ===================== spaced event retransmit (§12.1.2) ===================
struct Reb { uint8_t f[7]; unsigned long dueMs; uint8_t left; bool active; };
#define REB_SLOTS 8
Reb rebRing[REB_SLOTS];
const unsigned long REB_SPACING_MS = 7;   // ~5-10ms so copies don't die together

// ===================== standalone consumer (§12.1 + Mode 1/2 + mirror) =====
enum SaState {
  SA_NO_GATE, SA_SYNCING, SA_READY,
  SA_STARTING,       // B1 pressed, waiting for both sensors to be at 250 Hz
  SA_ARMED,          // Mode 1 armed (B1)
  SA_RUNNING,        // Mode 1 running (also used for app-mirror runs)
  SA_M2_HOLD,        // Mode 2: B2 held, waiting for release-to-GO
  SA_M2_RUN1,        // Mode 2: GO fired, waiting for the first gate
  SA_M2_RUN2,        // Mode 2: first gate hit, waiting for the second
  SA_RESULT,         // result held (saIsM2 selects the layout)
  SA_TIMEOUT
};
SaState saState = SA_SYNCING;
bool     saMirror = false;        // true = app-driven run mirrored for display only
bool     saIsM2 = false;          // result layout: two-split (Mode 2) vs one (Mode 1)
bool     saStartLocal = false;    // origin of the start / first-gate edge
uint32_t saGoUs = 0;              // Mode 2 GO instant (button release), shared clock
uint32_t saStartUs = 0;           // Mode 1 start / Mode 2 first-gate instant
uint32_t saSplitMs = 0;           // Mode 1 total (also Mode 2 total)
uint32_t saSplit1Ms = 0, saSplit2Ms = 0;  // Mode 2 splits
unsigned long saTimeoutAtMs = 0;  // run give-up wall time
unsigned long saShownMs = 0;      // transient RESULT/TIMEOUT display start
unsigned long saBtnLockMs = 0;    // B1 post-action lockout (restores v1's 500ms feel)
unsigned long v2B2PressMs = 0;    // when B2 was pressed (for the Mode-2 hold detect)
unsigned long lastDisplayUpdate = 0;
char lastRender[32] = "";
const uint8_t OLED_STEPS = 16;             // 8 rows x 2 halves
uint8_t oledStep = OLED_STEPS;             // next piece to send; OLED_STEPS = nothing pending
const unsigned long SA_BTN_LOCK_MS = 500;          // v1 idle-lockout value
const unsigned long SA_M2_HOLD_MIN_MS = 300;       // min B2 hold before "release to start"
const unsigned long SA_RESULT_AUTOCLEAR_MS = 4000; // mirror result auto-return

// on-device recent runs (no DB without a phone) — v1's idle history
struct RunRec { bool isM2; uint32_t totalMs; uint32_t s1Ms; uint32_t s2Ms; };
#define RECENT_MAX 10
RunRec recent[RECENT_MAX];
uint16_t recentCount = 0;   // total pushed; display shows the last few, newest first

// ===================== forward declarations ================================
uint32_t rd32(const uint8_t* p);
unsigned long ageMs(unsigned long now, unsigned long stamp);
void putU32(uint8_t* b, uint32_t v);
int32_t  sdiff32(uint32_t a, uint32_t b);
uint32_t sharedMicros();
void notifyEvent(const uint8_t* payload, size_t plen);
uint16_t crc16(const uint8_t* d, size_t n);
uint32_t clampU32(uint32_t v, uint32_t lo, uint32_t hi);
void paramsSetDefaults();
void clampParams();
void paramsLoad();
void paramsSave();
void paramsRestoreDefaults();
void applyParam(uint16_t pid, uint32_t val);
bool readLuna(int16_t &dist);
void setLunaFrameRate(uint8_t fps);
void v2Enqueue7(const uint8_t* f);
void v2EmitLocalEvent(uint8_t type, uint32_t sharedUs, uint8_t flags);
void v2ServiceQueue();
void rebSchedule(const uint8_t* f, uint8_t copies);
void rebService(unsigned long now);
void v2BeamDetect(int16_t dist, unsigned long nowUs);
void v2ServiceButtons(unsigned long nowMs);
void v2FireBuzzer(uint16_t durMs);
void v2ServiceBuzzer(unsigned long nowMs);
void v2ServiceHeartbeat(unsigned long nowMs);
void v2SendPingReply(uint32_t appMicros);
void v2SendStatusSelf();
void v2SendPong(const uint8_t* pingFrame);
void v2ApplyPong(const uint8_t* f);
void v2ServiceTimeSync(unsigned long nowMs);
void updateElection();
void noteMac(const uint8_t* mac);
bool v2SeenEvent(const uint8_t* f);
uint8_t v2QueueDepth();
void v2Rebroadcast(const uint8_t* f, uint8_t len);
void v2DoAssignIds(const uint8_t* f, uint8_t len);
void v2DoSetParam(const uint8_t* f, uint8_t len);
void v2ExecCommand(const uint8_t* f, uint8_t len, bool fromBle);
void v2HandleCommand();
void v2HandleFrame(const uint8_t* f, uint8_t len);
void v2StageInbound(const uint8_t* d, int len, const uint8_t* srcMac);
void v2ProcessInbound();
int findPeer(const uint8_t* mac);
void notePeerHeartbeat(const uint8_t* mac, uint8_t set, unsigned long now);
int8_t peerVerdict(const uint8_t* mac, unsigned long now);
uint8_t otherGateCount(unsigned long now);
void saGo(SaState s);
void saOnB1(unsigned long nowMs);
void saOnB2Release();
void saOnRunHint(bool armed);
void pushRecentRun(bool isM2, uint32_t totalMs, uint32_t s1, uint32_t s2);
void saOnEvent(uint8_t type, bool local, uint32_t us);
void saService(unsigned long now);
void saRender();
void oledPump();
bool detectDisplay();
void setupBLE();
void serviceConnParam();
// g2
void hwRevLoad();
void extParamsLoad();
void extParamsSave();
uint8_t caps2();
uint8_t gateInfoFlags();
void lunaSend(const uint8_t* cmd, LunaPend what);
void lunaBootInit();
void lunaWake();
void lunaService(unsigned long nowMs);
bool lunaWantLowPower(unsigned long nowMs);
bool lunaAtFull();
uint8_t saSlowSensors(unsigned long nowMs, bool confirmed);
bool timingActive(unsigned long nowMs);
void lunaOnDataFrame(unsigned long nowUs);
void battService(unsigned long nowMs);
uint8_t battPercentFromMv(uint16_t mv);
void buzzPlay(uint8_t ev, bool force);
void buzzStart(const Sound& snd, uint16_t duty, uint16_t gapMs, bool first);
void buzzStop();
uint32_t soundPack(const Sound& snd);
bool soundUnpack(uint32_t v, Sound& snd);
void soundsDefault();
void soundsSave();
void finishBeepAtShared(uint32_t us);
void finishBeepAt(unsigned long atMs);
void finishBeepCancel();
void finishBeepFromApp(unsigned long nowMs);
void buzzService(unsigned long nowMs);
StartStep startStep(uint8_t ev, uint16_t minMs, uint16_t maxMs, uint8_t bf);
bool startBeepsRead(const uint8_t* f, uint8_t len, StartStep* to);
void startSignalBegin(const StartStep* steps, uint8_t count);
bool startIsCopy(uint8_t seq);
uint32_t startWaitMs(const StartStep& s);
void startSignalCancel();
void startSignalPhoneLeft();
void startSignalService(unsigned long nowMs);
void notePeerInfo(const uint8_t* src, const uint8_t* f, uint8_t len);
void gateInfoService(unsigned long nowMs);
void sendGateInfo();
void oledService(unsigned long nowMs);
void autoOffService(unsigned long nowMs);
void serialService();
void markActivity();
void oledWakeNow();
void previewService(unsigned long nowMs);
bool saIsActive();

#include "gate_update.h"     // updates from the phone. Uses prefs, rd32, putU32, and the updHost... functions below

// ===================== small utilities =====================================
// Milliseconds since `stamp`, or 0 if the stamp is NEWER than `now`. loop() reads
// `now` once at the top; a stamp taken later in the same pass (a beam, a button, a
// partner's frame) can be 1 ms ahead of it, and a plain unsigned `now - stamp` is
// then 4 billion: a gate that just saw a beam read as idle for 49 days, a partner
// just heard from as long gone. Use this for every "how long ago" test.
unsigned long ageMs(unsigned long now, unsigned long stamp) {
  long d = (long)(now - stamp);
  return d < 0 ? 0UL : (unsigned long)d;
}
uint32_t rd32(const uint8_t* p) {
  return (uint32_t)p[0] | ((uint32_t)p[1] << 8) | ((uint32_t)p[2] << 16) | ((uint32_t)p[3] << 24);
}
void putU32(uint8_t* b, uint32_t v) {
  b[0] = v & 0xFF; b[1] = (v >> 8) & 0xFF; b[2] = (v >> 16) & 0xFF; b[3] = (v >> 24) & 0xFF;
}
// Wrap-safe signed modular subtraction (§11.1). Correct for any true interval
// < 2^31 us (~35.8 min), even across the ~71.6-min micros wrap.
int32_t sdiff32(uint32_t a, uint32_t b) { return (int32_t)(a - b); }
// Local micros mapped into the shared gate-network clock. Master: clkOffset 0.
uint32_t sharedMicros() { return (uint32_t)micros() + (uint32_t)clkOffset; }
uint32_t clampU32(uint32_t v, uint32_t lo, uint32_t hi) { return v < lo ? lo : (v > hi ? hi : v); }

uint16_t crc16(const uint8_t* d, size_t n) {
  uint16_t crc = 0xFFFF;
  for (size_t i = 0; i < n; i++) {
    crc ^= (uint16_t)d[i] << 8;
    for (int b = 0; b < 8; b++) crc = (crc & 0x8000) ? (uint16_t)((crc << 1) ^ 0x1021) : (uint16_t)(crc << 1);
  }
  return crc;
}

void notifyEvent(const uint8_t* payload, size_t plen) {
  if (!chEvent || !bleConnected) return;
  chEvent->setValue(payload, plen);
  chEvent->notify();
}

// ===================== params + NVS (§8.1) =================================
void paramsSetDefaults() {
  params.beamDebounceUs      = 15000;
  params.thresholdCm         = 100;
  params.standaloneTimeoutMs = 30000;
  params.rebroadcastN        = 2;
  params.setNumber           = 1;      // factory / RESTORE_DEFAULTS → Set 1 (ch1), zero-config
}
// Clamp on EVERY apply path — SET_PARAM write AND NVS load — so a structurally
// valid but garbage persisted value degrades to a boundary, never out of spec.
void clampParams() {
  params.beamDebounceUs      = clampU32(params.beamDebounceUs, 1000, 200000);
  params.thresholdCm         = (uint16_t)clampU32(params.thresholdCm, 10, 800);
  params.standaloneTimeoutMs = clampU32(params.standaloneTimeoutMs, 3000, 600000);
  params.rebroadcastN        = (uint8_t)clampU32(params.rebroadcastN, 1, 5);
  params.setNumber           = (uint8_t)clampU32(params.setNumber, 1, SET_MAX);   // garbage → legal channel
}
// Arduino core runs nvs_flash_init (with erase-on-error) before setup(), so
// partition-level self-heal is handled. We add a magic+version+CRC blob so we
// never trust NVS bytes that aren't provably ours → fall back to defaults.
// g1: accepts ver 1 (f2-FROZEN) AND ver 2 blobs. Both share magic, CRC algorithm,
// size, and every shared field offset (setNumber sits in v1's zero-padding — see
// the static_asserts). A v1 blob is MIGRATED: tuned params kept, setNumber
// defaulted to 1, then re-saved once as ver 2 so the upgrade is one-shot
// (SETS-G1 §3, per Louis: don't silently wipe tuned units on reflash).
void paramsLoad() {
  paramsSetDefaults();
  bool migrate = false;
  if (!prefs.begin("gate", true)) { return; }   // namespace missing → defaults
  PersistBlob b;
  size_t got = prefs.getBytes("params", &b, sizeof(b));
  prefs.end();
  if (got != sizeof(b)) return;
  uint16_t stored = b.crc; b.crc = 0;
  if (b.magic != PARAM_MAGIC || crc16((uint8_t*)&b, sizeof(b)) != stored) return;
  if (b.ver != PARAM_VER && b.ver != 1) return; // unknown future version → defaults
  params = b.p;
  if (b.ver == 1) { params.setNumber = 1; migrate = true; }
  clampParams();
  if (migrate) {
    paramsSave();                               // one-shot rewrite as a ver-2 blob
    Serial.println("[param] migrated f2 (v1) blob — tuned params kept, set=1");
  }
}
void paramsSave() {
  PersistBlob b;
  memset(&b, 0, sizeof(b));                       // deterministic padding for CRC
  b.magic = PARAM_MAGIC; b.ver = PARAM_VER; b.p = params; b.crc = 0;
  b.crc = crc16((uint8_t*)&b, sizeof(b));
  if (!prefs.begin("gate", false)) return;
  prefs.putBytes("params", &b, sizeof(b));
  prefs.end();
  Serial.println("[param] persisted to NVS");
}
void paramsRestoreDefaults() {
  paramsSetDefaults();
  if (prefs.begin("gate", false)) { prefs.remove("params"); prefs.end(); }
  Serial.println("[param] restored defaults (NVS cleared)");
}
void applyParam(uint16_t pid, uint32_t val) {
  switch (pid) {
    case PID_BEAM_DEBOUNCE_US:  params.beamDebounceUs = val; break;
    case PID_THRESHOLD_CM:      params.thresholdCm = (uint16_t)val; break;
    case PID_STANDALONE_TMO_MS: params.standaloneTimeoutMs = val; break;
    case PID_EVENT_REBROADCAST: params.rebroadcastN = (uint8_t)val; break;
    case PID_SET_NUMBER:                           // takes effect NEXT boot
      // REFUSED, not clamped: a3/a4 turn "Set 4" into Set 3, onto a working pair.
      if (val < 1 || val > SET_MAX) return;
      params.setNumber = (uint8_t)val; break;
    default: return;                               // reserved / unknown = no-op
  }
  clampParams();
  Serial.printf("[param] set 0x%04X = %lu\n", pid, (unsigned long)val);
}

// ===================== Luna UART ===========================================
// a3's blocking setter, kept only for reference by name: g2 never calls it. The
// boot path uses lunaBootInit() (verified), runtime uses lunaSend() (non-blocking).
void setLunaFrameRate(uint8_t fps) {
  uint8_t cmd[] = {0x5A, 0x06, 0x03, fps, 0x00, 0x00};
  uint16_t sum = 0;
  for (int i = 0; i < 5; i++) sum += cmd[i];
  cmd[5] = sum & 0xFF;
  Serial2.write(cmd, 6);
  delay(100);
}
// Byte-wise frame parser. Two frame kinds share the UART:
//   data   59 59 Dist_L Dist_H Amp_L Amp_H Temp_L Temp_H Sum   (9 bytes)
//   reply  5A Len ID ... Sum                                   (Len bytes)
// a3 only knew data frames and threw away everything else, so a command echo was
// invisible. Never blocks: it consumes what is in the UART buffer and returns.
// The beam timestamp is still micros() at the moment a data frame completes here,
// exactly as in a3 (v2BeamDetect is called by the loop with the same micros()).
bool readLuna(int16_t &dist) {
  while (Serial2.available() > 0) {
    uint8_t c = (uint8_t)Serial2.read();
    lunaBytesNow++;
    if (lunaPos == 0) {
      if (c == 0x59 || c == 0x5A) { lunaBuf[0] = c; lunaPos = 1; lunaNeed = (c == 0x59) ? 9 : 0; }
      continue;
    }
    if (lunaPos == 1) {
      if (lunaBuf[0] == 0x59) {
        if (c != 0x59) {                          // not a data frame after all
          if (c == 0x5A) { lunaBuf[0] = c; lunaPos = 1; lunaNeed = 0; } else lunaPos = 0;
          continue;
        }
      } else {                                    // reply: second byte is the length
        if (c < 4 || c > sizeof(lunaBuf)) { lunaPos = 0; continue; }
        lunaNeed = c;
      }
      lunaBuf[1] = c; lunaPos = 2;
      continue;
    }
    lunaBuf[lunaPos++] = c;
    if (lunaPos < lunaNeed) continue;
    uint8_t sum = 0;
    for (uint8_t i = 0; i + 1 < lunaNeed; i++) sum += lunaBuf[i];
    bool ok = (sum == lunaBuf[lunaNeed - 1]);
    uint8_t kind = lunaBuf[0];
    uint8_t n = lunaNeed;
    lunaPos = 0;
    if (!ok) { lunaBadNow++; continue; }
    if (kind == 0x59) {
      dist = lunaBuf[2] | (lunaBuf[3] << 8);
      lunaLastDist = (uint16_t)dist;
      lunaLastAmp = (uint16_t)(lunaBuf[4] | (lunaBuf[5] << 8));
      lunaHaveFrame = true;
      lunaOnDataFrame(micros());
      return true;
    }
    memcpy(lunaEcho, lunaBuf, n < sizeof(lunaEcho) ? n : sizeof(lunaEcho));
    lunaEchoLen = n; lunaEchoNew = true;
  }
  return false;
}

// ===================== ESP-NOW callbacks ===================================
volatile bool radioSent = false;     // a frame has really gone out: the radio works (gate_update.h)
void onDataSent(const wifi_tx_info_t *info, esp_now_send_status_t status) { (void)info; if (status == ESP_NOW_SEND_SUCCESS) radioSent = true; }
void onDataRecv(const esp_now_recv_info_t *info, const uint8_t *data, int len) {
  v2StageInbound(data, len, info->src_addr);   // src MAC rides along for peer tracking
}

// ===================== event emit ==========================================
uint8_t v2QueueDepth() { return (uint8_t)((evQHead - evQTail + V2_QUEUE_LEN) % V2_QUEUE_LEN); }

void v2Enqueue7(const uint8_t* f) {
  memcpy(evQ[evQHead], f, 7);
  uint16_t nh = (evQHead + 1) % V2_QUEUE_LEN;
  if (nh == evQTail) evQTail = (evQTail + 1) % V2_QUEUE_LEN;   // drop oldest
  evQHead = nh;
}

// A locally-detected event: queue for BLE relay, broadcast to peers (copy 1 now,
// copies 2..N spaced), and feed our own standalone consumer (local origin).
void v2EmitLocalEvent(uint8_t type, uint32_t sharedUs, uint8_t flags) {
  uint8_t f[7];
  f[0] = type; f[1] = v2GateId; putU32(&f[2], sharedUs); f[6] = flags;
  v2Enqueue7(f);
  esp_now_send(bcastMAC, f, 7);
  rebSchedule(f, params.rebroadcastN > 0 ? (uint8_t)(params.rebroadcastN - 1) : 0);
  saOnEvent(type, true, sharedUs);
}

void v2ServiceQueue() {
  if (!bleConnected) return;
  uint8_t budget = 12;
  while (evQTail != evQHead && budget--) {
    notifyEvent(evQ[evQTail], 7);
    evQTail = (evQTail + 1) % V2_QUEUE_LEN;
  }
}

void rebSchedule(const uint8_t* f, uint8_t copies) {
  if (copies == 0) return;
  for (int i = 0; i < REB_SLOTS; i++) {
    if (!rebRing[i].active) {
      memcpy(rebRing[i].f, f, 7);
      rebRing[i].dueMs = millis() + REB_SPACING_MS;
      rebRing[i].left = copies;
      rebRing[i].active = true;
      return;
    }
  }
  // ring full: drop the extra copies (best-effort; the first copy already went)
}
void rebService(unsigned long now) {
  for (int i = 0; i < REB_SLOTS; i++) {
    if (rebRing[i].active && (long)(now - rebRing[i].dueMs) >= 0) {
      esp_now_send(bcastMAC, rebRing[i].f, 7);
      if (--rebRing[i].left == 0) rebRing[i].active = false;
      else rebRing[i].dueMs = now + REB_SPACING_MS;
    }
  }
}

// Always-on beam edge detector — emits BOTH edges, mode-free.
void v2BeamDetect(int16_t dist, unsigned long nowUs) {
  if (updBusy()) return;                           // a flash write may have held this pass up: no stamp beats a late one
  bool beam = (dist > 0 && dist <= (int)params.thresholdCm);
  if (beam != v2LastBeam && (nowUs - v2DebounceUs) > params.beamDebounceUs) {
    v2DebounceUs = nowUs;
    v2LastBeam = beam;
    v2EmitLocalEvent(beam ? V2_BEAM_BREAK : V2_BEAM_CLEAR, sharedMicros(), 0);
    markActivity();                                // after the stamp: wakes the OLED
    beamBrokenSinceMs = beam ? millis() : 0;       // g2: for the blocked flag only
    if (beam) lastBreakMs = beamBrokenSinceMs;     // g2: for the finish beep only
  }
}

// Physical buttons → BUTTON_PRESS (frozen §7, flags 0). B1 also drives the local
// standalone consumer (arm/cancel/re-arm); B2 is reserved but still emits.
void v2ServiceButtons(unsigned long nowMs) {
  // B1: emit BUTTON_PRESS + Mode-1 arm/cancel (edge-debounced; lockout inside saOnB1).
  bool b1 = (digitalRead(BUTTON1_PIN) == LOW);
  if (b1 && !v2B1Last && (nowMs - v2B1Deb) > 200) {
    v2B1Deb = nowMs;
    markActivity();
    v2EmitLocalEvent(V2_BUTTON_PRESS, sharedMicros(), 0);
    saOnB1(nowMs);
  }
  v2B1Last = b1;

  // B2: emit on press; a >=300ms hold in READY arms Mode 2 (release = GO). The
  // hold requirement stops a stray B2 tap from starting a Mode-2 run. A B2 tap
  // also dismisses a result (v1 parity: B1 OR B2 leaves the result).
  bool b2 = (digitalRead(BUTTON2_PIN) == LOW);
  if (b2 && !v2B2Last && (nowMs - v2B2Deb) > 200) {   // press edge
    v2B2Deb = nowMs; v2B2PressMs = nowMs;
    markActivity();
    v2EmitLocalEvent(V2_BUTTON_PRESS, sharedMicros(), 0);
    if (saState == SA_RESULT && (long)(nowMs - saBtnLockMs) >= 0) {
      saGo(SA_READY); saBtnLockMs = nowMs + SA_BTN_LOCK_MS;
    }
  }
  if (b2 && saState == SA_READY && !ssPending && !updBusy() && (nowMs - v2B2PressMs) >= SA_M2_HOLD_MIN_MS) {
    // saMirror stays set after an app run has been shown: this run is the gate's own, so it beeps
    if (otherGateCount(nowMs) <= 1) { saMirror = false; saGo(SA_M2_HOLD); }   // held long enough: release to start
  }                                                    // (stray on channel → refuse, SETS-G1 §5)
  if (!b2 && v2B2Last && saState == SA_M2_HOLD) {      // release edge -> GO
    saOnB2Release();
  }
  v2B2Last = b2;
}

void v2FireBuzzer(uint16_t durMs) {
  if (updBusy()) return;
  if (hwRev >= 3) {                       // rev 3: a tone on GPIO13, never a DC level
    buzzStart({BUZZER_HZ, durMs, 1}, QUIET, 0, true);
    v2EmitLocalEvent(V2_BUZZER_FIRED, sharedMicros(), 0);   // GO reference, at fire
    return;
  }
  digitalWrite(BUZZER_PIN, HIGH);         // rev 2: exactly a3
  buzzerOn = true;
  buzzerOffMs = millis() + durMs;
  v2EmitLocalEvent(V2_BUZZER_FIRED, sharedMicros(), 0);   // GO reference, at fire
}
void v2ServiceBuzzer(unsigned long nowMs) {
  if (hwRev >= 3) return;                 // rev 3 is serviced by buzzService()
  if (buzzerOn && (long)(nowMs - buzzerOffMs) >= 0) { digitalWrite(BUZZER_PIN, LOW); buzzerOn = false; }
}

// Self-heartbeat: broadcast (election + peer discovery) + relay to app.
void v2ServiceHeartbeat(unsigned long nowMs) {
  unsigned long iv = (v2GateId == 0) ? 1000UL : 5000UL;
  if ((long)(nowMs - lastHeartbeatMs) < (long)iv) return;
  lastHeartbeatMs = nowMs;
  uint8_t f[9];
  f[0] = V2_HEARTBEAT; memcpy(&f[1], myMac, 6);
  f[7] = bootedSetNumber;                  // membership tag (contract §10, g1-a2)
  f[8] = SET_MAX;                          // highest set this build accepts; absent = 3
  esp_now_send(bcastMAC, f, 9);
  notifyEvent(f, 9);
}

void v2SendPingReply(uint32_t appMicros) {
  uint8_t f[9];
  f[0] = V2_PING_REPLY; putU32(&f[1], appMicros); putU32(&f[5], sharedMicros());
  notifyEvent(f, 9);   // PING is bridge-only, so the connected gate always answers
}

// STATUS_REPLY: if we are the connected bridge, notify the app directly; if we
// are a remote target, broadcast so the bridge relays it (§8 relay model).
// g2: [4] is the real battery % on rev 3 (the contract reserved it for exactly
// this), caps bit2 buzzer_wired is set on rev 3, and THREE bytes are appended:
// [8] hw_rev, [9] caps2, [10] flags. Old apps parse STATUS_REPLY by minimum length
// (>= 8) and never see the tail; an a3 bridge relays only the first 8 bytes, which
// the new app reads as "no capabilities" — the safe answer.
void v2SendStatusSelf() {
  uint8_t f[11];
  f[0] = V2_STATUS_REPLY; f[1] = v2GateId;
  f[2] = params.thresholdCm & 0xFF; f[3] = (params.thresholdCm >> 8) & 0xFF;
  f[4] = (hwRev >= 3) ? battPct : 0xFF;   // battery: rev 3 only; 0xFF = not sensed
  f[5] = v2QueueDepth();
  f[6] = V2_FW_VER;
  uint8_t caps = 0x02;               // bit1 has_buttons (assumed on our units)
  if (has_display) caps |= 0x01;     // bit0 has_display (feature-detected)
  if (hwRev >= 3)  caps |= 0x04;     // bit2 buzzer_wired (rev 3 board)
  if (timeSynced)  caps |= 0x08;     // bit3 time_synced
  caps |= (uint8_t)((bootedSetNumber & 0x07) << 4);        // bits4-6: ACTIVE set, low 3 bits (whole number: HEARTBEAT [7])
  if (params.setNumber != bootedSetNumber) caps |= 0x80;   // bit7: reboot pending
  f[7] = caps;
  f[8] = hwRev;
  f[9] = caps2();
  f[10] = gateInfoFlags();
  if (bleConnected) notifyEvent(f, sizeof(f));
  else esp_now_send(bcastMAC, f, sizeof(f));
}

// Master answers a follower's TIME_SYNC ping with our local micros as t2.
void v2SendPong(const uint8_t* pingFrame) {
  uint8_t f[14];
  f[0] = V2_TIME_SYNC; f[1] = TS_PONG;
  memcpy(&f[2], &pingFrame[2], 4);     // echo seq
  memcpy(&f[6], &pingFrame[6], 4);     // echo t1
  putU32(&f[10], (uint32_t)micros());  // t2 (master local == shared clock)
  esp_now_send(bcastMAC, f, 14);
}
// Follower: apply a master's TS_PONG (min-RTT filtered) → shared-clock offset.
void v2ApplyPong(const uint8_t* f) {
  uint32_t seq = rd32(&f[2]);
  if (seq != tsSeq) return;
  uint32_t t1 = rd32(&f[6]);
  uint32_t t2 = rd32(&f[10]);
  uint32_t t4 = (uint32_t)micros();
  uint32_t rtt = (uint32_t)(t4 - t1);
  if (rtt > 50000UL) return;
  int32_t off = (int32_t)(t2 - (t1 + rtt / 2));
  if (rtt < tsCandRtt) { tsCandRtt = rtt; tsCandOff = off; }        // best of this window
  // A sample is wrong by at most rtt/2, so two that disagree by more than both can
  // explain (plus drift) mean the MASTER'S CLOCK RESTARTED (battery swap): take the
  // new one now instead of running on the dead clock until a quicker reply turns up.
  int32_t jump = off - clkOffset; if (jump < 0) jump = -jump;
  bool restarted = timeSynced && (uint32_t)jump > (rtt + tsMinRtt) / 2 + 2000;
  if (!timeSynced || rtt < tsMinRtt || restarted) {
    if (restarted) { tsCandRtt = rtt; tsCandOff = off; Serial.println("[v2] master clock restarted — resynced"); }
    tsMinRtt = rtt; clkOffset = off; timeSynced = true;
  }
}
// Follower pings the network; the master answers. Master never pings.
void v2ServiceTimeSync(unsigned long nowMs) {
  if (isMaster) return;
  // Every 10 s move to the BEST sample of the window, to follow crystal drift. It used
  // to forget the old one and take whatever came next — and a reply delayed by a
  // display redraw then set the clock wrong by up to half that delay for a second.
  if ((long)(nowMs - lastTsResetMs) >= 10000) {
    lastTsResetMs = nowMs;
    if (tsCandRtt != 0xFFFFFFFFUL) { tsMinRtt = tsCandRtt; clkOffset = tsCandOff; }
    tsCandRtt = 0xFFFFFFFFUL;
  }
  if ((long)(nowMs - lastTsPingMs) < 1000) return;   // 1s cadence — eases radio load
  lastTsPingMs = nowMs;
  tsSeq++;
  uint8_t f[14];
  f[0] = V2_TIME_SYNC; f[1] = TS_PING;
  putU32(&f[2], tsSeq); putU32(&f[6], (uint32_t)micros()); putU32(&f[10], 0);
  esp_now_send(bcastMAC, f, 14);
}

// Lowest-MAC election. Master = our MAC is the lowest we've heard.
void updateElection() {
  bool nowMaster = (memcmp(myMac, lowestMac, 6) == 0);
  if (nowMaster == isMaster) return;
  isMaster = nowMaster;
  Serial.printf("[v2] election -> %s (lowest %02X:%02X:%02X:%02X:%02X:%02X)\n",
                isMaster ? "MASTER" : "follower",
                lowestMac[0], lowestMac[1], lowestMac[2], lowestMac[3], lowestMac[4], lowestMac[5]);
  if (isMaster) { clkOffset = 0; timeSynced = true; }
  else { tsMinRtt = tsCandRtt = 0xFFFFFFFFUL; timeSynced = false; lastTsResetMs = millis(); }
}
void noteMac(const uint8_t* mac) {
  if (memcmp(mac, lowestMac, 6) < 0) { memcpy(lowestMac, mac, 6); updateElection(); }
}

// Received-event dedup: N-rebroadcast + relay would otherwise double-count.
bool v2SeenEvent(const uint8_t* f) {
  uint8_t key[6]; key[0] = f[0]; key[1] = f[1]; memcpy(&key[2], &f[2], 4);
  for (int i = 0; i < SEEN_SLOTS; i++) if (memcmp(seenKey[i], key, 6) == 0) return true;
  memcpy(seenKey[seenIdx], key, 6); seenIdx = (seenIdx + 1) % SEEN_SLOTS;
  return false;
}

bool cmdPassedOn = false;            // running a command whose wrapper has already been passed on
void v2Rebroadcast(const uint8_t* f, uint8_t len) { if (!cmdPassedOn) esp_now_send(bcastMAC, f, len); }

void v2DoAssignIds(const uint8_t* f, uint8_t len) {
  if (len < 2) return;
  uint8_t count = f[1];
  uint8_t p = 2;
  for (uint8_t i = 0; i < count && (uint8_t)(p + 7) <= len; i++, p += 7) {
    bool match = true;
    for (uint8_t b = 0; b < 6; b++) if (f[p + b] != myMac[b]) { match = false; break; }
    if (match) v2GateId = f[p + 6];
  }
}

// SET_PARAM (§8.1): target-matched apply (clamped), optional NVS persist,
// param_id 0 = restore defaults.
void v2DoSetParam(const uint8_t* f, uint8_t len) {
  if (len < 9) return;
  uint8_t tgt = f[1];
  uint8_t flags = f[2];
  uint16_t pid = (uint16_t)(f[3] | (f[4] << 8));
  uint32_t val = rd32(&f[5]);
  if (!(tgt == v2GateId || tgt == GATE_ID_ALL)) return;
  if (pid == PID_RESTORE_DEFAULTS) {
    paramsRestoreDefaults();
    extParamsDefaults(); extParamsSave();   // g2 settings too — but NEVER the hw revision
    if (hwRev >= 3) { soundsDefault(); soundsSave(); lastInfoFlags = 0xFF; }
    return;
  }
  if (pid >= PID_BUZZER_ENABLE && pid <= PID_AUTO_OFF_MIN) {   // g2 params: own namespace
    if (pid == PID_BUZZER_ENABLE) xp.buzzerEnable = val ? 1 : 0;
    if (pid == PID_OLED_DIM_S)    xp.oledDimS   = (uint16_t)clampU32(val, 0, 3600);
    if (pid == PID_OLED_OFF_S)    xp.oledOffS   = (uint16_t)clampU32(val, 0, 7200);
    if (pid == PID_AUTO_OFF_MIN)  xp.autoOffMin = (uint16_t)clampU32(val, 0, 600);
    Serial.printf("[param] set 0x%04X = %lu\n", pid, (unsigned long)val);
    if (flags & 0x01) extParamsSave();
    lastInfoFlags = 0xFF;                   // buzzer flag may have changed: re-announce
    return;
  }
  if (pid >= PID_BEEP_BASE && pid < PID_BEEP_BASE + EV_COUNT) {
    if (hwRev < 3) return;
    uint8_t ev = pid - PID_BEEP_BASE;
    // saving writes flash, which holds the loop up: never during a run. The report below
    // then carries the old value, so the app knows it was not taken.
    if (!timingActive(millis())) {
      Sound snd = EV_DEFAULT[ev];
      if (val == 0 || soundUnpack(val, snd)) {
        bool same = soundPack(snd) == soundPack(evSound[ev]);
        evSound[ev] = snd;
        if ((flags & 0x01) && !same) soundsSave();
      }
    }
    infoEv = ev; lastInfoFlags = 0xFF;      // report this one now
    return;
  }
  applyParam(pid, val);
  // SET_NUMBER is ALWAYS persisted (contract §8.1): the value only has meaning
  // across a reboot, so a RAM-only write would be semantically void.
  if ((flags & 0x01) || pid == PID_SET_NUMBER) paramsSave();
}

// One executor for both origins. fromBle=true (app write) re-broadcasts targeted
// commands so the OTHER gate self-matches; fromBle=false (arrived over ESP-NOW
// from the bridge) executes locally only — no re-broadcast, no loop.
void v2ExecCommand(const uint8_t* f, uint8_t len, bool fromBle) {
  if (len < 1) return;
  switch (f[0]) {
    case V2_ASSIGN_IDS:
      v2DoAssignIds(f, len);
      if (fromBle) v2Rebroadcast(f, len);
      break;
    case V2_SET_THRESHOLD:
      if (len >= 4) { uint8_t tgt = f[1]; if (tgt == v2GateId || tgt == GATE_ID_ALL) { params.thresholdCm = (uint16_t)(f[2] | (f[3] << 8)); clampParams(); } }
      if (fromBle) v2Rebroadcast(f, len);
      break;
    case V2_BUZZER_FIRE:
      if (len >= 5) { uint8_t tgt = f[1]; if (tgt == v2GateId || tgt == GATE_ID_ALL) v2FireBuzzer((uint16_t)(f[2] | (f[3] << 8))); }
      if (fromBle) v2Rebroadcast(f, len);
      break;
    case V2_CLEAR_QUEUE:
      if (len >= 2) { uint8_t tgt = f[1]; if (tgt == v2GateId || tgt == GATE_ID_ALL) evQTail = evQHead; }
      if (fromBle) v2Rebroadcast(f, len);
      break;
    case V2_PING:
      if (fromBle && len >= 5) v2SendPingReply(rd32(&f[1]));   // bridge-only
      break;
    case V2_GET_STATUS:
      if (len >= 2) { uint8_t tgt = f[1]; if (tgt == v2GateId || tgt == GATE_ID_ALL) v2SendStatusSelf(); }
      if (fromBle) v2Rebroadcast(f, len);
      break;
    case V2_SET_PARAM:
      if (len >= 9 && f[3] == PID_COMMAND && f[4] == 0) {
        if (f[5] != V2_SET_PARAM) v2ExecCommand(&f[5], len - 5, fromBle);   // relays the inner one itself
        break;
      }
      if (len >= 9 && f[3] == PID_COMMAND_WHOLE && f[4] == 0) {
        if (fromBle) v2Rebroadcast(f, len);
        cmdPassedOn = true;
        if (f[5] != V2_SET_PARAM) v2ExecCommand(&f[5], len - 5, fromBle);
        cmdPassedOn = false;
        break;
      }
      v2DoSetParam(f, len);
      if (fromBle) v2Rebroadcast(f, len);
      break;
    case V2_RUN_HINT:
      if (len >= 3) { uint8_t tgt = f[1]; if (tgt == v2GateId || tgt == GATE_ID_ALL) { finishBeepCancel(); saOnRunHint(f[2] != 0); } }
      if (fromBle) v2Rebroadcast(f, len);        // relay so the other display gate mirrors too
      break;
    // g2: ARM is a fact about the PHONE, so only the gate the phone is connected to
    // takes it, and it is NOT relayed. The other gates learn it from this gate's
    // GATE_INFO (GI_APP_ARMED), which expires with this gate's liveness — so a
    // bridge that dies cannot leave its partner armed, or disarmed, forever.
    case V2_ARM:
      if (fromBle && len >= 2) {
        appArmSeen = true;
        if (f[1] && updBusy()) break;                    // the app is waiting for a sensor that is not ready
        if (f[1] && !appArmed) finishBeepCancel();       // a new rep, not a refresh
        appArmed = (f[1] != 0);
        appArmRefreshMs = millis();
        if (!appArmed) startSignalCancel();              // disarm calls off a pending "go"
        markActivity();
        lastInfoFlags = 0xFF;                            // announce now, not in 2 s
      }
      break;
    case V2_BEEP:
      if (len >= 3) {
        uint8_t tgt = f[1];
        if (tgt == v2GateId || tgt == GATE_ID_ALL) {
          if (f[2] == 0) finishBeepCancel();             // the run was discarded, or another began
          else if (f[2] == 1) { finishBeepCancel(); buzzPlay(EV_ARMED, false); }
          else if (f[2] == 2) finishBeepFromApp(millis());
          else if (f[2] == 3) buzzPlay(EV_TIMEOUT, false);
          else if (f[2] == 4) buzzPlay(EV_POWERON, false);
          // 5: a finish, at this shared-clock instant. From a partner, only if this gate is
          // not already busy with a run of its own.
          else if (f[2] == 5 && len >= 7) { if (fromBle || !saIsActive() || saMirror) finishBeepAtShared(rd32(&f[3])); }
          else if (f[2] == 7) { infoEv = 0; infoEvLeft = hwRev >= 3 ? EV_COUNT : 0; }     // report every sound
          // 16 + event: try a sound with these values, saved or not. Never during a run.
          else if (f[2] >= 16 && f[2] < 16 + EV_COUNT && len >= 7 && !timingActive(millis())) {
            Sound snd; uint8_t ev = f[2] - 16;
            if (hwRev >= 3 && soundUnpack(rd32(&f[3]), snd)) buzzStart(snd, EV_DUTY[ev], EV_GAP_MS[ev], false);
          }
        }
      }
      if (fromBle) v2Rebroadcast(f, len);
      break;
    case V2_PREVIEW:
      if (len >= 3) {
        uint8_t tgt = f[1];
        if (tgt == v2GateId || tgt == GATE_ID_ALL) {
          if (f[2] && !timingActive(millis())) previewUntilMs = millis() + PREVIEW_TTL_MS;
          else previewUntilMs = 0;
        }
      }
      if (fromBle) v2Rebroadcast(f, len);
      break;
    //   [2..3] min [4..5] max   "set" to go: the gate picks a random wait. max 0 = call it off
    //   [6..7] to "on your marks" [8..9] from there to "set" [10] seq        (11 bytes, fw_ver 5)
    // Six bytes (an older app): "set" at once, as before.
    case V2_START_SIGNAL:
      if (len >= 6) {
        uint8_t tgt = f[1];
        uint16_t mn = (uint16_t)(f[2] | (f[3] << 8)), mx = (uint16_t)(f[4] | (f[5] << 8));
        if (fromBle) ssFromPhone = mx != 0;
        if (tgt == v2GateId || tgt == GATE_ID_ALL) {
          if (mx == 0) startSignalCancel();
          else if (len < 11) {
            StartStep s[2] = { startStep(EV_SET, 0, 0, BF_SET), startStep(EV_GO, mn, mx, BF_GO) };
            startSignalBegin(s, 2);
          }
          else {
            uint16_t marks = (uint16_t)(f[6] | (f[7] << 8)), set = (uint16_t)(f[8] | (f[9] << 8));
            StartStep s[3] = { startStep(EV_MARKS, marks, marks, BF_MARKS), startStep(EV_SET, set, set, BF_SET), startStep(EV_GO, mn, mx, BF_GO) };
            if (!startIsCopy(f[10])) startSignalBegin(s, 3);
          }
        }
      }
      if (fromBle) v2Rebroadcast(f, len);
      break;
    // A start the app puts together: [2] seq [3] how many steps, then for each step
    //   [0]     bits 0-5: one of this gate's sounds, or 63 = the sound follows
    //           bit 6: random wait, a longest one follows the shortest. bit 7: this beep is GO
    //   [1..2]  the wait before it, ms      [+2] the longest, if random
    //   [+4]    its own sound, if 63: as in PID_BEEP_BASE, and bits 25-26 loudness (0 quiet, 1, 2 loud)
    // GO is the last step and no other. Anything wrong: nothing is played, and the app, which
    // hears of every beep, says so. Calling it off is START_SIGNAL with max 0, as before.
    case V2_START_BEEPS:
      if (len >= 4) {
        if (fromBle) ssFromPhone = true;
        if (f[1] == v2GateId || f[1] == GATE_ID_ALL) {
          static StartStep s[SS_MAX];
          if (startBeepsRead(f, len, s) && !startIsCopy(f[2])) startSignalBegin(s, f[3]);
        }
      }
      if (fromBle) v2Rebroadcast(f, len);
      break;
    default: break;
  }
}

void v2HandleCommand() {
  while (v2CmdTail != v2CmdHead) {
    __sync_synchronize();                            // read the slot after seeing the head
    v2ExecCommand(v2CmdBuf[v2CmdTail], v2CmdLen[v2CmdTail], true);
    v2CmdTail = (v2CmdTail + 1) % V2_CMD_SLOTS;      // freed only after it has run
  }
}

// A v2 frame arrived over ESP-NOW from another gate.
void v2HandleFrame(const uint8_t* f, uint8_t len) {
  uint8_t t = f[0];
  if (t >= V2_BEAM_BREAK && t <= 0x0F) {                 // event from another gate
    if (len >= 7 && !v2SeenEvent(f)) {
      v2Enqueue7(f);                                     // relay to app (bridge)
      saOnEvent(t, false, rd32(&f[2]));                  // feed standalone (remote)
    }
    return;
  }
  if (t >= V2_ASSIGN_IDS && t <= 0x3F) {                 // command relayed by the bridge
    v2ExecCommand(f, len, false);
    return;
  }
  switch (t) {
    // V2_HEARTBEAT never reaches here — it is consumed by the membership front
    // door in v2ProcessInbound (classify → same-set only: noteMac + relay).
    case V2_TIME_SYNC:
      if (len >= 14 && f[1] == TS_PONG) { if (!isMaster) v2ApplyPong(f); }
      else if (len >= 10 && f[1] == TS_PING) { if (isMaster) v2SendPong(f); }
      break;
    case V2_STATUS_REPLY:                                // relay a remote gate's status,
      if (len >= 8) notifyEvent(f, len > 16 ? 16 : len); // g2: WHOLE frame (a3 cut it to 8)
      break;
    case V2_GATE_INFO:                                   // g2: partner info -> app
      if (len >= 10) notifyEvent(f, len > 16 ? 16 : len);
      break;
    case V2_DIST:                                        // g2: partner preview -> app
      if (len >= 7) notifyEvent(f, 7);
      break;
    case V2_PING_REPLY:
      if (len >= 9) notifyEvent(f, 9);
      break;
    default: break;
  }
}

void v2StageInbound(const uint8_t* d, int len, const uint8_t* srcMac) {
  if (len < 1 || len > CMD_BYTES_MAX) return;
  uint8_t nh = (v2RxHead + 1) % V2_RX_SLOTS;
  if (nh == v2RxTail) return;            // full: drop
  memcpy(v2Rx[v2RxHead], d, len);
  memcpy(v2RxMac[v2RxHead], srcMac, 6);
  v2RxLen[v2RxHead] = (uint8_t)len;
  v2RxHead = nh;
}
// The membership front door (SETS-G1 §5b). Heartbeats are ALWAYS processed —
// they are the classifier; a foreign heartbeat classifies its sender and STOPS
// (no election noteMac, no BLE relay, no count). Every other frame is dropped
// unless its radio-level sender is a classified same-set member. This sits
// before the standalone consumer, the election, the relay, and the count, so
// cross-channel leakage cannot reach any of them. Runs loop()-side (frames +
// src MACs are staged by the recv callback), so no concurrency edges.
void v2ProcessInbound() {
  while (v2RxTail != v2RxHead) {
    uint8_t* f   = v2Rx[v2RxTail];
    uint8_t  len = v2RxLen[v2RxTail];
    uint8_t* src = v2RxMac[v2RxTail];
    unsigned long now = millis();
    if (f[0] == V2_HEARTBEAT && len >= 7) {
      uint8_t hbSet = (len >= 8) ? f[7] : 1;   // 7-byte (f2) heartbeat = implicit Set 1
      notePeerHeartbeat(src, hbSet, now);
      if (hbSet == bootedSetNumber) {          // same set: election + app discovery
        noteMac(&f[1]);
        notifyEvent(f, len);
      }
    } else if (peerVerdict(src, now) == 1) {
      if (f[0] == V2_GATE_INFO) notePeerInfo(src, f, len);   // g2: keyed by radio sender
      // A clock reply counts only from OUR time master. A spare gate that has just been
      // switched on believes it is the master until it hears a lower MAC, and answers
      // clock pings with its own, unrelated clock — which v2ApplyPong would then take
      // for a master that restarted.
      bool strangerPong = f[0] == V2_TIME_SYNC && len >= 2 && f[1] == TS_PONG && memcmp(src, lowestMac, 6) != 0;
      if (!strangerPong) v2HandleFrame(f, len);   // same-set member: full processing
    }                                          // foreign/unknown sender: dropped
    v2RxTail = (v2RxTail + 1) % V2_RX_SLOTS;
  }
}

int findPeer(const uint8_t* mac) {
  for (int i = 0; i < PEER_SLOTS; i++)
    if (peerLastMs[i] != 0 && memcmp(peerMacs[i], mac, 6) == 0) return i;
  return -1;
}

// Classify (insert/update) a sender from its HEARTBEAT — the only frame that
// creates table entries. Classification is sticky (§5b two-clock rule); only a
// new heartbeat declaring a different set re-classifies (that gate rebooted).
void notePeerHeartbeat(const uint8_t* mac, uint8_t set, unsigned long now) {
  if (now == 0) now = 1;
  int i = findPeer(mac);
  if (i >= 0) { peerSet[i] = set; peerLastMs[i] = now; return; }
  int slot = -1;
  for (int k = 0; k < PEER_SLOTS && slot < 0; k++)   // empty slot first
    if (peerLastMs[k] == 0) slot = k;
  for (int k = 0; k < PEER_SLOTS && slot < 0; k++)   // then stale foreign
    if (peerSet[k] != bootedSetNumber && ageMs(now, peerLastMs[k]) >= PEER_TIMEOUT_MS) slot = k;
  for (int k = 0; k < PEER_SLOTS && slot < 0; k++)   // then any foreign
    if (peerSet[k] != bootedSetNumber) slot = k;
  if (slot < 0) {                                    // all live members: oldest
    slot = 0;
    for (int k = 1; k < PEER_SLOTS; k++) if (peerLastMs[k] < peerLastMs[slot]) slot = k;
  }
  memcpy(peerMacs[slot], mac, 6);
  peerSet[slot] = set;
  peerLastMs[slot] = now;
  peerFirstMs[slot] = now; peerInfoMs[slot] = 0;     // nothing the slot's last owner said applies
}

// Front-door verdict for NON-heartbeat frames: -1 unknown, 0 foreign, 1 member.
// Unknown senders are dropped by the caller — accepting them would defeat the
// filter, and the only exposure is the seconds after our own boot, during which
// the consumer is still NO_GATE/SYNCING (READY needs a live classified member).
// A member's liveness refreshes on ANY of its frames, not just heartbeats.
int8_t peerVerdict(const uint8_t* mac, unsigned long now) {
  int i = findPeer(mac);
  if (i < 0) return -1;
  if (peerSet[i] != bootedSetNumber) return 0;
  peerLastMs[i] = now ? now : 1;
  return 1;
}

// How many OTHER same-set gates are live right now. 1 = a normal 2-gate set;
// >1 = a true same-set stray (arming is refused). Foreign sets never count.
uint8_t otherGateCount(unsigned long now) {
  uint8_t n = 0;
  for (int i = 0; i < PEER_SLOTS; i++)
    if (peerLastMs[i] != 0 && peerSet[i] == bootedSetNumber &&
        ageMs(now, peerLastMs[i]) < PEER_TIMEOUT_MS) n++;
  return n;
}

// ===================== standalone consumer (§12.1 + Mode 1/2 + mirror) =====
// Origin-keyed: a run is start(one source) -> finish(the OTHER source). Ids are
// irrelevant (they stay 0 with no phone). All interval math is sdiff32. When a
// phone is connected, an unarmed gate mirrors the app-driven run for display.
void pushRecentRun(bool isM2, uint32_t totalMs, uint32_t s1, uint32_t s2) {
  for (int i = RECENT_MAX - 1; i > 0; i--) recent[i] = recent[i - 1];
  recent[0].isM2 = isM2; recent[0].totalMs = totalMs; recent[0].s1Ms = s1; recent[0].s2Ms = s2;
  if (recentCount < 0xFFFF) recentCount++;
}

// Single point of state change for the standalone/mirror consumer. The [sa]
// serial trace that lived here was stripped at freeze; the boot marker stays.
void saGo(SaState s) {
  if (s == saState) return;
  SaState prev = saState;
  saState = s;
  if (s == SA_STARTING) saShownMs = millis();
  markActivity();
  // g2 feedback beeps (rev 3, if enabled). Real standalone runs only: a MIRROR is
  // the app's run, and the app decides whether to beep for it (BEEP 0x39).
  if (!saMirror) {
    // B2's "armed" is RELEASE TO START. Its go stamp is taken before this call.
    if (s == SA_STARTING || s == SA_ARMED || s == SA_M2_HOLD || s == SA_M2_RUN1) finishBeepCancel();
    if (s == SA_ARMED || s == SA_M2_HOLD) buzzPlay(EV_ARMED, false);
    else if (s == SA_M2_RUN1) buzzPlay(EV_B2GO, false);
    else if (s == SA_RESULT && hwRev >= 3) {
      finishBeepAtShared(saFinishUs);
      finTellLeft = 3; finTellAtMs = millis() + FIN_TELL_DELAY_MS;
    }
    else if (s == SA_TIMEOUT && prev != SA_TIMEOUT) buzzPlay(EV_TIMEOUT, false);
    // Tell the app what this gate is timing. A button press alone cannot: both buttons send
    // the same one, and most presses clear a result or cancel.
    bool was = prev == SA_ARMED || prev == SA_RUNNING || prev == SA_M2_RUN1 || prev == SA_M2_RUN2;
    if (s == SA_ARMED) v2EmitLocalEvent(V2_GATE_RUN, sharedMicros(), GR_B1_ARMED);
    else if (s == SA_M2_RUN1) v2EmitLocalEvent(V2_GATE_RUN, saGoUs, GR_B2_GO);
    else if (was && s != SA_RUNNING && s != SA_M2_RUN2 && s != SA_RESULT) v2EmitLocalEvent(V2_GATE_RUN, sharedMicros(), GR_STOPPED);
  }
}

// B1: Mode-1 arm / cancel / dismiss. A 500ms post-action lockout (v1's value)
// means a bounce or a nervous second tap can't cancel a run you just started.
void saOnB1(unsigned long nowMs) {
  if ((long)(nowMs - saBtnLockMs) < 0) return;
  switch (saState) {
    case SA_READY:                                             // arm Mode 1 (real) —
      // STARTING first: saService arms it once both sensors are at full speed
      if (otherGateCount(nowMs) <= 1 && !ssPending && !updBusy()) { saMirror = false; saGo(SA_STARTING); }
      break;                          // >1 other = stray on channel → refuse (screen shows Ng!)
    case SA_STARTING:
    case SA_ARMED:   saGo(SA_READY); break;                    // cancel arm
    case SA_RUNNING: saMirror = false; saGo(SA_READY); break;  // cancel run / stop mirror
    case SA_M2_HOLD: case SA_M2_RUN1: case SA_M2_RUN2:
                     saMirror = false; saGo(SA_READY); break;  // cancel Mode 2
    case SA_RESULT:  saGo(SA_READY); break;                    // dismiss (recent list updates)
    default: break;                                            // NO_GATE/SYNCING/TIMEOUT: ignore
  }
  saBtnLockMs = nowMs + SA_BTN_LOCK_MS;
}

// B2 released after a hold: the Mode-2 manual GO (someone says "go", releases).
void saOnB2Release() {
  saGoUs = sharedMicros();
  saTimeoutAtMs = millis() + params.standaloneTimeoutMs;
  saMirror = false; saIsM2 = true;
  saGo(SA_M2_RUN1);
}

// RUN_HINT (0x37) — the app telling the gate a run is armed/disarmed, PURELY so
// the OLED can mirror a live run. Display-only: firmware derives NO run semantics
// from it (no splits, no validity — those stay in the event stream + app). Armed
// only from READY, and disarm only ever clears a MIRROR run, never a real B1/B2
// standalone one. This replaces the old "mirror on any beam during a session"
// so a stray person walking a gate between reps no longer starts a phantom timer.
void saOnRunHint(bool armed) {
  if (armed) {
    if (saState == SA_READY && !updBusy() && otherGateCount(millis()) <= 1) {  // stray → mirror refused too
      saMirror = true; saIsM2 = false;
      saTimeoutAtMs = millis() + params.standaloneTimeoutMs;   // self-heal if disarm is lost
      saGo(SA_ARMED);
    }
  } else {
    if (saMirror && (saState == SA_ARMED || saState == SA_RUNNING || saState == SA_RESULT)) {
      saMirror = false;
      saGo(SA_READY);
    }
  }
}
// Could these two instants belong to one run? Not if a gate restarted in between: the shared
// clock starts again from zero, and the run would be saved as 0.000 s or as half an hour.
// Two gates broken together may come out a hair backwards, so a little is allowed.
bool saSameClock(uint32_t from, uint32_t to) {
  int32_t d = sdiff32(to, from);
  return d > -50000 && d / 1000 <= (int32_t)params.standaloneTimeoutMs + 1000;
}
void saNoTime() {                                 // there is no true time to show, so show none
  if (saMirror) saGo(SA_READY);
  else { saShownMs = millis(); saGo(SA_TIMEOUT); }
}
void saOnEvent(uint8_t type, bool local, uint32_t us) {
  if (type != V2_BEAM_BREAK) return;              // BEAM_CLEAR/others: run-irrelevant

  if (saState == SA_ARMED) {                      // armed by B1 (real) or RUN_HINT (mirror)
    saIsM2 = false;                               // saMirror already set by whoever armed
    saStartLocal = local; saStartUs = us;
    saTimeoutAtMs = millis() + params.standaloneTimeoutMs;
    saGo(SA_RUNNING); return;
  }
  if (saState == SA_RUNNING) {                    // Mode 1 / mirror finish
    if (local != saStartLocal) {
      if (!saSameClock(saStartUs, us)) { saNoTime(); return; }
      saFinishUs = us;
      int32_t d = sdiff32(us, saStartUs); if (d < 0) d = 0;
      saSplitMs = (uint32_t)(((uint32_t)d + 500) / 1000);
      saIsM2 = false;
      if (!saMirror) pushRecentRun(false, saSplitMs, 0, 0);
      saShownMs = millis(); saGo(SA_RESULT);
    }
    return;
  }
  if (saState == SA_M2_RUN1) {                    // Mode 2 leg 1: GO -> first gate
    if (!saSameClock(saGoUs, us)) { saNoTime(); return; }
    saStartLocal = local; saStartUs = us;
    int32_t d = sdiff32(us, saGoUs); if (d < 0) d = 0;
    saSplit1Ms = (uint32_t)(((uint32_t)d + 500) / 1000);
    saTimeoutAtMs = millis() + params.standaloneTimeoutMs;
    saGo(SA_M2_RUN2); return;
  }
  if (saState == SA_M2_RUN2) {                    // Mode 2 leg 2: the OTHER gate finishes
    if (local != saStartLocal) {
      if (!saSameClock(saStartUs, us)) { saNoTime(); return; }
      saFinishUs = us;
      int32_t d2 = sdiff32(us, saStartUs); if (d2 < 0) d2 = 0;
      saSplit2Ms = (uint32_t)(((uint32_t)d2 + 500) / 1000);
      int32_t dt = sdiff32(us, saGoUs); if (dt < 0) dt = 0;
      saSplitMs = (uint32_t)(((uint32_t)dt + 500) / 1000);
      saIsM2 = true;
      pushRecentRun(true, saSplitMs, saSplit1Ms, saSplit2Ms);
      saShownMs = millis(); saGo(SA_RESULT);
    }
    return;
  }
}
// Which sensors are not at full speed: bit0 this gate, bit1 the partner.
// confirmed = true asks for proof before arming: the partner must also say it has heard
// that a run is starting (GI2_TIMING), because until then it may be about to slow down.
// confirmed = false reports only what is KNOWN to be slow, so that one lost message
// does not take a run that is already armed away from the athlete.
uint8_t saSlowSensors(unsigned long nowMs, bool confirmed) {
  uint8_t slow = lunaAtFull() ? 0 : 1;
  for (int i = 0; i < PEER_SLOTS; i++) {
    if (peerLastMs[i] == 0 || peerSet[i] != bootedSetNumber) continue;
    if (ageMs(nowMs, peerLastMs[i]) >= PEER_TIMEOUT_MS) continue;          // not live
    unsigned long since = ageMs(nowMs, peerInfoMs[i] ? peerInfoMs[i] : peerFirstMs[i]);
    if (since >= PEER_NO_INFO_MS) continue;                                // older firmware
    bool fresh = peerInfoMs[i] && since < PEER_INFO_FRESH_MS;
    if (!fresh) { if (confirmed) slow |= 2; continue; }
    if (peerInfoFlags[i] & (GI_LUNA_LOW | GI_LUNA_WAKING)) slow |= 2;
    else if (confirmed && (peerInfoCaps[i] & CAP2_TIMING_ACK) && !(peerInfoFlags2[i] & GI2_TIMING)) slow |= 2;
  }
  return slow;
}
void saService(unsigned long now) {
  bool peer   = otherGateCount(now) >= 1;   // any live partner (strays gate ARMING, not READY)
  bool synced = timeSynced;
  // Pre-run states track peer/sync: NO_GATE (go check the 2nd gate) vs SYNCING
  // (wait) vs READY. A lone gate can't split, so READY needs a peer, not just sync.
  if (saState == SA_NO_GATE || saState == SA_SYNCING || saState == SA_READY) {
    saGo(!peer ? SA_NO_GATE : (!synced ? SA_SYNCING : SA_READY));
  } else if (saState == SA_STARTING) {
    if (!peer || !synced) saGo(!peer ? SA_NO_GATE : SA_SYNCING);
    else if (!saSlowSensors(now, true)) saGo(SA_ARMED);                     // and the armed beep
  } else if (saState == SA_ARMED) {
    if (!peer || !synced) saGo(!peer ? SA_NO_GATE : SA_SYNCING);            // lost readiness
    else if (!saMirror && saSlowSensors(now, false)) saGo(SA_STARTING);     // a sensor slowed or stopped
    else if (saMirror && (long)(now - saTimeoutAtMs) >= 0) saGo(SA_READY);  // stale mirror-arm
  } else if (saState == SA_RUNNING || saState == SA_M2_RUN1 || saState == SA_M2_RUN2) {
    if ((long)(now - saTimeoutAtMs) >= 0) {
      if (saMirror) saGo(SA_READY);               // mirror: silently drop, no error shown
      else { saShownMs = now; saGo(SA_TIMEOUT); }
    }
  } else if (saState == SA_RESULT) {
    if (saMirror && (long)(now - saShownMs) >= (long)SA_RESULT_AUTOCLEAR_MS) saGo(SA_READY);
  } else if (saState == SA_TIMEOUT) {
    if ((long)(now - saShownMs) >= 2000) saGo(SA_READY);   // re-evaluated next pass
  }
  // SA_M2_HOLD is left via the B2 release edge (or a B1 cancel) in v2ServiceButtons.
}
// ---- battery icons, on the ready screen only ----
// This gate's always sits bottom left and the other gate's bottom right, each drawn only if
// that gate reports a battery. Rows 54-63 are theirs; the run list stops above them.
const int BATT_TOP = 54;
BattShown battMine = { 0xFF, false }, battOther = { 0xFF, false };
uint8_t battBars(uint8_t pct) { return pct > 75 ? 4 : pct > 50 ? 3 : pct > 25 ? 2 : 1; }
// Held still while anything is timing, so a battery change never costs a redraw in a run.
void battShownUpdate(unsigned long nowMs) {
  if (timingActive(nowMs)) return;
  battMine.pct = hwRev >= 3 ? battPct : 0xFF; battMine.low = battLow;
  battOther = { 0xFF, false };
  for (int i = 0; i < PEER_SLOTS; i++)
    if (peerInfoMs[i] && ageMs(nowMs, peerInfoMs[i]) < PEER_INFO_FRESH_MS && peerInfoPct[i] != 0xFF) {
      battOther.pct = peerInfoPct[i] > 100 ? 100 : peerInfoPct[i];
      battOther.low = peerInfoFlags[i] & GI_LOW_BATT;
      break;
    }
}
// Low is white-on-black turned inside out, with "!" for "%", so it shows at a glance.
void battDraw(int x, int w, int iconX, const char* label, uint8_t pct, bool low) {
  if (pct == 0xFF) return;
  if (low) { u8g2.drawBox(x, BATT_TOP, w, 10); u8g2.setDrawColor(0); }
  char b[8]; snprintf(b, sizeof(b), "%u%s", (unsigned)pct, low ? "!" : "%");
  u8g2.setFont(u8g2_font_5x7_tr);
  u8g2.drawStr(x + 1, 62, label);
  u8g2.drawFrame(iconX, 55, 15, 8); u8g2.drawVLine(iconX + 15, 57, 4);
  for (int i = 0; i < battBars(pct); i++) u8g2.drawBox(iconX + 2 + i * 3, 57, 2, 4);
  u8g2.drawStr(iconX + 18, 62, b);
  u8g2.setDrawColor(1);
  u8g2.setFont(u8g2_font_ncenB08_tr);
}
void saRender() {
  // redraw key: state + a value (running bucket / result / recent count) so the
  // OLED isn't thrashed. Typography/positions are lifted from gate1_ble b8.
  char key[32];
  uint8_t slow = 0;                                             // SA_STARTING: who is late
  uint8_t others = otherGateCount(millis());                    // g1: live gate count
  bool    pend   = (params.setNumber != bootedSetNumber);       // g1: reboot pending
  switch (saState) {
    case SA_NO_GATE: strcpy(key, "nogate"); break;
    case SA_SYNCING: strcpy(key, "sync"); break;
    case SA_READY:   battShownUpdate(millis());
                     snprintf(key, sizeof(key), "rdy%u_%u_%u_%u%c%u%c", (unsigned)recentCount,
                              (unsigned)others, pend ? 1u : 0u, (unsigned)battMine.pct, battMine.low ? '!' : '_',
                              (unsigned)battOther.pct, battOther.low ? '!' : '_'); break;
    case SA_STARTING: slow = ageMs(millis(), saShownMs) < 3000 ? 0 : saSlowSensors(millis(), true);
                      snprintf(key, sizeof(key), "start%u", (unsigned)slow); break;
    case SA_ARMED:   strcpy(key, "armed"); break;
    case SA_M2_HOLD: strcpy(key, "m2hold"); break;
    case SA_TIMEOUT: strcpy(key, "tmo"); break;
    case SA_RESULT:  snprintf(key, sizeof(key), "res%d%lu", saIsM2 ? 2 : 1, (unsigned long)saSplitMs); break;
    case SA_RUNNING: { int32_t d = sdiff32(sharedMicros(), saStartUs); if (d < 0) d = 0;
                       snprintf(key, sizeof(key), "run%c%lu", saMirror ? 'm' : 's', (unsigned long)((uint32_t)d / 100000)); break; }
    case SA_M2_RUN1: { int32_t d = sdiff32(sharedMicros(), saGoUs); if (d < 0) d = 0;
                       snprintf(key, sizeof(key), "m2a%lu", (unsigned long)((uint32_t)d / 100000)); break; }
    case SA_M2_RUN2: { int32_t d = sdiff32(sharedMicros(), saGoUs); if (d < 0) d = 0;
                       snprintf(key, sizeof(key), "m2b%lu", (unsigned long)((uint32_t)d / 100000)); break; }
    default: strcpy(key, "?"); break;
  }
  unsigned updPct = updSize ? (unsigned)((uint64_t)updOut * 100 / updSize) : 0;
  if (updBusy()) snprintf(key, sizeof(key), "upd%u_%u", (unsigned)updState, updState == US_RECEIVING ? updPct : 0);
  if (strcmp(key, lastRender) == 0) return;
  strncpy(lastRender, key, sizeof(lastRender) - 1);
  lastRender[sizeof(lastRender) - 1] = '\0';

  u8g2.clearBuffer();
  u8g2.setFont(u8g2_font_ncenB08_tr);
  char b[40];
  if (updBusy()) {
    u8g2.drawStr(0, 10, updState == US_TRIAL ? "NEW VERSION" : "UPDATING");
    u8g2.setFont(u8g2_font_ncenB14_tr);
    if (updState == US_RECEIVING) sprintf(b, "%u%%", updPct);
    else strcpy(b, updState == US_TRIAL ? "CHECKING" : "RESTARTING");
    u8g2.drawStr(0, 36, b);
    u8g2.setFont(u8g2_font_ncenB08_tr);
    u8g2.drawStr(0, 56, updState == US_TRIAL ? "Ready in 30 s. Keep on" : "Keep this gate on");
    oledStep = 0;
    return;
  }
  switch (saState) {
    case SA_NO_GATE:                              // connecting screen (gate 1 up before gate 2).
      u8g2.drawStr(0, 10, "not connected yet");   // Each gate NAMES ITS SET here, so a
      u8g2.setFont(u8g2_font_ncenB14_tr); u8g2.drawStr(0, 34, "NO GATE");   // mismatched-set
      u8g2.setFont(u8g2_font_ncenB08_tr);                                   // pair is visible
      sprintf(b, "check 2nd gate   S%u", (unsigned)bootedSetNumber);        // on the glass.
      u8g2.drawStr(0, 54, b);
      break;
    case SA_SYNCING:
      u8g2.drawStr(0, 10, "not connected yet");
      u8g2.setFont(u8g2_font_ncenB18_tr); u8g2.drawStr(0, 40, "SYNCING");
      u8g2.setFont(u8g2_font_ncenB08_tr);
      sprintf(b, "S%u", (unsigned)bootedSetNumber);
      u8g2.drawStr(112, 60, b);
      break;
    case SA_READY: {                              // v1 idle screen: header + last 3 runs.
      // g1 header: set + live gate count replace the word READY (the runs list makes
      // the state unambiguous). total != 2 → "!" (stray or missing partner);
      // pending set change → reboot instruction instead.
      if (pend)
        sprintf(b, "S%u>%u  REBOOT GATES", (unsigned)bootedSetNumber, (unsigned)params.setNumber);
      else
        sprintf(b, "S%u %ug%s B1=M1 B2=M2", (unsigned)bootedSetNumber, (unsigned)(others + 1),
                (others + 1) != 2 ? "!" : " ");
      u8g2.drawStr(0, 10, b);
      u8g2.drawHLine(0, 13, 128);
      // The newest runs, up to three, and only those that fit whole above the batteries
      // (or above the bottom edge when there are none). A Mode 2 run takes two lines.
      bool batt = battMine.pct != 0xFF || battOther.pct != 0xFF;
      int bottom = batt ? BATT_TOP - 2 : 63;                    // lowest baseline a run may use
      bool anyM2 = false;
      for (int i = 0; i < 3 && i < (int)recentCount; i++) anyM2 |= recent[i].isM2;
      int m1Step = 13, m2Step = 11, y = 25;
      if (batt && anyM2) { m1Step = m2Step = 9; y = 23; }       // closer together, so two Mode 2 runs fit
      for (int i = 0; i < 3 && i < (int)recentCount; i++) {
        RunRec& r = recent[i];
        int idx = (int)recentCount - i;
        if (y + (r.isM2 ? m2Step : 0) > bottom) break;
        if (!r.isM2) { sprintf(b, "%d: %.3fs  M1", idx, r.totalMs / 1000.0); u8g2.drawStr(0, y, b); y += m1Step; }
        else { sprintf(b, "%d: Tot:%.3fs M2", idx, r.totalMs / 1000.0); u8g2.drawStr(0, y, b); y += m2Step;
               sprintf(b, "   S1:%.2f S2:%.2f", r.s1Ms / 1000.0, r.s2Ms / 1000.0); u8g2.drawStr(0, y, b); y += m2Step; }
      }
      if (recentCount == 0) u8g2.drawStr(15, 38, "No runs yet.");
      battDraw(0, 60, 22, "THIS", battMine.pct, battMine.low);
      battDraw(61, 67, 89, "OTHER", battOther.pct, battOther.low);
      break;
    }
    case SA_STARTING:                             // normally ~0.1 s; past 3 s, say what is wrong
      u8g2.drawStr(0, 10, "MODE 1");
      u8g2.setFont(u8g2_font_ncenB14_tr); u8g2.drawStr(5, 38, "STARTING");
      u8g2.setFont(u8g2_font_ncenB08_tr);
      u8g2.drawStr(0, 56, slow == 0 ? "Wait..." : slow == 1 ? "This sensor is slow"
                        : slow == 2 ? "Other sensor is slow" : "Both sensors are slow");
      break;
    case SA_ARMED:                                // v1 Mode-1 ACTIVATED
      u8g2.drawStr(0, 10, "MODE 1");
      u8g2.setFont(u8g2_font_ncenB14_tr); u8g2.drawStr(5, 38, "ACTIVATED");
      u8g2.setFont(u8g2_font_ncenB08_tr); u8g2.drawStr(0, 56, "Run through Gate 1");
      break;
    case SA_M2_HOLD:                              // v1 "RELEASE TO START"
      u8g2.drawStr(0, 10, "MODE 2");
      u8g2.setFont(u8g2_font_ncenB18_tr); u8g2.drawStr(0, 35, "RELEASE");
      u8g2.setFont(u8g2_font_ncenB10_tr); u8g2.drawStr(0, 52, "TO START");
      break;
    case SA_RUNNING: {                            // v1 drawLiveTimer (%.1fs)
      int32_t d = sdiff32(sharedMicros(), saStartUs); if (d < 0) d = 0;
      sprintf(b, "%.1fs", ((uint32_t)d) / 1000000.0);
      u8g2.drawStr(0, 10, saMirror ? "RUNNING (app)" : "MODE 1 - RUNNING");
      u8g2.setFont(u8g2_font_ncenB24_tr); u8g2.drawStr(5, 50, b);
      break;
    }
    case SA_M2_RUN1: {
      int32_t d = sdiff32(sharedMicros(), saGoUs); if (d < 0) d = 0;
      sprintf(b, "%.1fs", ((uint32_t)d) / 1000000.0);
      u8g2.drawStr(0, 10, "MODE 2 - TO GATE 1");
      u8g2.setFont(u8g2_font_ncenB24_tr); u8g2.drawStr(5, 50, b);
      break;
    }
    case SA_M2_RUN2: {
      int32_t d = sdiff32(sharedMicros(), saGoUs); if (d < 0) d = 0;
      sprintf(b, "%.1fs", ((uint32_t)d) / 1000000.0);
      u8g2.drawStr(0, 10, "MODE 2 - TO GATE 2");
      u8g2.setFont(u8g2_font_ncenB24_tr); u8g2.drawStr(5, 50, b);
      break;
    }
    case SA_RESULT:
      if (saIsM2) {                              // v1 Mode-2 multi-split result
        u8g2.drawStr(0, 10, "MODE 2  RESULT");
        sprintf(b, "S1: %.3fs", saSplit1Ms / 1000.0); u8g2.drawStr(0, 24, b);
        sprintf(b, "S2: %.3fs", saSplit2Ms / 1000.0); u8g2.drawStr(0, 38, b);
        sprintf(b, "Total: %.3fs", saSplitMs / 1000.0); u8g2.drawStr(0, 52, b);
        if (!saMirror) u8g2.drawStr(0, 63, "Press button to cont.");
      } else {                                   // v1 Mode-1 result (%.3fs)
        sprintf(b, "%.3fs", saSplitMs / 1000.0);
        u8g2.drawStr(0, 10, saMirror ? "RESULT (app)" : "MODE 1  RESULT");
        u8g2.setFont(u8g2_font_ncenB18_tr); u8g2.drawStr(0, 36, b);
        u8g2.setFont(u8g2_font_ncenB08_tr);
        if (!saMirror) u8g2.drawStr(0, 56, "Press button to cont.");
      }
      break;
    case SA_TIMEOUT:
      u8g2.drawStr(0, 10, "run timed out");
      u8g2.setFont(u8g2_font_ncenB24_tr); u8g2.drawStr(20, 44, "-- --");
      u8g2.setFont(u8g2_font_ncenB08_tr); u8g2.drawStr(0, 60, "no finish");
      break;
    default: break;
  }
  oledStep = 0;                         // oledPump() sends it, a piece per loop pass
}
// A whole frame is 1 KB over a 400 kHz bus: ~27 ms in one blocking call, during which
// no sensor frame is read — so a finish crossed while the running clock was redrawing
// was stamped up to ~27 ms late. Half an 8-pixel row is ~1.7 ms, under half a sensor
// frame, and the sensor is read between pieces.
void oledPump() {
  if (oledStep >= OLED_STEPS) return;
  u8g2.updateDisplayArea((oledStep & 1) ? 8 : 0, oledStep >> 1, 8, 1);
  oledStep++;
}


// ===================== g2: hardware revision + extra params ================
void hwRevLoad() {
  hwRev = 2;
  if (prefs.begin("hw", true)) { hwRev = prefs.getUChar("rev", 2); battCal = prefs.getFloat("bcal", 1.0f); prefs.end(); }
  if (hwRev != 2 && hwRev != 3) hwRev = 2;        // garbage -> the safe, field-wide value
  if (!(battCal >= 0.90f && battCal <= 1.10f)) battCal = 1.0f;
}
void extParamsLoad() {
  extParamsDefaults();
  soundsDefault();
  if (!prefs.begin("eqx", true)) return;
  if (hwRev >= 3) {                                // each one missing or out of range keeps its default
    uint32_t v[EV_OLD_COUNT], marks;
    if (prefs.getBytesLength("snd") == sizeof(v) && prefs.getBytes("snd", v, sizeof(v)) == sizeof(v))
      for (uint8_t i = 0; i < EV_OLD_COUNT; i++) soundUnpack(v[i], evSound[i]);
    if (prefs.getBytesLength("snd2") == sizeof(marks) && prefs.getBytes("snd2", &marks, sizeof(marks)) == sizeof(marks))
      soundUnpack(marks, evSound[EV_MARKS]);
    // Saved before b14 (no snd2): every sound was stored, changed or not, so the old default go
    // is there as if someone had picked it. Anything else they picked stays.
    else if (soundPack(evSound[EV_GO]) == soundPack(GO_BEFORE_B14)) evSound[EV_GO] = EV_DEFAULT[EV_GO];
  }
  xp.buzzerEnable = prefs.getUChar("buz", 1) ? 1 : 0;
  xp.oledDimS     = prefs.getUShort("dim", 60);
  xp.oledOffS     = prefs.getUShort("off", 300);
  xp.autoOffMin   = prefs.getUShort("auto", 0);
  prefs.end();
}
void extParamsSave() {
  if (!prefs.begin("eqx", false)) return;
  prefs.putUChar("buz", xp.buzzerEnable);
  prefs.putUShort("dim", xp.oledDimS);
  prefs.putUShort("off", xp.oledOffS);
  prefs.putUShort("auto", xp.autoOffMin);
  prefs.end();
  Serial.println("[param] g2 settings persisted");
}
uint8_t caps2() {
  uint8_t c = CAP2_ARM | CAP2_RANGE_PREVIEW | CAP2_TIMING_ACK;
  if (lunaLowOk) c |= CAP2_LUNA_LOWPOWER;
  if (hwRev >= 3) c |= CAP2_BATTERY | CAP2_BUZZER | CAP2_START_SIGNAL | CAP2_BEEP_CONFIG;
  return c;
}
bool saIsActive() {
  return saState == SA_STARTING || saState == SA_ARMED || saState == SA_RUNNING || saState == SA_M2_HOLD ||
         saState == SA_M2_RUN1 || saState == SA_M2_RUN2;
}
uint8_t gateInfoFlags() {
  uint8_t f = 0;
  if (battLow) f |= GI_LOW_BATT;
  if (bleConnected) f |= GI_PHONE;
  if (bleConnected && appArmed) f |= GI_APP_ARMED;
  if (bleConnected && !appArmSeen) f |= GI_LEGACY_APP;
  if (saIsActive() || ssPending) f |= GI_SA_ACTIVE;
  if (lunaLow) f |= GI_LUNA_LOW;
  // The app and a partner hold a rep until this clears. So every version of either, back to
  // g2-b1, already knows not to start one with a gate that is updating.
  if (updBusy() || (!lunaLow && !lunaAtFull())) f = (f & ~GI_LUNA_LOW) | GI_LUNA_WAKING;
  if (hwRev >= 3 && xp.buzzerEnable) f |= GI_BUZZER_ON;
  return f;
}
uint8_t gateInfoFlags2() {
  return (gateBlocked ? GI2_BLOCKED : 0) | (timingActive(millis()) ? GI2_TIMING : 0) |
         GI2_CAN_UPDATE | (updBusy() ? GI2_UPDATING : 0);
}
// Activity also WAKES THE DISPLAY at once, not on the next oledService pass, so a
// result, an arm or a beam is never drawn onto a dimmed or blank screen.
void oledWakeNow() {
  if (!has_display || oledLevel == 2) return;
  u8g2.setPowerSave(0); u8g2.setContrast(255);
  oledLevel = 2; lastRender[0] = '\0';            // force a full redraw at full brightness
}
void markActivity() { lastActivityMs = millis(); oledWakeNow(); }

// ===================== g2: TF-Luna =========================================
void lunaSend(const uint8_t* cmd, LunaPend what) {
  Serial2.write(cmd, 6);
  lunaPend = what; lunaPendMs = millis(); lunaEchoNew = false;
}
static bool lunaEchoIs(uint8_t id, uint8_t val) {
  return lunaEchoNew && lunaEchoLen >= 4 && lunaEcho[2] == id && lunaEcho[3] == val;
}
// Boot: blocking is fine here (setup already waits on the splash). Power saving
// OFF first — the sensor stays powered through an ESP32 reset or deep sleep, so it
// may still be in power saving from before — then 250 Hz, each confirmed by its
// echo. A missing echo is logged, not fatal: a3 never checked either, and the rate
// counter in LOOPSTAT is the ground truth.
void lunaBootInit() {
  const uint8_t* cmds[2] = { LUNA_PS_OFF, LUNA_RATE_250 };
  const uint8_t ids[2] = { 0x35, 0x03 }, vals[2] = { 0x00, 0xFA };
  const char* names[2] = { "power saving off", "250 Hz" };
  for (int k = 0; k < 2; k++) {
    bool ok = false;
    for (int t = 0; t < 3 && !ok; t++) {
      lunaEchoNew = false;
      Serial2.write(cmds[k], 6);
      unsigned long t0 = millis();
      while (millis() - t0 < 150 && !ok) { int16_t d; readLuna(d); ok = lunaEchoIs(ids[k], vals[k]); }
    }
    Serial.printf("[luna] %s %s\n", names[k], ok ? "confirmed" : "NOT confirmed (no echo)");
    if (k == 1) lunaRateOk = ok;
  }
  lunaPend = LP_NONE; lunaLow = false; lunaWaking = false;
  lunaFpsWindowMs = millis();
}
// The one test for "this sensor can time": awake, 25 fast frames in a row seen since it
// was last woken (or since power-up), not on its way into power saving, not slow since.
bool lunaAtFull() {
  return !lunaLow && !lunaWaking && lunaPend != LP_PS_ON && lunaFastRun >= 25 && !lunaSlow;
}
// Called for every valid data frame: frame-rate counter + wake-latency measure.
void lunaOnDataFrame(unsigned long nowUs) {
  lunaFramesThisSec++;
  if (lunaWaking || lunaFastRun < 25) {
    if (lunaLastFrameUs && (nowUs - lunaLastFrameUs) < 6000) lunaFastRun++;
    else lunaFastRun = 0;
    if (lunaWaking && lunaFastRun >= 25 && lunaWakeSentUs) {   // ~100 ms of 250 Hz frames
      lunaLastWakeMs = (long)((nowUs - lunaWakeSentUs) / 1000);
      lunaWaking = false; lunaSlow = false; lunaSlowSecs = 0;   // just measured
      lastInfoFlags = 0xFF;                       // tell the app and the partner now
      Serial.printf("[luna] back to 250 Hz %ld ms after power saving off\n", lunaLastWakeMs);
    }
  }
  lunaLastFrameUs = nowUs;
}
// Anything that is timing, or might be. This is the whole safety argument for
// power saving, so it errs to TRUE.
bool timingActive(unsigned long nowMs) {
  if (bleConnected && appArmed) return true;
  if (saIsActive() || ssPending) return true;
  for (int i = 0; i < PEER_SLOTS; i++) {
    if (!peerInfoMs[i] || ageMs(nowMs, peerInfoMs[i]) >= PEER_INFO_FRESH_MS) continue;
    if (peerInfoFlags[i] & (GI_APP_ARMED | GI_SA_ACTIVE)) return true;
  }
  return false;
}
// Power saving (10 Hz) only when ALL of:
//   - nothing is timing (timingActive), on this gate or any live partner;
//   - no phone that has never sent ARM is connected here or to a partner — an app
//     from before g2 arms on the PHONE and never tells the gate, so its runs must
//     always see 250 Hz;
//   - every live same-set partner is g2 firmware (has sent GATE_INFO recently) —
//     an a3 partner never reports, so we cannot know whether it is timing;
//   - this has been true for 10 s, so a pause between reps does not flap the mode.
bool lunaWantLowPower(unsigned long nowMs) {
  if (!lunaLowOk || updBusy()) return false;
  if (nowMs < 15000) return false;                       // settle after boot
  if (timingActive(nowMs)) return false;
  if (bleConnected && !appArmSeen) return false;
  for (int i = 0; i < PEER_SLOTS; i++) {
    if (peerLastMs[i] == 0 || peerSet[i] != bootedSetNumber) continue;
    if (ageMs(nowMs, peerLastMs[i]) >= PEER_TIMEOUT_MS) continue;          // not live
    if (!peerInfoMs[i] || ageMs(nowMs, peerInfoMs[i]) >= PEER_INFO_FRESH_MS) return false;   // old fw
    if (peerInfoFlags[i] & GI_LEGACY_APP) return false;
  }
  return true;
}
// Out of power saving: off, then 250 Hz (lunaService step 1 chains the second).
void lunaWake() {
  lunaLow = false; lunaWaking = true; lunaFastRun = 0; lunaTries = 0; lunaWakeSentUs = micros();
  lastInfoFlags = 0xFF;
  lunaSend(LUNA_PS_OFF, LP_PS_OFF);
}
void lunaService(unsigned long nowMs) {
  // 1. a command in flight: wait for its echo, retry, or give up safely
  if (lunaPend != LP_NONE) {
    bool ok = (lunaPend == LP_PS_ON  && lunaEchoIs(0x35, 0x0A)) ||
              (lunaPend == LP_PS_OFF && lunaEchoIs(0x35, 0x00)) ||
              (lunaPend == LP_RATE   && lunaEchoIs(0x03, 0xFA));
    if (ok) {
      LunaPend done = lunaPend; lunaPend = LP_NONE; lunaTries = 0;
      if (done == LP_PS_ON) { lunaLow = true; lunaWaking = false; lunaPsOnFails = 0; lastInfoFlags = 0xFF; Serial.println("[luna] power saving on (10 Hz)"); }
      else if (done == LP_PS_OFF) { lunaSend(LUNA_RATE_250, LP_RATE); }   // re-assert 250 Hz
      else { lunaRateOk = true; lastInfoFlags = 0xFF; }
      return;
    }
    if (nowMs - lunaPendMs < 100) return;
    LunaPend what = lunaPend; lunaPend = LP_NONE;
    if (what == LP_PS_ON) {                    // no reply to "enter"
      if (++lunaPsOnFails >= 3) { lunaLowOk = false; Serial.println("[luna] power saving unavailable (no echo) — full rate until reboot"); }
      lunaIdleSinceMs = nowMs;                 // back off 10 s before trying again
      // The REPLY was lost; the command may not have been. Assuming "still at full
      // rate" left a sensor at 10 Hz through a whole rep, so take it out explicitly.
      lunaWake();
      return;
    }
    // Frames already prove 250 Hz and only the echo is missing: stop asking.
    if (!lunaWaking && ++lunaTries >= 5) { lunaTries = 0; return; }
    // failed to LEAVE or to re-set 250 Hz: keep trying — timing accuracy wins. Take the
    // two commands in turn: repeating "power saving off" until it was answered meant that a
    // sensor whose answer we cannot read never got the 250 Hz command at all.
    if (what == LP_PS_OFF) lunaSend(LUNA_RATE_250, LP_RATE);
    else lunaSend(LUNA_PS_OFF, LP_PS_OFF);
    return;
  }
  // 2. policy
  bool want = lunaWantLowPower(nowMs);
  if (!want) lunaIdleSinceMs = nowMs;
  if (lunaLow && !want) { lunaWake(); return; }
  // Both commands answered, yet no fast frames: a "power saving off" the sensor never
  // heard, followed by a "250 Hz" it did, used to end here with the sensor at 10 Hz for
  // good. 25 fast frames take 0.1 s, so by 0.3 s it is not coming: start again.
  if (lunaWaking && nowMs - lunaPendMs >= 300) { lunaSend(LUNA_PS_OFF, LP_PS_OFF); return; }
  // WATCHDOG: at full rate the frames themselves are the truth. Two slow seconds in
  // a row (a sensor that browned out comes back at its 100 Hz default) and the rate
  // is set again; at most every 5 s, so a sensor that cannot do it is not hammered.
  if (!lunaLow && lunaSlowSecs >= 2 && ageMs(nowMs, lunaRepairMs) >= 5000) {
    lunaRepairMs = nowMs; lunaSlowSecs = 0; lunaTries = 0;
    Serial.printf("[luna] %lu frames/s at full rate — setting 250 Hz again\n", (unsigned long)lunaFps);
    lunaSend(LUNA_PS_OFF, LP_PS_OFF);
    return;
  }
  if (!lunaLow && want && (nowMs - lunaIdleSinceMs) >= 10000) lunaSend(LUNA_PS_ON_10, LP_PS_ON);
}

// ===================== g2: battery (rev 3) =================================
// Time left, not charge: fitted to two gates run flat in 257 and 249 minutes, then averaged
// (docs/BATTERY-CURVE.md), so it falls evenly under the gate's own load. Linear between
// points. A full charge rests at about 4.08 V, so 4.05 V and up is 100. The low battery
// warning goes by voltage (battService), not by this table.
uint8_t battPercentFromMv(uint16_t mv) {
  static const uint16_t MV[]  = { 3300, 3320, 3400, 3500, 3600, 3700, 3750, 3800, 3850, 3900, 3950, 4000, 4050 };
  static const uint8_t  PCT[] = {    0,    2,    3,    4,    6,    8,   11,   19,   29,   45,   58,   75,  100 };
  const int N = sizeof(MV) / sizeof(MV[0]);
  if (mv <= MV[0]) return 0;
  if (mv >= MV[N - 1]) return 100;
  for (int i = 1; i < N; i++)
    if (mv < MV[i]) return (uint8_t)(PCT[i - 1] + (uint32_t)(PCT[i] - PCT[i - 1]) * (mv - MV[i - 1]) / (MV[i] - MV[i - 1]));
  return 100;
}
// One ADC read every 125 ms (a few tens of microseconds each), 32 averaged, then
// an EMA; skipped while timing so the loop that stamps beam edges stays as short
// as a3's. No charge state: the board has no charge-detect signal.
void battService(unsigned long nowMs) {
  if (hwRev < 3) return;
  if ((long)(nowMs - battNextMs) < 0) return;
  battNextMs = nowMs + 125;
  if (timingActive(nowMs)) return;
  battAccum += analogReadMilliVolts(BATT_PIN_V3);
  if (++battN < 32) return;
  float cellMv = (battAccum / 32.0f) * 2.0f * battCal;
  battAccum = 0; battN = 0;
  battEmaMv = (battEmaMv <= 0) ? cellMv : battEmaMv + 0.25f * (cellMv - battEmaMv);
  battMv = (uint16_t)battEmaMv;
  uint8_t p = battPercentFromMv(battMv);
  if (battPct == 0xFF || p >= battPct + 2 || p + 2 <= battPct) battPct = p;   // 2% hysteresis
  bool low = battLow ? (battMv < 3800) : (battMv < 3700);                      // 3.7 V on, 3.8 V off
  if (low && !battLow) { buzzPlay(EV_LOWBAT, false); battLowBeepMs = nowMs; }
  else if (low && (nowMs - battLowBeepMs) > 600000UL && !timingActive(nowMs)) { buzzPlay(EV_LOWBAT, false); battLowBeepMs = nowMs; }
  if (low != battLow) lastInfoFlags = 0xFF;
  battLow = low;
}

// ===================== g2: buzzer (rev 3) ==================================
// LEDC PWM. A beep is a change of duty and, only when it differs from the last sound's, of
// frequency: register writes that wait for nothing. The part is a passive buzzer: a DC level
// would only click and heat the coil, so the pin is never held high.
void buzzDrive(uint16_t duty) { ledcWrite(BUZZER_PIN_V3, duty); }
void buzzTune(uint16_t hz) { if (hz != plHz && ledcChangeFrequency(BUZZER_PIN_V3, hz, 10)) plHz = hz; }
void buzzStart(const Sound& snd, uint16_t duty, uint16_t gapMs, bool first) {
  if (hwRev < 3) return;
  buzzTune(snd.hz);
  buzzDrive(duty);
  plOn = plSounding = true; plFirst = first;
  plDuty = duty; plMs = snd.ms; plGapMs = gapMs; plLeft = snd.n - 1;
  plEndMs = millis() + snd.ms;
}
void buzzStop() {
  if (hwRev < 3) return;
  buzzDrive(0); plOn = plSounding = plFirst = false;
}
void buzzPlay(uint8_t ev, bool force) {
  if (hwRev < 3) return;
  if (!force && !xp.buzzerEnable) return;
  if (ssPending || (plOn && plFirst)) return;     // never talk over a start signal
  buzzStart(evSound[ev], EV_DUTY[ev], EV_GAP_MS[ev], false);
}
// hz in bits 0-11, ms in 12-21, count in 22-24. 0 is never a sound.
uint32_t soundPack(const Sound& snd) { return (uint32_t)snd.hz | ((uint32_t)snd.ms << 12) | ((uint32_t)snd.n << 22); }
bool soundUnpack(uint32_t v, Sound& snd) {
  uint16_t hz = v & 0xFFF, ms = (v >> 12) & 0x3FF; uint32_t n = v >> 22;
  if (hz < SND_HZ_MIN || hz > SND_HZ_MAX || ms < SND_MS_MIN || ms > SND_MS_MAX || n < 1 || n > SND_N_MAX) return false;
  snd.hz = hz; snd.ms = ms; snd.n = (uint8_t)n;
  return true;
}
void soundsDefault() { for (uint8_t i = 0; i < EV_COUNT; i++) evSound[i] = EV_DEFAULT[i]; }
void soundsSave() {
  uint32_t v[EV_COUNT];
  for (uint8_t i = 0; i < EV_COUNT; i++) v[i] = soundPack(evSound[i]);
  if (!prefs.begin("eqx", false)) return;
  prefs.putBytes("snd", v, EV_OLD_COUNT * sizeof(v[0]));
  prefs.putBytes("snd2", &v[EV_MARKS], sizeof(v[0]));
  prefs.end();
}
void finishBeepAt(unsigned long atMs) {
  if (hwRev < 3) return;
  finBeepPending = true; finBeepAtMs = atMs;
}
void finishBeepCancel() { finBeepPending = false; finBeepCmdMs = 0; finTellLeft = 0; }
// 1 s after a finish given in the shared clock, whichever gate saw it. Already past: at once.
void finishBeepAtShared(uint32_t us) {
  if (hwRev < 3 || (finLastValid && us == finLastUs)) return;       // another copy of one already taken
  finLastUs = us; finLastValid = true;
  int32_t since = sdiff32(sharedMicros(), us) / 1000;
  if (since < 0) since = 0;
  finishBeepAt(millis() + (since < (int32_t)FINISH_BEEP_MS ? FINISH_BEEP_MS - since : 0));
}
// BEEP 2, from an app made for b7: it names the gate but not the instant. Count from the
// crossing this gate saw, not from now. An older crossing: beep at once.
void finishBeepFromApp(unsigned long nowMs) {
  if (finBeepCmdMs && ageMs(nowMs, finBeepCmdMs) < 1500) return;     // the second copy
  finBeepCmdMs = nowMs ? nowMs : 1;
  unsigned long since = lastBreakMs ? ageMs(nowMs, lastBreakMs) : FINISH_BEEP_MS;
  finishBeepAt(nowMs + (since < FINISH_BEEP_MS ? FINISH_BEEP_MS - since : 0));
}
void buzzService(unsigned long nowMs) {
  if (hwRev < 3) return;
  if (finTellLeft && (long)(nowMs - finTellAtMs) >= 0) {       // the other gate beeps too
    uint8_t f[7] = { V2_BEEP, GATE_ID_ALL, 5 };
    putU32(&f[3], saFinishUs);
    esp_now_send(bcastMAC, f, sizeof(f));
    finTellLeft--; finTellAtMs = nowMs + FIN_TELL_GAP_MS;
  }
  if (plOn && (long)(nowMs - plEndMs) >= 0) {
    if (plSounding) {
      buzzDrive(0); plSounding = false;
      if (plLeft == 0) plOn = plFirst = false;
      else plEndMs = nowMs + plGapMs;
    } else {
      buzzDrive(plDuty); plSounding = true; plLeft--;
      plEndMs = nowMs + plMs;
    }
  }
  // waits for any sound already playing (a low battery warning) to end
  if (finBeepPending && !plOn && !ssPending && (long)(nowMs - finBeepAtMs) >= 0) {
    finBeepPending = false;
    buzzPlay(EV_FINISH, false);
  }
}

// A start is a list of beeps, each with the wait before it. Every beep is reported as it starts
// (BUZZER_FIRED, flags = which one), so the app's words follow the gate and never a timer of its
// own. The go is the timing reference: stamped in the shared clock at the instant its tone
// starts. The app takes off the sound's travel time.
StartStep startStep(uint8_t ev, uint16_t minMs, uint16_t maxMs, uint8_t bf) {
  return { evSound[ev], EV_DUTY[ev], EV_GAP_MS[ev], minMs, maxMs, bf };
}
bool startBeepsRead(const uint8_t* f, uint8_t len, StartStep* to) {
  uint8_t n = f[3], p = 4;
  if (n < 1 || n > SS_MAX) return false;
  for (uint8_t i = 0; i < n; i++) {
    if (p + 3 > len) return false;
    uint8_t what = f[p], ev = what & 0x3F;
    bool go = (what & 0x80) != 0;
    if (go != (i == n - 1)) return false;
    uint16_t mn = (uint16_t)(f[p + 1] | (f[p + 2] << 8)), mx = mn;
    p += 3;
    if (what & 0x40) {
      if (p + 2 > len) return false;
      mx = (uint16_t)(f[p] | (f[p + 1] << 8)); p += 2;
    }
    uint8_t bf = (uint8_t)((i + 1) << BF_STEP_SHIFT) | (go ? BF_GO : ev == EV_MARKS ? BF_MARKS : ev == EV_SET ? BF_SET : 0);
    if (ev < EV_COUNT) to[i] = startStep(ev, mn, mx, bf);
    else if (ev == 0x3F) {
      if (p + 4 > len) return false;
      uint32_t v = rd32(&f[p]); uint8_t loud = (v >> 25) & 3; p += 4;
      Sound snd;
      if (!soundUnpack(v & 0x1FFFFFFUL, snd)) return false;
      to[i] = { snd, loud == 0 ? QUIET : loud == 1 ? MID : LOUD, 100, mn, mx, bf };
    }
    else return false;
  }
  return true;
}
// The app sends each start in copies. Remembered past a cancel, or a late copy would bring the
// start back.
bool startIsCopy(uint8_t seq) {
  bool copy = ssSeqValid && seq == ssSeq && ageMs(millis(), ssSeqMs) < 3000;
  ssSeq = seq; ssSeqMs = millis(); ssSeqValid = true;
  return copy;
}
uint32_t startWaitMs(const StartStep& s) {
  return s.maxMs > s.minMs ? s.minMs + esp_random() % ((uint32_t)(s.maxMs - s.minMs) + 1) : s.minMs;
}
void startSignalBegin(const StartStep* steps, uint8_t count) {
  if (hwRev < 3 || updBusy()) return;
  finishBeepCancel();
  if (ssPending) buzzStop();                      // replaced by a new one
  memcpy(ssStep, steps, count * sizeof(StartStep));
  ssCount = count; ssNext = 0;
  ssAtMs = millis() + startWaitMs(ssStep[0]);
  ssPending = true;
  markActivity();
  lastInfoFlags = 0xFF;                           // partners: full rate now
  startSignalService(millis());                   // "set" at once, for an older app
}
void startSignalCancel() {
  if (!ssPending) return;
  ssPending = false; buzzStop();
  lastInfoFlags = 0xFF;
}
// The phone that asked for a start is gone, so nobody can call it off or time it. The start
// gate may be the other one.
void startSignalPhoneLeft() {
  if (!ssFromPhone) return;
  ssFromPhone = false;
  startSignalCancel();
  uint8_t f[7] = { V2_START_SIGNAL, GATE_ID_ALL, 0, 0, 0, 0, 0 };
  esp_now_send(bcastMAC, f, sizeof(f));
  rebSchedule(f, 2);
}
void startSignalService(unsigned long nowMs) {
  if (!ssPending) return;
  const StartStep& s = ssStep[ssNext];
  if (!plOn) buzzTune(s.snd.hz);                  // in the silence, so the beep itself has nothing to set up
  if ((long)(nowMs - ssAtMs) < 0) return;
  bool go = (s.bf & BF_GO) != 0;
  if (go) ssPending = false;
  buzzStart(s.snd, s.duty, s.gapMs, true);
  uint32_t us = sharedMicros();
  v2EmitLocalEvent(V2_BUZZER_FIRED, us, s.bf);
  if (go) { lastInfoFlags = 0xFF; return; }
  uint32_t lengthMs = (uint32_t)s.snd.ms * s.snd.n + (uint32_t)s.gapMs * (s.snd.n - 1);   // first beep to last
  ssNext++;
  ssAtMs = nowMs + lengthMs + startWaitMs(ssStep[ssNext]);
}

// ===================== g2: GATE_INFO (0x22) ================================
//   [0] 0x22  [1] ver  [2] gate_id  [3] hw_rev  [4] caps2  [5] battery %
//   [6..7] battery mV (u16 LE, 0 = none)  [8] flags  [9] fw_ver
//   [10] flags2 (bit0 BLOCKED, bit1 TIMING)                                   (11 bytes)
//   rev 3 only: [11] beep event  [12..15] its sound (soundPack), in turns     (16 bytes)
// Version stays 1: these are appends, and readers take v1 fields from a longer frame.
// 16 is the most an older bridge passes on to the app.
void sendGateInfo() {
  uint8_t f[16];
  uint8_t len = hwRev >= 3 ? 16 : 11;
  f[0] = V2_GATE_INFO; f[1] = GATE_INFO_VER; f[2] = v2GateId; f[3] = hwRev;
  f[4] = caps2(); f[5] = (hwRev >= 3) ? battPct : 0xFF;
  f[6] = battMv & 0xFF; f[7] = (battMv >> 8) & 0xFF;
  f[8] = gateInfoFlags(); f[9] = V2_FW_VER;
  f[10] = gateInfoFlags2();
  f[11] = infoEv; putU32(&f[12], soundPack(evSound[infoEv]));
  esp_now_send(bcastMAC, f, len);
  notifyEvent(f, len);                            // the app learns the bridge's own info
}
void notePeerInfo(const uint8_t* src, const uint8_t* f, uint8_t len) {
  if (len < 10) return;
  int i = findPeer(src);
  if (i < 0) return;
  // The other gate has just started something new: its rep, not the last one, has the sound.
  if (f[8] & ~peerInfoFlags[i] & (GI_SA_ACTIVE | GI_APP_ARMED)) finishBeepCancel();
  // The gate with the phone has lost it, during a start that came through it.
  if (!ssFromPhone && (peerInfoFlags[i] & ~f[8] & GI_PHONE)) startSignalCancel();
  peerInfoFlags[i] = f[8]; peerInfoPct[i] = f[5]; peerInfoMs[i] = millis();
  peerInfoCaps[i] = f[4]; peerInfoFlags2[i] = len >= 11 ? f[10] : 0;
}
void gateInfoService(unsigned long nowMs) {
  // blocked: broken and not cleared for BLOCKED_HOLD_MS
  gateBlocked = v2LastBeam && beamBrokenSinceMs && ageMs(nowMs, beamBrokenSinceMs) >= BLOCKED_HOLD_MS;
  uint8_t fl = gateInfoFlags();
  uint8_t fl2 = gateInfoFlags2();
  bool changed = (fl != lastInfoFlags) || (fl2 != lastInfoFlags2);
  if (changed || (nowMs - lastInfoMs) >= GATE_INFO_PERIOD_MS) {
    lastInfoFlags = fl; lastInfoFlags2 = fl2; lastInfoMs = nowMs;
    sendGateInfo();
    if (changed) infoRepeatDueMs = nowMs + 15;    // one spaced repeat for a change
    else infoEv = (infoEv + 1) % EV_COUNT;
  } else if (infoRepeatDueMs && (long)(nowMs - infoRepeatDueMs) >= 0) {
    infoRepeatDueMs = 0;
    sendGateInfo();
  } else if (infoEvLeft && ageMs(nowMs, infoEvNextMs) >= 40) {
    infoEvNextMs = nowMs;
    if (timingActive(nowMs)) infoEvLeft = 0;       // the app asks again when it is free
    else { sendGateInfo(); infoEv = (infoEv + 1) % EV_COUNT; infoEvLeft--; }
  }
  // a phone that connects or leaves resets what this gate knows about the app
  if (bleConnected != lastBleConnected) {
    lastBleConnected = bleConnected;
    appArmSeen = false; appArmed = false;
    if (!bleConnected) startSignalPhoneLeft();
    markActivity();
  }
  if (appArmed && ageMs(nowMs, appArmRefreshMs) > APP_ARM_TTL_MS) appArmed = false;   // app killed
}

// ===================== g2: distance preview ================================
//   DIST 0x23: [0] 0x23 [1] gate_id [2..3] distance cm (u16 LE, 0 = nothing in
//   range: the sensor outputs 0 below strength 100) [4..5] strength (u16 LE,
//   65535 = overexposed) [6] flags bit0 WOULD_TRIGGER (the detection rule, same
//   numbers), bit1 BLOCKED                                              (7 bytes)
void previewService(unsigned long nowMs) {
  if (!previewUntilMs) return;
  if (timingActive(nowMs) || (long)(nowMs - previewUntilMs) >= 0) { previewUntilMs = 0; return; }
  if (!lunaHaveFrame || (nowMs - previewLastSentMs) < PREVIEW_PERIOD_MS) return;
  previewLastSentMs = nowMs;
  lunaHaveFrame = false;                           // one reading per sensor frame at 10 Hz
  uint8_t f[7];
  f[0] = V2_DIST; f[1] = v2GateId;
  f[2] = lunaLastDist & 0xFF; f[3] = lunaLastDist >> 8;
  f[4] = lunaLastAmp & 0xFF;  f[5] = lunaLastAmp >> 8;
  bool would = (lunaLastDist > 0 && lunaLastDist <= params.thresholdCm);   // == v2BeamDetect's rule
  f[6] = (would ? 0x01 : 0) | (gateBlocked ? 0x02 : 0);
  if (bleConnected) notifyEvent(f, sizeof(f));
  else esp_now_send(bcastMAC, f, sizeof(f));       // the bridge relays it
}

// ===================== g2: OLED dim/off, auto-off ==========================
void oledService(unsigned long nowMs) {
  if (!has_display) return;
  if (timingActive(nowMs) || updBusy()) lastActivityMs = nowMs;   // never dims or blanks while armed
  unsigned long idle = ageMs(nowMs, lastActivityMs);
  uint8_t want = 2;
  if (xp.oledOffS && idle >= (unsigned long)xp.oledOffS * 1000UL) want = 0;
  else if (xp.oledDimS && idle >= (unsigned long)xp.oledDimS * 1000UL) want = 1;
  if (want == oledLevel) return;
  if (want == 0) u8g2.setPowerSave(1);
  else { u8g2.setPowerSave(0); u8g2.setContrast(want == 2 ? 255 : 8); lastRender[0] = '\0'; }
  oledLevel = want;
}
// Deep sleep after X idle minutes (0 = never, the default). B1 wakes the chip and
// it boots normally. The TF-Luna has no power switch on this board, so it is put
// in power saving first; lunaBootInit() takes it out on wake.
void autoOffService(unsigned long nowMs) {
  if (!xp.autoOffMin) return;
  // Timing or connected IS activity. oledService says so too, but only on a gate
  // with a display; without this a bare gate slept the moment a session ended.
  if (bleConnected || timingActive(nowMs) || updBusy()) { lastActivityMs = nowMs; return; }
  if (ageMs(nowMs, lastActivityMs) < (unsigned long)xp.autoOffMin * 60000UL) return;
  Serial.println("[power] idle — deep sleep (B1 wakes)");
  Serial2.write(LUNA_PS_ON_10, 6); delay(50);
  if (hwRev >= 3) buzzDrive(0);
  if (has_display) u8g2.setPowerSave(1);
  rtc_gpio_pullup_en((gpio_num_t)BUTTON1_PIN);
  rtc_gpio_pulldown_dis((gpio_num_t)BUTTON1_PIN);
  esp_sleep_enable_ext0_wakeup((gpio_num_t)BUTTON1_PIN, 0);
  esp_deep_sleep_start();
}

// ===================== g2: bring-up tests over serial (docs/V3-BRING-UP.md) ==
// One line in, one line out, ending PASS or FAIL plus what to look at. They refuse
// to run while anything is timing: printing blocks the loop, and BATTCAL writes flash.
bool testBusy(unsigned long nowMs) {
  if (!timingActive(nowMs) && !(bleConnected && !appArmSeen)) return false;
  Serial.println("BUSY: a run is armed or an old app is connected. Finish it or disconnect the phone");
  return true;
}
bool testUpdate();
bool needRev3() {
  if (hwRev >= 3) return true;
  Serial.println("FAIL: this board is set to rev 2. On a v3 board send HWREV 3 first");
  return false;
}
uint16_t battPinMv() {
  uint32_t sum = 0;
  for (int i = 0; i < 64; i++) sum += analogReadMilliVolts(BATT_PIN_V3);
  return (uint16_t)(sum / 64);
}
bool testBatt() {
  if (!needRev3()) return false;
  uint16_t pin = battPinMv();
  uint16_t cell = (uint16_t)(pin * 2.0f * battCal);
  Serial.printf("BATT pin_mv=%u cell_mv=%u pct=%u cal=%.3f%s  ", (unsigned)pin, (unsigned)cell,
                (unsigned)battPercentFromMv(cell), (double)battCal, battCal == 1.0f ? " (not calibrated)" : "");
  if (pin < 100)  { Serial.println("FAIL: no cell voltage. Battery1 pin 1, R5, R6"); return false; }
  if (pin > 2200) { Serial.println("FAIL: too high. Is 5 V on Battery1 pin 1? Or R6 open"); return false; }
  if (cell < 3300) { Serial.println("FAIL: cell flat, or R5/R6 wrong. Measure the cell"); return false; }
  Serial.println("PASS");
  return true;
}
// mv = the cell on a multimeter, 0 = forget the calibration.
void battCalibrate(int mv) {
  if (!needRev3()) return;
  float c = 1.0f;
  if (mv != 0) {
    if (mv < 3000 || mv > 4300) { Serial.println("BATTCAL FAIL: give the cell in millivolts, e.g. BATTCAL 3987"); return; }
    uint16_t pin = battPinMv();
    c = pin ? mv / (pin * 2.0f) : 0;
    if (c < 0.90f || c > 1.10f) {
      Serial.printf("BATTCAL FAIL: pin_mv=%u is more than 10%% from the meter. Not saved. Check R5, R6 and the meter\n", (unsigned)pin);
      return;
    }
  }
  if (!prefs.begin("hw", false)) { Serial.println("BATTCAL FAIL: could not save"); return; }
  if (mv) prefs.putFloat("bcal", c); else prefs.remove("bcal");
  prefs.end();
  battCal = c; battEmaMv = 0; battAccum = 0; battN = 0;   // no blend of old and new
  Serial.printf("BATTCAL saved cal=%.3f  PASS\n", (double)battCal);
}
bool testLuna() {
  Serial.printf("LUNA frames/s=%lu bytes/s=%lu bad/s=%lu dist_cm=%u strength=%u mode=%s rate250=%s  ",
                (unsigned long)lunaFps, (unsigned long)lunaBytesSec, (unsigned long)lunaBadSec,
                (unsigned)lunaLastDist, (unsigned)lunaLastAmp,
                lunaLow ? "power-saving" : (lunaWaking ? "waking" : "normal"), lunaRateOk ? "confirmed" : "unconfirmed");
  if (lunaBytesSec == 0) { Serial.println("FAIL: no data at all. 5 V on LUNA1 pin 1, then the wire on pin 3"); return false; }
  if (lunaFps == 0) { Serial.println("FAIL: bytes but no valid frames. Wrong baud rate or a bad connection"); return false; }
  if (lunaLow && lunaFps >= 8 && lunaFps <= 12) { Serial.println("PASS (idle, 10 a second)"); return true; }
  if (lunaFps >= 240 && lunaFps <= 260) { Serial.println("PASS"); return true; }
  if (lunaWaking || lunaPend != LP_NONE) { Serial.println("changing speed, ask again in 2 s"); return false; }
  Serial.println(lunaRateOk ? "FAIL: wrong rate. Frames are being lost, or the 5 V supply dips"
                            : "FAIL: it talks but does not listen. The wire on LUNA1 pin 2");
  return false;
}
bool testOled() {
  bool at3C = detectDisplay();
  Wire.beginTransmission(0x3D);
  bool at3D = (Wire.endTransmission() == 0);
  Serial.printf("OLED 0x3C=%s 0x3D=%s  ", at3C ? "yes" : "no", at3D ? "yes" : "no");
  if (!at3C) {
    Serial.println(at3D ? "FAIL: it is set to 0x3D. Move the address link on the module"
                        : "FAIL: nothing answers. Module pin order (GND, VCC, SCL, SDA), then the solder joints");
    return false;
  }
  if (!has_display) { Serial.println("FAIL: it answers now but not at power-up. Restart the gate"); return false; }
  Serial.println("PASS");
  return true;
}
bool testPeers(unsigned long nowMs) {
  bool ok = false;
  Serial.printf("PEERS me=%02X:%02X:%02X:%02X:%02X:%02X set=%u role=%s synced=%s\n", myMac[0], myMac[1], myMac[2],
                myMac[3], myMac[4], myMac[5], (unsigned)bootedSetNumber, isMaster ? "master" : "follower", timeSynced ? "yes" : "no");
  for (int i = 0; i < PEER_SLOTS; i++) {
    if (!peerLastMs[i]) continue;
    unsigned long age = ageMs(nowMs, peerLastMs[i]);
    bool same = peerSet[i] == bootedSetNumber;
    Serial.printf("  %02X:%02X:%02X:%02X:%02X:%02X set=%u heard %lu ms ago%s\n", peerMacs[i][0], peerMacs[i][1], peerMacs[i][2],
                  peerMacs[i][3], peerMacs[i][4], peerMacs[i][5], (unsigned)peerSet[i], (unsigned long)age, same ? "" : " (another set)");
    if (same && age < PEER_TIMEOUT_MS) ok = true;
  }
  if (!ok) Serial.println("PEERS FAIL: no other gate on this set. Is it on, nearby, and on the same set number?");
  else if (!timeSynced) Serial.println("PEERS FAIL: gate heard but clocks not synced. Wait 10 s and ask again");
  else Serial.println("PEERS PASS");
  return ok && timeSynced;
}
void testButtonsStart(unsigned long nowMs) {
  btnSeen = 0; btnTestEndMs = nowMs + 15000;
  if (btnTestEndMs == 0) btnTestEndMs = 1;
  Serial.printf("BTN now: B1=%s B2=%s. Press and release each within 15 s\n",
                digitalRead(BUTTON1_PIN) == LOW ? "DOWN" : "up", digitalRead(BUTTON2_PIN) == LOW ? "DOWN" : "up");
}
// The two tests that take time run from loop(), so the gate keeps working meanwhile.
void testService(unsigned long nowMs) {
  if (oledTestEndMs && (timingActive(nowMs) || (long)(nowMs - oledTestEndMs) >= 0)) { oledTestEndMs = 0; lastRender[0] = '\0'; }
  if (btnTestEndMs) {
    const int pins[2] = { BUTTON1_PIN, BUTTON2_PIN };
    for (int i = 0; i < 2; i++) {
      bool down = digitalRead(pins[i]) == LOW;
      uint8_t pressed = 1 << i, released = 4 << i;
      if (down && !(btnSeen & pressed)) { btnSeen |= pressed; Serial.printf("  B%d pressed\n", i + 1); }
      if (!down && (btnSeen & pressed) && !(btnSeen & released)) { btnSeen |= released; Serial.printf("  B%d released\n", i + 1); }
    }
    if (btnSeen == 0x0F) { btnTestEndMs = 0; Serial.println("BTN PASS"); }
    else if ((long)(nowMs - btnTestEndMs) >= 0) {
      btnTestEndMs = 0;
      for (int i = 0; i < 2; i++) {
        if (!(btnSeen & (1 << i))) Serial.printf("BTN FAIL: B%d never read as pressed. Switch, or its wire to the chip\n", i + 1);
        else if (!(btnSeen & (4 << i))) Serial.printf("BTN FAIL: B%d stuck down. Solder bridge, or the switch turned 90 degrees\n", i + 1);
      }
    }
  }
  if (watchEndMs) {
    if (timingActive(nowMs) || (long)(nowMs - watchEndMs) >= 0) { watchEndMs = 0; Serial.println("WATCH ended"); }
    else if (ageMs(nowMs, watchLastMs) >= 200) {
      watchLastMs = nowMs;
      Serial.printf("dist_cm=%u strength=%u beam=%s\n", (unsigned)lunaLastDist, (unsigned)lunaLastAmp, v2LastBeam ? "BROKEN" : "clear");
    }
  }
}
// True when the line was one of the bring-up commands.
bool testCommand(const char* c, unsigned long nowMs) {
  bool batt = strcmp(c, "BATT") == 0, cal = strncmp(c, "BATTCAL ", 8) == 0, buzz = strcmp(c, "BUZZ") == 0;
  bool luna = strcmp(c, "LUNA") == 0, watch = strcmp(c, "WATCH") == 0, oled = strcmp(c, "OLED") == 0;
  bool btn = strcmp(c, "BTN") == 0, peers = strcmp(c, "PEERS") == 0, all = strcmp(c, "TEST") == 0, upd = strcmp(c, "UPDATE?") == 0;
  if (!(batt || cal || buzz || luna || watch || oled || btn || peers || all || upd)) return false;
  if (testBusy(nowMs)) return true;
  if (batt) testBatt();
  if (cal) battCalibrate(atoi(c + 8));
  if (luna) testLuna();
  if (peers) testPeers(nowMs);
  if (upd) testUpdate();
  if (btn) testButtonsStart(nowMs);
  if (watch) { watchEndMs = nowMs + 30000; if (watchEndMs == 0) watchEndMs = 1; }
  if (buzz && needRev3()) {                    // sounds even with beeps turned off
    buzzStart({BUZZER_HZ, 400, 3}, QUIET, 150, false);
    Serial.println("BUZZ playing 2000 Hz, quiet. PASS if you hear three equal, clean beeps");
  }
  if (oled && testOled()) {
    markActivity();
    u8g2.clearBuffer(); u8g2.drawBox(0, 0, 128, 64); u8g2.sendBuffer();
    oledStep = OLED_STEPS;                     // drop any half-sent normal frame
    oledTestEndMs = nowMs + 3000; if (oledTestEndMs == 0) oledTestEndMs = 1;
    Serial.println("  Every pixel is lit for 3 s. PASS if there are no dark lines or dots");
  }
  if (all) {
    int failed = 0;
    Serial.printf("TEST %s hwrev=%u\n", FW_BUILD, (unsigned)hwRev);
    if (!testBatt()) failed++;
    if (!testLuna()) failed++;
    if (!testOled()) failed++;
    bool b1 = digitalRead(BUTTON1_PIN) == LOW, b2 = digitalRead(BUTTON2_PIN) == LOW;
    Serial.printf("BUTTONS B1=%s B2=%s  %s\n", b1 ? "DOWN" : "up", b2 ? "DOWN" : "up", (b1 || b2) ? "FAIL: one reads pressed" : "PASS");
    if (b1 || b2) failed++;
    if (!testPeers(nowMs)) failed++;
    if (failed) Serial.printf("TEST: %d FAILED\n", failed); else Serial.println("TEST: ALL PASS. Still to do by hand: BUZZ, OLED, BTN");
  }
  return true;
}

// ===================== g2: USB serial commands =============================
//   HWREV 2|3   store the board revision (provisioning, once at flashing) and reboot
//   HWREV?      print it
//   LOOPSTAT    worst loop time since the last LOOPSTAT, TF-Luna frames/s, mode,
//               last measured wake time, battery, ARM state
void serialService() {
  while (Serial.available() > 0) {
    char c = (char)Serial.read();
    if (c == '\r') continue;
    if (c != '\n') { if (serPos < sizeof(serBuf) - 1) serBuf[serPos++] = (char)toupper(c); continue; }
    serBuf[serPos] = '\0'; serPos = 0;
    if (strcmp(serBuf, "HWREV?") == 0) {
      Serial.printf("HWREV %u\n", (unsigned)hwRev);
    } else if (strncmp(serBuf, "HWREV ", 6) == 0) {
      int r = atoi(serBuf + 6);
      if (r != 2 && r != 3) { Serial.println("HWREV: use 2 or 3"); continue; }
      if (prefs.begin("hw", false)) { prefs.putUChar("rev", (uint8_t)r); prefs.end(); }
      Serial.printf("HWREV %d saved — rebooting\n", r);
      delay(100);
      ESP.restart();
    } else if (strcmp(serBuf, "LOOPSTAT") == 0) {
      Serial.printf("LOOPSTAT max_loop_us=%lu luna_fps=%lu luna=%s rate250=%s wake_ms=%ld "
                    "cpu_mhz=%u hwrev=%u batt_mv=%u batt_pct=%u low=%u phone=%u arm_seen=%u armed=%u\n",
                    loopMaxUs, (unsigned long)lunaFps, lunaLow ? "power-saving" : (lunaWaking ? "waking" : "normal"),
                    lunaRateOk ? "confirmed" : "unconfirmed", lunaLastWakeMs, (unsigned)getCpuFrequencyMhz(),
                    (unsigned)hwRev, (unsigned)battMv, (unsigned)battPct, battLow ? 1u : 0u,
                    bleConnected ? 1u : 0u, appArmSeen ? 1u : 0u, appArmed ? 1u : 0u);
      loopMaxUs = 0;
    } else if (testCommand(serBuf, millis())) {
      // handled
    } else if (serBuf[0]) {
      Serial.println("commands: HWREV 2|3, HWREV?, LOOPSTAT, TEST, BATT, BATTCAL <mV>, BUZZ, LUNA, WATCH, OLED, BTN, PEERS, UPDATE?");
    }
  }
}

// ===================== g2: updates from the phone (gate_update.h) ==========
uint8_t updHostRefuses(bool confirmed) {
  if (timingActive(millis())) return UW_TIMING;
  if (hwRev >= 3 && battPct != 0xFF) return battPct < 30 ? UW_BATT_LOW : UW_OK;
  return confirmed ? UW_OK : UW_BATT_UNKNOWN;          // no battery reading: the coach has to say it is charged
}
uint8_t updHostHealth() {
  return (lunaAtFull() ? 0 : UH_SENSOR) | (radioSent ? 0 : UH_RADIO) | (bleUp ? 0 : UH_BLUETOOTH);
}
// As they would load after a restart: a distance set for this session only is not one of them.
void updHostKeep(UpdKeep& k) {
  Params live = params;
  paramsLoad();
  memset(&k, 0, sizeof(k));
  k.hwRev = hwRev; k.setNumber = params.setNumber; k.thresholdCm = params.thresholdCm;
  k.sensorOk = lunaLow || lunaAtFull();
  params = live;
}
void updHostNotify(const uint8_t* f, size_t n) {
  if (!chUpdate || !bleConnected) return;
  chUpdate->setValue(f, n);
  chUpdate->notify();
}
void updHostChanged() { lastInfoFlags = 0xFF; markActivity(); }
// UPDATE? over serial: can this board be updated from a phone, and by whose key?
bool testUpdate() {
  const esp_partition_t* run = esp_ota_get_running_partition();
  const esp_partition_t* other = esp_ota_get_next_update_partition(nullptr);
  Serial.printf("UPDATE running=%s spare=%s %lu bytes, %s, key=%08lX  ", run->label, other ? other->label : "none",
                other ? (unsigned long)other->size : 0UL, updHavePrevious ? "a previous version in it" : "empty", (unsigned long)updKeyId(0));
  if (!other || other->size < 0x1E0000) { Serial.println("FAIL: wrong partition scheme. Flash again with Minimal SPIFFS"); return false; }
  Serial.println("PASS if the key matches the one on your key card");
  return true;
}
// Both buttons held from power-up for 5 s: the version before this one. The way back when the
// new one starts but misbehaves, so it needs nothing but the buttons. True: they were held.
bool updBootButtons() {
  if (digitalRead(BUTTON1_PIN) != LOW || digitalRead(BUTTON2_PIN) != LOW) return false;
  Serial.println("[update] B1 and B2 held: hold 5 s for the previous version");
  auto say = [](const char* a, const char* b) {
    if (!has_display) return;
    u8g2.clearBuffer(); u8g2.setFont(u8g2_font_ncenB10_tr);
    u8g2.drawStr(0, 24, a); u8g2.drawStr(0, 44, b); u8g2.sendBuffer();
  };
  say("HOLD 5 s FOR", "OLD VERSION");
  for (int i = 0; i < 100; i++) {
    delay(50);
    if (digitalRead(BUTTON1_PIN) != LOW || digitalRead(BUTTON2_PIN) != LOW) return true;   // let go: carry on
  }
  uint8_t no = updGoBack();
  Serial.printf("[update] %s\n", no ? "there is no previous version" : "going back to the previous version");
  if (no) { say("NO OLD", "VERSION"); delay(2000); return true; }
  say("GOING BACK", "Keep on"); delay(1500);
  esp_restart();
  return true;
}

// ===================== feature detect ======================================
bool detectDisplay() {
  Wire.beginTransmission(OLED_I2C_ADDR);
  return (Wire.endTransmission() == 0);
}

// ===================== BLE =================================================
class ServerCallbacks : public NimBLEServerCallbacks {
  void onConnect(NimBLEServer* s, NimBLEConnInfo& info) override {
    (void)s;
    bleConnected = true;
    Serial.println("BLE central connected");
    pendingConnHandle = info.getConnHandle();
    connParamDueMs = millis() + CONN_PARAM_DELAY_MS;
    connParamPending = true;
  }
  void onDisconnect(NimBLEServer* s, NimBLEConnInfo& info, int reason) override {
    (void)s; (void)info; (void)reason;
    bleConnected = false;
    connParamPending = false;
    Serial.println("BLE central disconnected — re-advertising");
    NimBLEDevice::startAdvertising();
  }
};

// Runs on the NimBLE task — only stash the frame; loop() executes it.
class CommandCallbacks : public NimBLECharacteristicCallbacks {
  void onWrite(NimBLECharacteristic* c, NimBLEConnInfo& info) override {
    (void)info;
    std::string v = c->getValue();
    if (v.size() < 1) return;
    uint8_t nh = (v2CmdHead + 1) % V2_CMD_SLOTS;
    if (nh == v2CmdTail) return;      // full: drop the newest, never overwrite one in use
    size_t n = v.size(); if (n > sizeof(v2CmdBuf[0])) n = sizeof(v2CmdBuf[0]);
    memcpy(v2CmdBuf[v2CmdHead], v.data(), n);
    v2CmdLen[v2CmdHead] = (uint8_t)n;
    __sync_synchronize();             // the other core must see the slot before the head
    v2CmdHead = nh;
  }
};

class UpdateCallbacks : public NimBLECharacteristicCallbacks {
  void onWrite(NimBLECharacteristic* c, NimBLEConnInfo& info) override {
    (void)info;
    std::string v = c->getValue();
    updOnWrite((const uint8_t*)v.data(), v.size());
  }
};

void setupBLE() {
  NimBLEDevice::init("EqualSplit-Gate");
  NimBLEDevice::setPower(ESP_PWR_LVL_P9);
  NimBLEServer* server = NimBLEDevice::createServer();
  server->setCallbacks(new ServerCallbacks());
  NimBLEService* svc = server->createService(UUID_SERVICE);
  NimBLECharacteristic* chCmd = svc->createCharacteristic(UUID_COMMAND, NIMBLE_PROPERTY::WRITE);
  chCmd->setCallbacks(new CommandCallbacks());
  chEvent = svc->createCharacteristic(UUID_EVENT, NIMBLE_PROPERTY::NOTIFY);
  // Last, so the two above keep the places a phone may have remembered.
  chUpdate = svc->createCharacteristic(UUID_UPDATE, NIMBLE_PROPERTY::WRITE | NIMBLE_PROPERTY::WRITE_NR | NIMBLE_PROPERTY::NOTIFY);
  chUpdate->setCallbacks(new UpdateCallbacks());
  svc->start();
  NimBLEAdvertising* adv = NimBLEDevice::getAdvertising();
  adv->addServiceUUID(UUID_SERVICE);   // ADV packet — app still scans by service UUID (unchanged)

  // g1-a3: carry the ACTIVE set in the SCAN RESPONSE as manufacturer data, so a
  // dashboard can enumerate WHICH SETS ARE POWERED without connecting to any gate
  // — the one capability that must exist before freeze (post-connect labeling via
  // STATUS_REPLY caps can never enumerate without first connecting). The human
  // name is unchanged; the set rides as company id 0xFFFF (unregistered/test) + a
  // single byte = bootedSetNumber. Set here because bootedSetNumber is known
  // before setupBLE() runs. GATT and the connected data path are untouched.
  NimBLEAdvertisementData scanData;
  scanData.setName("EqualSplit-Gate");                  // keep the name in the scan response
  uint8_t mfg[3] = { 0xFF, 0xFF, bootedSetNumber };     // [0..1] company id 0xFFFF LE, [2] set
  scanData.setManufacturerData(mfg, sizeof(mfg));
  adv->setScanResponseData(scanData);
  adv->enableScanResponse(true);

  bleUp = NimBLEDevice::startAdvertising();
  Serial.printf("BLE advertising as EqualSplit-Gate (set %u in mfg-data)\n", bootedSetNumber);
}

// Fire the deferred 15ms conn-interval request once, after the link settles.
void serviceConnParam() {
  if (!connParamPending) return;
  if (!bleConnected) { connParamPending = false; return; }
  if ((long)(millis() - connParamDueMs) < 0) return;
  connParamPending = false;
  NimBLEServer* s = NimBLEDevice::getServer();
  if (!s) return;
  s->updateConnParams(pendingConnHandle, 12, 12, 0, 400);   // 15ms, 4s timeout
}

// ===================== setup / loop ========================================
void setup() {
  Serial.begin(115200);
  delay(150);
  Serial.printf("\n[boot] EqualSplit %s | compiled %s %s\n", FW_BUILD, __DATE__, __TIME__);
#if EQ_BAD_VERSION == 1              // bench only (docs/GATE-UPDATE-TEST.md): versions that must undo themselves
  abort();
#elif EQ_BAD_VERSION == 2
  for (;;) delay(1000);
#endif

  Serial2.begin(115200, SERIAL_8N1, LUNA_RX, LUNA_TX);
#if EQ_CPU_80MHZ
  setCpuFrequencyMhz(80);
#endif
  hwRevLoad();
  extParamsLoad();
  Serial.printf("[boot] hw rev %u (NVS), cpu %u MHz\n", (unsigned)hwRev, (unsigned)getCpuFrequencyMhz());

  Wire.begin(21, 22);
  Wire.setClock(400000);
  has_display = detectDisplay();
  Serial.printf("[boot] display %s\n", has_display ? "detected" : "absent");
  if (has_display) u8g2.begin();

  rtc_gpio_deinit((gpio_num_t)BUTTON1_PIN);    // back to a normal pin after a deep-sleep wake
  pinMode(BUTTON1_PIN, INPUT_PULLUP);
  pinMode(BUTTON2_PIN, INPUT_PULLUP);
  if (hwRev >= 3) {
    // rev 3: GPIO25 is unconnected and is never driven. The buzzer MOSFET's gate
    // has an external pulldown, so it is off until LEDC takes the pin.
    ledcAttach(BUZZER_PIN_V3, BUZZER_HZ, 10);
    buzzDrive(0); plHz = BUZZER_HZ;
    analogSetPinAttenuation(BATT_PIN_V3, ADC_11db);
  } else {
    pinMode(BUZZER_PIN, OUTPUT);              // rev 2: exactly a3
    digitalWrite(BUZZER_PIN, LOW);
  }

  // Params BEFORE the splash (g1): the splash shows the set number, and the radio
  // channel derives from the loaded set. A held B1 at boot restores defaults —
  // incl. Set 1/ch1 the SAME boot — the non-BLE recovery path (§8.1, SETS-G1 §4).
  paramsLoad();
  updBoot();                                   // on trial? Are the settings still what they were?
  // NOT when B1 is what woke us from auto-off: the finger is still on it, and every
  // wake would have wiped the detection distance and the set number.
  bool wokeByB1 = (esp_sleep_get_wakeup_cause() == ESP_SLEEP_WAKEUP_EXT0);
  bool both = !wokeByB1 && updBootButtons();    // B1 on its own restores the defaults, as before
  if (!wokeByB1 && !both && digitalRead(BUTTON1_PIN) == LOW) {
    Serial.println("[boot] B1 held — restoring default params");
    paramsRestoreDefaults();
    if (has_display) {
      u8g2.clearBuffer();
      u8g2.setFont(u8g2_font_ncenB10_tr);
      u8g2.drawStr(0, 24, "PARAMS");
      u8g2.drawStr(0, 44, "RESET");
      u8g2.sendBuffer();
      delay(800);
    }
  }
  clampParams();
  bootedSetNumber = params.setNumber;                 // the set this boot runs on
  espnowChannel   = setToChannel(bootedSetNumber);    // reboot-to-apply: fixed for this boot
  Serial.printf("[boot] set %u -> ch %u\n", bootedSetNumber, espnowChannel);

  if (has_display) {
    u8g2.clearBuffer();
    u8g2.setFont(u8g2_font_ncenB14_tr);
    u8g2.drawStr(5, 35, "EqualSplit");
    u8g2.setFont(u8g2_font_ncenB08_tr);
    char sb[10];
    sprintf(sb, "SET %u", (unsigned)bootedSetNumber);
    u8g2.drawStr(48, 55, sb);
    u8g2.sendBuffer();
    delay(1500);
  }

  lunaBootInit();                              // g2: PS off + 250 Hz, each verified by its echo

  WiFi.mode(WIFI_STA);
  WiFi.setSleep(false);                                         // radio awake for ESP-NOW RX (§15)
  esp_wifi_set_channel(espnowChannel, WIFI_SECOND_CHAN_NONE);   // pin the SET's channel (g1)

  esp_err_t macErr = esp_efuse_mac_get_default(myMac);          // eFuse MAC (valid this early)
  Serial.printf("[boot] MAC %02X:%02X:%02X:%02X:%02X:%02X (efuse err=%d)\n",
                myMac[0], myMac[1], myMac[2], myMac[3], myMac[4], myMac[5], macErr);
  memcpy(lowestMac, myMac, 6);           // election seed: master until we hear lower

  if (esp_now_init() != ESP_OK) {
    Serial.println("ESP-NOW init FAILED");
    if (has_display) {
      u8g2.clearBuffer();
      u8g2.setFont(u8g2_font_ncenB10_tr);
      u8g2.drawStr(0, 20, "ESP-NOW");
      u8g2.drawStr(0, 40, "Error!");
      u8g2.sendBuffer();
    }
    return;
  }
  esp_now_register_send_cb(onDataSent);
  esp_now_register_recv_cb(onDataRecv);

  esp_now_peer_info_t bpeer = {};
  memcpy(bpeer.peer_addr, bcastMAC, 6);
  bpeer.channel = espnowChannel;
  bpeer.encrypt = false;
  if (esp_now_add_peer(&bpeer) != ESP_OK) Serial.println("Failed to add broadcast peer");

  setupBLE();                                                   // after ESP-NOW (coex, §10)
  WiFi.setSleep(false);                                         // re-assert: BLE coex can re-enable PS
  esp_wifi_set_channel(espnowChannel, WIFI_SECOND_CHAN_NONE);

  saState = SA_SYNCING;
  markActivity();
  buzzPlay(EV_POWERON, false);                 // rev 3: quiet power-on beep
  Serial.println("[boot] ready");
}

void loop() {
  unsigned long now = millis();
#if EQ_BAD_VERSION == 3
  if (now > 15000) abort();
#endif
  { unsigned long us = micros();               // g2: worst loop period, for LOOPSTAT
    if (loopLastUs && (us - loopLastUs) > loopMaxUs) loopMaxUs = us - loopLastUs;
    loopLastUs = us; }

  serviceConnParam();
  v2HandleCommand();        // consume a v2 command stashed by the NimBLE task
  v2ProcessInbound();       // handle/relay frames from other gates (ESP-NOW)
  v2ServiceButtons(now);    // BUTTON_PRESS + local standalone arm
  v2ServiceBuzzer(now);     // drop the buzzer pin when its pulse ends
  v2ServiceHeartbeat(now);  // self-heartbeat (broadcast + BLE relay)
  v2ServiceTimeSync(now);   // follower: ping the master for the shared clock
  v2ServiceQueue();         // drain the event ring to BLE while connected
  rebService(now);          // fire spaced event retransmits (§12.1.2)

  // LiDAR poll — feeds the always-on beam detector (emit + broadcast + standalone)
  {
    int16_t d;
#if EQ_BAD_VERSION != 4
    while (readLuna(d)) v2BeamDetect(d, micros());
#endif
  }

  saService(now);           // standalone state machine (§12.1.1)
  // g2 services — each returns at once when it has nothing to do
  startSignalService(now);  // the "go" instant first: it is a timing reference
  buzzService(now);
  lunaService(now);
  battService(now);
  gateInfoService(now);
  previewService(now);
  oledService(now);
  serialService();
  testService(now);
  autoOffService(now);
  updService(now);
  if ((now - lunaFpsWindowMs) >= 1000) {
    lunaFps = lunaFramesThisSec; lunaFramesThisSec = 0; lunaFpsWindowMs = now;
    lunaBytesSec = lunaBytesNow; lunaBadSec = lunaBadNow; lunaBytesNow = lunaBadNow = 0;
    if (lunaLow || lunaWaking || lunaPend != LP_NONE || lunaFps >= 200) lunaSlowSecs = 0;
    else if (lunaSlowSecs < 250) lunaSlowSecs++;
    if (lunaSlowSecs >= 2) lunaSlow = true;                    // stays set through the repair,
    else if (lunaFps >= 200) lunaSlow = false;                 // until a full second is fast again
  }
  if (has_display && !oledTestEndMs) {
    if (oledStep < OLED_STEPS) oledPump();
    else if ((now - lastDisplayUpdate) > 100) { lastDisplayUpdate = now; saRender(); }
  }
}
