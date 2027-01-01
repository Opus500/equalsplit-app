// Updates from the phone: the gate's half (docs/OTA-PLAN.md, docs/BLE-CONTRACT.md section 20).
// Included by gate-g2.ino, which has the #includes. Also run as it is by the PC simulator
// (firmware/host-test) and, on Espressif's emulator with the real bootloader, by
// firmware/emu-test. So nothing here may use the rest of the sketch except through the
// updHost... functions and FW_BUILD, V2_FW_VER, prefs, rd32, putU32.
//
// The new version is written to the spare half while the running one is left alone. It is used
// only if a signed description of it (version, board, size, SHA-256) came first and what was
// written matches. It then starts ON TRIAL: unless it accepts itself after a health check, the
// next restart, for any reason, is back on the old version. That part is the bootloader's.
//
// NO #pragma once: the simulator includes this once per gate.

// What the phone writes to UUID_UPDATE
#define UPD_BEGIN   0x01   // [1] bit0: "the battery is fine" confirmed by the coach  [2..77] description  [78..141] signature
#define UPD_DATA    0x02   // [1..4] position  [5..] bytes
#define UPD_FINISH  0x03
#define UPD_CANCEL  0x04
#define UPD_GO_BACK 0x05   // switch to the version in the other half
#define UPD_ASK     0x06   // answer with the whole status
#define UPD_STATUS  0x81   // the gate's one answer: see updSay()

// The signed description, 76 bytes: [0..3] "EQU1" [4] board [5] fw_ver [6..7] 0 [8..11] size
// [12..43] SHA-256 of the image [44..75] build name, zero filled
#define UPD_DESC 76
#define UPD_SIG  64        // ECDSA P-256 over the SHA-256 of the description: r then s
#define UPD_NAME 32
#define UPD_BOARD 2        // 2 = the gate-g2 family. Both board revisions run the same file

enum UpdState : uint8_t { US_IDLE, US_RECEIVING, US_RESTARTING, US_TRIAL };
enum UpdWhy : uint8_t {    // why it was refused or stopped. Numbers are on the wire: add, never renumber
  UW_OK, UW_TIMING, UW_BATT_LOW, UW_BATT_UNKNOWN, UW_ON_TRIAL, UW_BAD_REQUEST, UW_OTHER_BOARD, UW_TOO_BIG,
  UW_SIGNATURE, UW_FLASH, UW_GAP, UW_INCOMPLETE, UW_DAMAGED, UW_STOPPED, UW_TIMED_OUT, UW_NO_PREVIOUS };
enum UpdResult : uint8_t { UR_NONE, UR_KEPT, UR_WENT_BACK, UR_BY_HAND };
// Health, as bits. Saved when a trial fails, so the old version can say why.
#define UH_SETTINGS  0x01
#define UH_SENSOR    0x02
#define UH_RADIO     0x04
#define UH_BLUETOOTH 0x08
#define UH_RESTARTED 0x80  // it restarted or hung before it could say

#ifndef UPD_TRIAL_MS       // shorter in the emulator only
#define UPD_TRIAL_MS 30000UL       // up this long and healthy: accepted
#define UPD_TRIAL_MAX_MS 60000UL   // still not healthy: back to the old version
#define UPD_TRIAL_HUNG_MS 90000UL  // not even able to say so: restarted from outside loop()
#define UPD_QUIET_MS 120000UL      // the phone has sent nothing for this long: stop
#endif
#define UPD_RING 8192      // received, not yet written. The phone keeps at most 6 KB unacknowledged
#define UPD_ACK_EVERY 2048
#define UPD_CHUNK 4096

// From the sketch
uint8_t updHostRefuses(bool confirmed);                 // an UpdWhy: is this a bad moment?
uint8_t updHostHealth();                                // UH_ bits that are NOT right, now
struct UpdKeep { uint8_t hwRev, setNumber, sensorOk, spare; uint16_t thresholdCm, spare2; };
void updHostKeep(UpdKeep& k);                           // the settings as they would load from storage
void updHostNotify(const uint8_t* f, size_t n);
void updHostChanged();                                  // the state changed: tell partners, redraw

// In the image for scripts/gate-sign.mjs, which reads the version from here, so that nobody types
// it, and refuses to sign a build that could not itself be updated again.
struct UpdMark { char tag[20]; uint8_t board, fw; char build[62]; };
__attribute__((used)) const UpdMark updMark = { "EQ-UPDATE-MARK-v1", UPD_BOARD, V2_FW_VER, FW_BUILD };

struct UpdRecord {         // NVS "upd"/"rec": outlives the switch of halves
  uint8_t ver, state, why, byHand;                      // state: 0 none, 1 switching, then an UpdResult + 1
  uint32_t target;                                      // where the version being tried is
  UpdKeep keep;
};
static_assert(sizeof(UpdRecord) == 16, "both versions read this record: never change it, add another");

volatile uint8_t updState = US_IDLE;
uint8_t  updWhy = UW_OK, updResult = UR_NONE, updWentWhy = 0;
bool     updHavePrevious = false;
uint8_t  updDesc[UPD_DESC];
uint32_t updSize = 0;
// Bytes received, by the Bluetooth task, and written, by loop(). One writer each.
uint8_t* updRing = nullptr;                             // kept once taken: the Bluetooth task may be in it
volatile bool updOpen = false, updGap = false;
volatile uint32_t updIn = 0, updOut = 0;
uint8_t  updCtl[2 + UPD_DESC + UPD_SIG];
volatile uint16_t updCtlLen = 0;
uint32_t updAcked = 0;
unsigned long updHeardMs = 0, updGapMs = 0, updRestartMs = 0, updTrialMs = 0;
esp_ota_handle_t updHandle = 0;
const esp_partition_t* updPart = nullptr;
UpdKeep  updBefore;
esp_timer_handle_t updHungTimer = nullptr;

// Nothing may be timed: flash writes hold loop() up, and a version on trial is not trusted yet.
bool updBusy() { return updState != US_IDLE; }
bool updWriting() { return updState == US_RECEIVING || updState == US_RESTARTING; }

// ---------------------------------------------------------------- the record
bool updLoad(UpdRecord& r) {
  memset(&r, 0, sizeof(r));
  if (!prefs.begin("upd", true)) return false;
  size_t n = prefs.getBytes("rec", &r, sizeof(r));
  prefs.end();
  if (n == sizeof(r) && r.ver == 1) return true;
  memset(&r, 0, sizeof(r));
  return false;
}
bool updSave(UpdRecord& r) {
  r.ver = 1;
  if (!prefs.begin("upd", false)) return false;
  size_t n = prefs.putBytes("rec", &r, sizeof(r));
  prefs.end();
  return n == sizeof(r);
}

// ---------------------------------------------------------------- telling the phone
//   [0] 0x81 [1] state [2] why [3..6] bytes written so far = the next one wanted [7..10] size   (11 bytes)
//   and when asked, or when something changed:
//   [11] result of the last update [12] UH_ bits if it went back [13] bit0 there is a previous
//   version, bit1 running from the second half [14] fw_ver [15..46] build name              (47 bytes)
void updSay(bool whole) {
  uint8_t f[15 + UPD_NAME];
  memset(f, 0, sizeof(f));
  f[0] = UPD_STATUS; f[1] = updState; f[2] = updWhy;
  putU32(&f[3], updState == US_IDLE ? 0 : updOut); putU32(&f[7], updState == US_IDLE ? 0 : updSize);
  const esp_partition_t* run = esp_ota_get_running_partition();
  f[11] = updResult; f[12] = updWentWhy;
  f[13] = (updHavePrevious ? 1 : 0) | (run && run->subtype == ESP_PARTITION_SUBTYPE_APP_OTA_1 ? 2 : 0);
  f[14] = V2_FW_VER;
  for (uint8_t i = 0; i < UPD_NAME - 1 && updMark.build[i] && updMark.build[i] != ' '; i++) f[15 + i] = updMark.build[i];
  updHostNotify(f, whole ? sizeof(f) : 11);
}
void updSet(uint8_t state, uint8_t why) {
  updState = state; updWhy = why;
  updHostChanged();
  updSay(true);
}

// ---------------------------------------------------------------- is it ours?
bool updSigned(const uint8_t* desc, const uint8_t* sig) {
  uint8_t h[32];
  if (mbedtls_sha256(desc, UPD_DESC, h, 0) != 0) return false;
  bool good = false;
  mbedtls_ecp_group g; mbedtls_ecp_point q; mbedtls_mpi r, s;
  mbedtls_ecp_group_init(&g); mbedtls_ecp_point_init(&q); mbedtls_mpi_init(&r); mbedtls_mpi_init(&s);
  if (mbedtls_ecp_group_load(&g, MBEDTLS_ECP_DP_SECP256R1) == 0 &&
      mbedtls_mpi_read_binary(&r, sig, 32) == 0 && mbedtls_mpi_read_binary(&s, sig + 32, 32) == 0)
    for (size_t i = 0; i < sizeof(UPD_KEYS) / sizeof(UPD_KEYS[0]) && !good; i++)
      good = mbedtls_ecp_point_read_binary(&g, &q, UPD_KEYS[i], sizeof(UPD_KEYS[0])) == 0 &&
             mbedtls_ecp_check_pubkey(&g, &q) == 0 &&
             mbedtls_ecdsa_verify(&g, h, sizeof(h), &q, &r, &s) == 0;
  mbedtls_mpi_free(&s); mbedtls_mpi_free(&r); mbedtls_ecp_point_free(&q); mbedtls_ecp_group_free(&g);
  return good;
}
// The first 4 bytes of the SHA-256 of a public key: short enough to compare by eye.
uint32_t updKeyId(uint8_t i) { uint8_t h[32]; mbedtls_sha256(UPD_KEYS[i], sizeof(UPD_KEYS[0]), h, 0); return ((uint32_t)h[0] << 24) | ((uint32_t)h[1] << 16) | (h[2] << 8) | h[3]; }

// ---------------------------------------------------------------- receiving
// On the Bluetooth task. Bytes in order go in the ring; everything else waits for loop().
void updOnWrite(const uint8_t* f, size_t n) {
  if (n < 1) return;
  if (f[0] != UPD_DATA) {
    if (updCtlLen || n > sizeof(updCtl)) return;        // one at a time: the phone asks again
    memcpy(updCtl, f, n);
    __sync_synchronize();
    updCtlLen = (uint16_t)n;
    return;
  }
  if (!updOpen || n < 6) return;
  uint32_t at = updIn, len = n - 5;
  if (rd32(&f[1]) != at || len > updSize - at || len > UPD_RING - (at - updOut)) { updGap = true; return; }
  uint32_t p = at % UPD_RING, first = UPD_RING - p < len ? UPD_RING - p : len;
  memcpy(updRing + p, f + 5, first);
  memcpy(updRing, f + 5 + first, len - first);
  __sync_synchronize();                                 // the other core must see the bytes before the count
  updIn = at + len;
}
void updStop(uint8_t why) {
  updOpen = false;
  esp_ota_abort(updHandle);
  // Part of a version must not look like one to go back to.
  esp_partition_erase_range(updPart, 0, 4096);
  updHavePrevious = false;
  updSet(US_IDLE, why);
}
void updBegin(const uint8_t* f, uint16_t n, unsigned long now) {
  const uint8_t* d = f + 2;
  // Cheap questions first: checking a signature takes a while, and not during somebody's run.
  if (updState == US_TRIAL || updState == US_RESTARTING) { updWhy = UW_ON_TRIAL; updSay(true); return; }
  if (updState == US_RECEIVING && n == sizeof(updCtl) && memcmp(d, updDesc, UPD_DESC) == 0) {
    updHeardMs = now; updWhy = UW_OK; updSay(true);     // the same file after a lost link: carry on
    return;
  }
  uint8_t no = updHostRefuses(f[1] & 1);
  updPart = esp_ota_get_next_update_partition(nullptr);
  uint32_t size = n == sizeof(updCtl) ? rd32(&d[8]) : 0;
  if (!no && (n != sizeof(updCtl) || memcmp(d, "EQU1", 4) != 0 || size < 1024)) no = UW_BAD_REQUEST;
  if (!no && d[4] != UPD_BOARD) no = UW_OTHER_BOARD;
  if (!no && (!updPart || size > updPart->size)) no = UW_TOO_BIG;
  if (!no && !updSigned(d, d + UPD_DESC)) no = UW_SIGNATURE;
  if (!no && !updRing && !(updRing = (uint8_t*)malloc(UPD_RING))) no = UW_FLASH;
  if (no) { updWhy = no; updSay(true); return; }        // an update under way goes on
  if (updState == US_RECEIVING) { updOpen = false; esp_ota_abort(updHandle); }
  updHostKeep(updBefore);                               // before the writing starts to slow loop() down
  if (esp_ota_begin(updPart, OTA_WITH_SEQUENTIAL_WRITES, &updHandle) != ESP_OK) { updSet(US_IDLE, UW_FLASH); return; }
  memcpy(updDesc, d, UPD_DESC);
  updSize = size; updIn = updOut = updAcked = 0; updGap = false; updHeardMs = now; updHavePrevious = false;
  __sync_synchronize();
  updOpen = true;
  Serial.printf("[update] receiving %s, %lu bytes\n", (const char*)&updDesc[44], (unsigned long)size);
  updSet(US_RECEIVING, UW_OK);
}
// What is in flash now, not what came over the air.
bool updMatches() {
  uint8_t h[32], *b = updRing;                          // nothing left in it by now
  mbedtls_sha256_context c; mbedtls_sha256_init(&c);
  bool ok = mbedtls_sha256_starts(&c, 0) == 0;
  for (uint32_t at = 0; ok && at < updSize; at += UPD_CHUNK) {
    uint32_t n = updSize - at < UPD_CHUNK ? updSize - at : UPD_CHUNK;
    ok = esp_partition_read(updPart, at, b, n) == ESP_OK && mbedtls_sha256_update(&c, b, n) == 0;
  }
  ok = ok && mbedtls_sha256_finish(&c, h) == 0 && memcmp(h, &updDesc[12], 32) == 0;
  mbedtls_sha256_free(&c);
  return ok;
}
// The record goes first: a version that starts without it could not check its settings.
bool updSwitch(bool byHand) {
  UpdRecord r; memset(&r, 0, sizeof(r));
  r.state = 1; r.byHand = byHand; r.target = updPart->address; r.keep = updBefore;
  UpdRecord old; updLoad(old);
  if (!updSave(r)) return false;
  if (esp_ota_set_boot_partition(updPart) == ESP_OK) return true;    // checks the whole image again
  updSave(old);
  return false;
}
void updFinish() {
  if (updState != US_RECEIVING) { updSay(true); return; }
  if (updOut != updSize) { updWhy = UW_INCOMPLETE; updSay(false); return; }
  updOpen = false;
  if (!updMatches()) { updStop(UW_DAMAGED); return; }
  if (esp_ota_end(updHandle) != ESP_OK) { updStop(UW_DAMAGED); return; }
  if (!updSwitch(false)) { updStop(UW_FLASH); return; }
  updRestartMs = millis();
  updSet(US_RESTARTING, UW_OK);
}
// For a version that starts but misbehaves. From the phone, or both buttons held at power-up.
uint8_t updGoBack() {
  if (updState == US_RECEIVING || updState == US_RESTARTING) return UW_TIMING;
  if (updState != US_TRIAL) {                           // on trial, a restart alone does it
    updPart = esp_ota_get_next_update_partition(nullptr);
    updHostKeep(updBefore);
    if (!updPart || !updSwitch(true)) return UW_NO_PREVIOUS;
  }
  updRestartMs = millis();
  updSet(US_RESTARTING, UW_OK);
  return UW_OK;
}

// ---------------------------------------------------------------- the trial
bool updOnTrial() {
  esp_ota_img_states_t st;
  return esp_ota_get_state_partition(esp_ota_get_running_partition(), &st) == ESP_OK && st == ESP_OTA_IMG_PENDING_VERIFY;
}
void updHung(void*) { esp_restart(); }                  // unaccepted, so the old version starts
// Before setup(), so a version that hangs there is caught too. Plain C, or the core's own version
// of it is used instead, and that one ACCEPTS THE NEW VERSION AT ONCE, without a word.
bool updHook() {
  if (updOnTrial()) {
    esp_timer_create_args_t a = {};
    a.callback = updHung; a.name = "upd";
    if (esp_timer_create(&a, &updHungTimer) == ESP_OK) esp_timer_start_once(updHungTimer, UPD_TRIAL_HUNG_MS * 1000ULL);
  }
  return true;
}
#ifndef EQ_SIM
extern "C" bool verifyRollbackLater() { return updHook(); }
#endif
// In setup(), once the settings are loaded and before anything can change them.
bool updSettingsOk = true, updSensorBefore = false;
void updBoot() {
  const esp_partition_t* run = esp_ota_get_running_partition();
  const esp_partition_t* other = esp_ota_get_next_update_partition(nullptr);
  esp_app_desc_t about;
  updHavePrevious = other && esp_ota_get_partition_description(other, &about) == ESP_OK;
  UpdRecord r; bool have = updLoad(r);
  if (updOnTrial()) {
    updState = US_TRIAL; updTrialMs = millis();
    if (have && r.state == 1) {
      UpdKeep now; updHostKeep(now);
      updSettingsOk = now.hwRev == r.keep.hwRev && now.setNumber == r.keep.setNumber && now.thresholdCm == r.keep.thresholdCm;
      updSensorBefore = r.keep.sensorOk;
    }
    Serial.printf("[update] %s on trial\n", FW_BUILD);
    return;
  }
  if (have && r.state == 1) {                           // a switch was under way, and it is over
    bool there = r.target == run->address;
    r.state = (there ? (r.byHand ? UR_BY_HAND : UR_KEPT) : UR_WENT_BACK) + 1;
    if (!there && !r.why) r.why = UH_RESTARTED;
    updSave(r);
    if (!there) Serial.printf("[update] the new version did not pass (0x%02X): this is the old one\n", (unsigned)r.why);
  }
  if (have && r.state > 1) { updResult = r.state - 1; updWentWhy = updResult == UR_WENT_BACK ? r.why : 0; }
}
void updTrialService(unsigned long now) {
  unsigned long up = now - updTrialMs;
  if (up < UPD_TRIAL_MS) return;
  uint8_t bad = updHostHealth() | (updSettingsOk ? 0 : UH_SETTINGS);
  if (!updSensorBefore) bad &= ~UH_SENSOR;              // it was not working before the update either
  if (bad && up < UPD_TRIAL_MAX_MS) return;
  UpdRecord r; updLoad(r);
  if (bad) {
    Serial.printf("[update] not healthy (0x%02X): going back\n", (unsigned)bad);
    r.why = bad; updSave(r);
    esp_ota_mark_app_invalid_rollback_and_reboot();
    // Still here: there is nothing to go back to. A gate that half works beats one that does not start.
  }
  esp_ota_mark_app_valid_cancel_rollback();
  if (updHungTimer) { esp_timer_stop(updHungTimer); esp_timer_delete(updHungTimer); updHungTimer = nullptr; }
  updResult = r.byHand ? UR_BY_HAND : UR_KEPT;
  r.state = updResult + 1; updSave(r);
  Serial.printf("[update] %s accepted\n", FW_BUILD);
  updSet(US_IDLE, UW_OK);
}

// ---------------------------------------------------------------- once per loop()
void updService(unsigned long now) {
  if (updState == US_TRIAL) updTrialService(now);
  if (updState == US_RESTARTING) { if (now - updRestartMs >= 800 && now >= updRestartMs) esp_restart(); return; }
  if (updState == US_RECEIVING) {
    uint32_t have = updIn - updOut;
    if (have) {
      uint32_t p = updOut % UPD_RING, n = have < UPD_CHUNK ? have : UPD_CHUNK;
      if (n > UPD_RING - p) n = UPD_RING - p;
      __sync_synchronize();
      if (esp_ota_write(updHandle, updRing + p, n) != ESP_OK) { updStop(UW_FLASH); return; }
      updOut = updOut + n;
      updHeardMs = now; updWhy = UW_OK;
      if (updOut - updAcked >= UPD_ACK_EVERY || updOut == updSize) { updAcked = updOut; updSay(false); }
    } else if (updGap && now - updGapMs >= 200) {       // something was lost: start again from here
      updGap = false; updGapMs = now; updWhy = UW_GAP; updAcked = updOut; updSay(false);
    } else if (now > updHeardMs && now - updHeardMs >= UPD_QUIET_MS) { updStop(UW_TIMED_OUT); return; }
  }
  if (!updCtlLen || (updState == US_RECEIVING && updIn != updOut)) return;   // what came before it is written first
  uint8_t f[sizeof(updCtl)] = {0}; uint16_t n = updCtlLen;
  __sync_synchronize();
  memcpy(f, updCtl, n);
  updCtlLen = 0;
  switch (f[0]) {
    case UPD_BEGIN: updBegin(f, n, now); break;
    case UPD_FINISH: updFinish(); break;
    case UPD_CANCEL: if (updState == US_RECEIVING) updStop(UW_STOPPED); else updSay(true); break;
    case UPD_GO_BACK: {
      uint8_t no = updState == US_TRIAL ? (uint8_t)UW_OK : updHostRefuses(true);
      if (no == UW_BATT_LOW) no = UW_OK;                // no flash to write but a few bytes
      if (!no) no = updGoBack();
      if (no) { updWhy = no; updSay(true); }
      break;
    }
    case UPD_ASK: updHeardMs = now; updSay(true); break;
    default: break;                                     // from a newer app: no answer means "cannot"
  }
}
