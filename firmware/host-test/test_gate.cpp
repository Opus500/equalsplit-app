// Runs the REAL gate-g1.ino or gate-g2.ino on a PC against fake hardware (stubs/sim.h).
//   test_gate <scenario>     one scenario per process: the sketch is all globals.
// Built and run by scripts/verify-firmware.mjs. INO is the sketch under test.
#include "stubs/Arduino.h"
#include "stubs/Wire.h"
#include "stubs/U8g2lib.h"
#include "stubs/WiFi.h"
#include "stubs/esp_now.h"
#include "stubs/esp_mac.h"
#include "stubs/esp_wifi.h"
#include "stubs/Preferences.h"
#include "stubs/NimBLEDevice.h"
#include "stubs/esp_sleep.h"
#include "stubs/esp_ota_ops.h"
#include "stubs/esp_timer.h"
#include "stubs/mbedtls/ecdsa.h"
GateSim* cur = nullptr; std::vector<GateSim*> gates; uint32_t rngState = 2463534242u;
SerialT Serial; LunaUart Serial2; EspT ESP; WireT Wire; WiFiT WiFi;
#define ARDUINO_PARTITION_min_spiffs
#define long int          // unsigned long is 32-bit on the ESP32; make it so here too
namespace A {
#include INO
#ifdef G1
#include "g1_shim.h"
#endif
}
#ifdef INO_B
#define OTHER_B
#endif
#ifndef INO_B             // gate B can run another build, for mixed pairs
#define INO_B INO
#ifdef G1
#define G1_B
#endif
#endif
namespace B {
#include INO_B
#ifdef G1_B
#include "g1_shim.h"
#endif
}
namespace C {             // "B after a power cycle": same MAC, fresh globals
#include INO
#ifdef G1
#include "g1_shim.h"
#endif
}
#undef long

struct Api { void (*setup)(); void (*loop)(); };
struct Unit { GateSim g; Api api; bool dead = false; const char* halt = nullptr; double haltT = 0; };
static Unit UA, UB, UC;
static const double S = 1e6;
static int fails = 0;
static void check(const char* what, bool ok) { printf("  %s  %s\n", ok ? "ok  " : "FAIL", what); if (!ok) fails++; }

static void boot(Unit& u, Api api, const char* name, uint8_t lastMac, double at, double ppm, int rev = 2) {
  u.api = api; u.g.name = name; u.g.mac[0] = 0x24; u.g.mac[5] = lastMac; u.g.t = u.g.bootT = at; u.g.ppm = ppm; u.g.lunaNext = at;
  if (rev == 3) u.g.nvs["hw/rev"] = {3};
  gates.push_back(&u.g); cur = &u.g; u.api.setup();
}
static void step(Unit& u) {
  cur = &u.g; u.g.t += u.g.loopCostUs * (0.7 + 0.6 * rnd01());
  while (!u.g.air.empty() && u.g.air.front().t <= u.g.t) {
    Radio r = u.g.air.front(); u.g.air.pop_front(); esp_now_recv_info_t i{r.src}; u.g.recv(&i, r.d.data(), (int)r.d.size());
  }
  try { if (u.g.hungAt && u.g.t >= u.g.hungAt) u.g.hungFn(nullptr); u.api.loop(); } catch (Halt& h) { u.dead = true; u.halt = h.why; u.haltT = u.g.t; }
}
static void runTo(double t, std::function<void()> each = nullptr) {
  std::vector<Unit*> us; for (Unit* u : {&UA, &UB, &UC}) if (u->api.loop) us.push_back(u);
  for (;;) {
    Unit* n = nullptr; for (Unit* u : us) if (!u->dead && (!n || u->g.t < n->g.t)) n = u;
    if (!n || n->g.t >= t) return;
    step(*n); if (each) each();
  }
}
static void power(Unit& u) { u.dead = true; gates.erase(std::remove(gates.begin(), gates.end(), &u.g), gates.end()); }
static NimBLEConnInfo ci;
static void connect(Unit& u) { cur = &u.g; u.g.scb->onConnect(nullptr, ci); }
static void disconnect(Unit& u) { cur = &u.g; u.g.scb->onDisconnect(nullptr, ci, 0); }
static void write(Unit& u, std::vector<uint8_t> f) { cur = &u.g; u.g.cmdValue.assign((char*)f.data(), f.size()); u.g.ccb->onWrite(nullptr, ci); }
static int count(const Unit& u, uint8_t type, std::function<bool(const std::vector<uint8_t>&)> f = nullptr) {
  int n = 0; for (auto& x : u.g.notes) if (x.d[0] == type && (!f || f(x.d))) n++; return n; }
static void tapB1(Unit& u, double holdS = 0.1) { u.g.pin[32] = 0; runTo(std::max(UA.g.t, UB.g.t) + holdS * S); u.g.pin[32] = 1; }
// broken (80 cm) during [t0, t0+w), clear (nothing in range) otherwise
static std::function<int(double)> breaks(std::vector<double> at, double w) {
  return [=](double t) { for (double a : at) if (t >= a && t < a + w) return 80; return 0; }; }
// one serial line in, everything printed in the next `wait` seconds out
static std::string say(Unit& u, const char* line, double wait = 0.05) {
  u.g.serialOut.clear(); u.g.serialIn += line; u.g.serialIn += "\n"; runTo(u.g.t + wait * S); return u.g.serialOut; }
static bool has(const std::string& s, const char* w) { return s.find(w) != std::string::npos; }
static void expect(const char* what, const std::string& out, const char* want) {
  check(what, has(out, want)); if (!has(out, want)) printf("    wanted \"%s\", got: %s\n", want, out.c_str()); }
static bool shows(const Unit& u, const char* w) { for (auto& t : u.g.text) if (t == w) return true; return false; }
static int bright(const Unit& u) { return !u.g.oledOn ? 0 : u.g.oledContrast; }   // 255 full, 8 dim, 0 off
// every sound since `from`: when it started (ms after `from`), how long, how loud (duty)
struct Snd { double at; int ms; int duty; int hz; };
static std::vector<Snd> sounds(const Unit& u, double from) {
  std::vector<Snd> o; for (size_t i = 0; i < u.g.tones.size(); i++) if (u.g.tones[i].first >= from && u.g.duties[i]) {
    double end = i + 1 < u.g.tones.size() ? u.g.tones[i + 1].first : u.g.t;
    o.push_back({(u.g.tones[i].first - from) / 1000, (int)((end - u.g.tones[i].first) / 1000 + 0.5), u.g.duties[i], u.g.tones[i].second}); }
  return o; }
static void hear(const char* what, const std::vector<Snd>& v) {
  printf("  %-24s", what); if (v.empty()) printf(" silent"); for (auto& x : v) printf(" [+%.0f ms: %d ms, duty %d, %d Hz]", x.at, x.ms, x.duty, x.hz); printf("\n"); }
static bool near_(double x, double want, double tol) { return std::fabs(x - want) <= tol; }
static bool one(const std::vector<Snd>& v, int ms, int duty) { return v.size() == 1 && near_(v[0].ms, ms, 3) && v[0].duty == duty; }
static bool finishTwo(const std::vector<Snd>& v, double at, double tol = 25) {
  return v.size() == 2 && near_(v[0].at, at, tol) && near_(v[1].at - v[0].at, 180, 5) && near_(v[0].ms, 120, 3) && near_(v[1].ms, 120, 3) && v[0].duty == 102 && v[1].duty == 102; }
// SET_PARAM 0x0010 + event for one gate; ms and count packed as the app does
static std::vector<uint8_t> setSnd(uint8_t gate, uint8_t ev, uint32_t hz, uint32_t ms, uint32_t n) { uint32_t v = hz | (ms << 12) | (n << 22);
  return {0x36, gate, 1, (uint8_t)(0x10 + ev), 0, (uint8_t)v, (uint8_t)(v >> 8), (uint8_t)(v >> 16), (uint8_t)(v >> 24)}; }
static std::vector<uint8_t> finAt(uint8_t gate, uint32_t us) { return {0x39, gate, 5, (uint8_t)us, (uint8_t)(us >> 8), (uint8_t)(us >> 16), (uint8_t)(us >> 24)}; }
static uint32_t lastBreak(const Unit& u, uint8_t gate) { for (size_t i = u.g.notes.size(); i--; ) { auto& d = u.g.notes[i].d; if (d[0] == 1 && d[1] == gate) return d[2] | d[3] << 8 | d[4] << 16 | (uint32_t)d[5] << 24; } return 0; }
static Api a{A::setup, A::loop}, b{B::setup, B::loop}, c{C::setup, C::loop};
static void pair(int rev = 2, double ppmA = 12, double ppmB = -9, double atB = 0.35 * S) { boot(UA, a, "A", 1, 0, ppmA, rev); boot(UB, b, "B", 2, atB, ppmB, rev); }
// error of the two shared clocks against each other at one absolute instant, ms
#define SHARED(NS, U) (uint32_t)(localUs((U).g, now) + (uint32_t)NS::clkOffset)
static double clockErrMs(double now) { return (int32_t)(SHARED(B, UB) - SHARED(A, UA)) / 1000.0; }

#ifndef G1
#ifdef OTHER_B            // scenarios where B is the same gate started again need the same build
static bool bHook() { printf("  FAIL  this scenario needs one build on both gates\n"); exit(1); }
#define B_IDLE false
#else
#define bHook B::updHook
#define B_IDLE (B::updState == B::US_IDLE)
#endif
#ifdef G1_B
#define B_WAITS "the other gate, a g1, arms: it cannot know (documented)"
#define B_STARTING (B::saState == B::SA_ARMED)   // g1 has no STARTING: it arms, and no time can come of it
#else
#define B_WAITS "the other gate does not get past STARTING"
#define B_STARTING (B::saState == B::SA_STARTING && shows(UB, "Other sensor is slow"))
#endif
// ---- updates from the phone. A pretend phone that follows docs/BLE-CONTRACT.md section 20.
typedef std::vector<uint8_t> Bytes;
static Bytes image(size_t n, uint8_t seed) { Bytes d(n); d[0] = 0xE9; for (size_t i = 1; i < n; i++) d[i] = (uint8_t)(i * 7 + seed + (i >> 8)); uint32_t s = simSum(d.data(), n - 4); memcpy(&d[n - 4], &s, 4); return d; }
static Bytes beginFor(const Bytes& img, bool confirm = false) {
  Bytes f(142, 0); f[0] = 1; f[1] = confirm; uint8_t* d = &f[2]; memcpy(d, "EQU1", 4); d[4] = 2; d[5] = 9; uint32_t n = (uint32_t)img.size(); memcpy(d + 8, &n, 4);
  mbedtls_sha256(img.data(), n, d + 12, 0); strcpy((char*)d + 44, "gate-g2-b99-test"); return f; }
static Bytes sign(Bytes f) { uint8_t h[32]; mbedtls_sha256(&f[2], 76, h, 0); simSign(UPD_KEYS[0], h, &f[78]); return f; }
static void upd(Unit& u, const Bytes& f) { cur = &u.g; u.g.cmdValue.assign((const char*)f.data(), f.size()); u.g.ucb->onWrite(nullptr, ci); }
static double tt() { double t = 0; for (Unit* u : {&UA, &UB, &UC}) if (u->api.loop && !u->dead && u->g.t > t) t = u->g.t; return t; }
static void wait(double s) { runTo(tt() + s * S); }
struct St { int state = -1, why = -1, result = -1, went = -1, flags = -1; uint32_t at = 0, size = 0; std::string name; };
static St told(const Unit& u) { St r; for (size_t i = u.g.updNotes.size(); i--; ) { auto& d = u.g.updNotes[i].d; if (r.state < 0) { r.state = d[1]; r.why = d[2]; memcpy(&r.at, &d[3], 4); memcpy(&r.size, &d[7], 4); } if (d.size() == 47) { r.result = d[11]; r.went = d[12]; r.flags = d[13]; r.name = (const char*)&d[15]; break; } } return r; }
static St ask(Unit& u, const Bytes& f, double s = 0.6) { u.g.updNotes.clear(); upd(u, f); wait(s); return told(u); }
// sends img from where the gate says it is; drop: share of blocks lost; stop: give up at this byte
static bool sendImage(Unit& u, const Bytes& img, double drop = 0, uint32_t stop = 0xFFFFFFFF, size_t block = 177) {
  uint32_t at = told(u).at; int idle = 0;
  while (told(u).at < img.size() && idle < 400 && !u.dead) {
    uint32_t got = told(u).at; size_t seen = u.g.updNotes.size();
    while (at < img.size() && at - got < 6000 && at < stop) { size_t n = std::min(block, img.size() - at); Bytes f = {2, (uint8_t)at, (uint8_t)(at >> 8), (uint8_t)(at >> 16), (uint8_t)(at >> 24)}; f.insert(f.end(), img.begin() + at, img.begin() + at + n); if (rnd01() >= drop) upd(u, f); at += n; }
    if (got >= stop - 6000 && at >= stop) { wait(0.5); return false; }
    wait(0.03);
    if (u.g.updNotes.size() == seen) { if (++idle % 40 == 0) { ask(u, {6}, 0.2); at = told(u).at; } } else { idle = 0; if (told(u).why == 10) at = told(u).at; }
  }
  return told(u).at == img.size();
}
static const Bytes OLD = image(30000, 1), NEW = image(40000, 2);
static void oneGate(Unit& u, Api x, const char* name, int rev = 3) { u.g.flash.half[0] = OLD; u.g.nvs["hw/rev"] = {(uint8_t)rev}; boot(u, x, name, 1, 0, 5, rev); }
// the same gate, started again: its flash and settings, fresh globals. hook runs before setup(), as on the chip
static bool again(Unit& from, Unit& to, Api x, bool (*hook)(), const char* name) {
  to.g.flash = from.g.flash; to.g.nvs = from.g.nvs; to.g.ops = from.g.ops; to.g.cutAt = from.g.cutAt; to.g.battPinMv = from.g.battPinMv; if (!from.dead) power(from);
  to.g.flash.start(); to.api = x; to.g.name = name; to.g.mac[0] = 0x24; to.g.mac[5] = 1; to.g.t = to.g.bootT = to.g.lunaNext = from.g.t + 0.3 * S; gates.push_back(&to.g); cur = &to.g;
  try { hook(); to.api.setup(); return true; } catch (Halt& h) { to.dead = true; to.halt = h.why; to.haltT = to.g.t; return false; } }
static void install(Unit& u) { connect(u); wait(5); ask(u, sign(beginFor(NEW))); sendImage(u, NEW); upd(u, {3}); wait(3); }
#endif

int main(int argc, char** argv) {
  std::string s = argc > 1 ? argv[1] : "";
#ifdef G1
  if (s == "list") { puts("standalone armed-busy clock-1 clock-2 clock-3 clock-4 clock-loss-5 clock-6 clock-7 clock-late-8 master-reboot-1 master-reboot-2 master-reboot-3 master-reboot-4 third-gate-1 third-gate-2 third-gate-3 third-gate-4 cmd-burst luna-reset frames gate-times settings wire sets"); return 0; }
#else
  if (s == "list") { puts("stamps arm autooff b1-start b1-slow b1-partner-slow b1-race b1-sensor-dies ready-flags oled-timers oled-settings standalone armed-busy clock-1 clock-2 clock-3 clock-4 clock-loss-5 clock-6 clock-7 clock-late-8 master-reboot-1 master-reboot-2 master-reboot-3 master-reboot-4 third-gate-1 third-gate-2 third-gate-3 third-gate-4 wake-button cmd-burst ps-echo-lost ps-off-echo-lost ps-off-missed luna-reset frames gate-times wake settings test-pass test-battery battery-curve battery-low battery-run beeps-b2-after-app off-mid-run-1 off-mid-run-2 off-mid-run-3 off-mid-run-4 test-luna test-parts tones beeps-b1 beeps-b2 beeps-cancel beeps-app beeps-off beeps-rev2 beeps-set beeps-signal mode2-start mode2-cancel mode2-leave mode2-random mode2-sounds mode2-beeps mode2-bad mode2-long gate-run sets upd-good upd-refuse upd-link upd-damaged upd-health-1 upd-health-2 upd-health-3 upd-health-4 upd-health-5 upd-health-6 upd-health-7 upd-partner upd-back upd-buttons upd-nothing-back upd-power-1 upd-power-2 upd-power-3 upd-power-4 upd-power-5 upd-power-6 upd-power-7 upd-power-8 upd-power-9 upd-power-10 upd-power-11 upd-power-12 upd-power-13 upd-power-14 upd-power-15 upd-power-16 upd-power-17 upd-power-18 upd-power-19 upd-power-20 upd-power-21 upd-power-22 upd-power-23 upd-power-24 upd-power-25 upd-power-26 upd-power-27 upd-power-28 upd-power-29 upd-power-30"); return 0; }
#endif
  printf("[%s]\n", s.c_str());
  // long scenarios step more coarsely: a 120 us pass instead of 40 us
  if (s == "autooff" || s == "standalone" || s.rfind("clock", 0) == 0) UA.g.loopCostUs = UB.g.loopCostUs = 150;

  if (s == "stamps") {            // a stamp taken later in the same loop pass than `now`
    pair(); connect(UA);
    std::vector<double> at; for (int i = 0; i < 150; i++) at.push_back((20 + i * 0.4) * S + rnd01() * 1000);
    UA.g.dist = breaks(at, 0.06 * S);
    runTo(82 * S);
    int beams = count(UA, 0x01), flash = count(UA, 0x22, [](auto& f) { return f.size() >= 11 && (f[10] & 1); });
    printf("  %d breaks of 60 ms, blocked reported %d times, OLED switched off %d times\n", beams, flash, UA.g.oledOffCount);
    check("all 150 breaks reported", beams == 150);
    check("a 60 ms break is never reported as BLOCKED (needs 3 s)", flash == 0);
    check("the display is never switched off by activity", UA.g.oledOffCount == 0);
  } else if (s == "arm") {        // ARM must hold until it is refreshed or cleared
    pair(); connect(UA); runTo(8 * S);
    int lost = 0; const int N = 1500;
    for (int i = 0; i < N; i++) {
      write(UA, {0x38, 1}); double t = UA.g.t; runTo(t + 0.008 * S + rnd01() * 1000);
      if (!A::appArmed) lost++;
      write(UA, {0x38, 0}); runTo(UA.g.t + 0.008 * S + rnd01() * 1000);
    }
    printf("  ARM forgotten at once %d of %d times\n", lost, N);
    check("an ARM is never forgotten straight after it arrives", lost == 0);
  } else if (s == "autooff") {    // auto-off set, then ordinary activity: must not sleep early
    UA.g.nvs["eqx/auto"] = {1, 0}; UB.g.nvs["eqx/auto"] = {1, 0}; UB.g.hasOled = false;
    pair();
    std::vector<double> at; for (int i = 0; i < 260; i++) at.push_back((20 + i * 0.5) * S + rnd01() * 200e3);   // not in step with a 10 Hz sensor
    UA.g.dist = UB.g.dist = breaks(at, 0.06 * S);
    runTo(148 * S);
    printf("  A %s at %.1f s\n", UA.halt ? UA.halt : "awake", UA.haltT / S);
    check("1 min auto-off does not fire while the beam is being used", !UA.halt && !UB.halt);
    // a gate with no display, whose partner is timing for longer than the auto-off time
    connect(UA); runTo(UA.g.t + 1 * S);
    double end = UA.g.t + 90 * S;
    while (UA.g.t < end && !UB.dead) { write(UA, {0x38, 1}); runTo(std::min(end, UA.g.t + 30 * S)); }
    write(UA, {0x38, 0}); runTo(UA.g.t + 5 * S);
    printf("  B (no display) %s at %.1f s\n", UB.halt ? UB.halt : "awake", UB.haltT / S);
    check("a gate without a display does not sleep during, or right after, a partner's session", !UB.halt);
    disconnect(UA); runTo(UA.g.t + 140 * S);   // the second gate counts its partner going silent as activity
    check("left alone, both do switch off", UA.halt && UB.halt);
  } else if (s == "standalone") { // B1 arms; nobody runs; it must stay armed
    pair(); runTo(12 * S);
    int dropped = 0; const int N = 4;
    for (int i = 0; i < N; i++) {
      A::saState = A::SA_READY; runTo(UA.g.t + 1 * S); tapB1(UA); runTo(UA.g.t + 0.4 * S);   // the sensors may be asleep: STARTING first
      double t0 = UA.g.t; bool was = A::saState == A::SA_ARMED; if (!was) { printf("  (did not arm: %d)\n", A::saState); }
      runTo(t0 + 25 * S, [&] { if (A::saState != A::SA_ARMED && !UA.dead && was) { was = false; dropped++; printf("  arm %d dropped by itself after %.1f s\n", i, (UA.g.t - t0) / S); } });
      A::saState = A::SA_READY; runTo(UA.g.t + 1 * S);
    }
    check("an armed gate stays armed (4 tries of 25 s)", dropped == 0);
  } else if (s == "armed-busy") {      // armed, while the partner's frames arrive at every point of the loop
    pair(); runTo(8 * S); A::saState = A::SA_READY; tapB1(UA); int drops = 0; double t0 = UA.g.t;
    while (UA.g.t < t0 + 120 * S) {
      UB.g.pin[4] = 0; runTo(UA.g.t + 0.03 * S); UB.g.pin[4] = 1;      // B2 on the partner: a frame that starts nothing
      runTo(UA.g.t + 0.18 * S, [&] { if (A::saState != A::SA_ARMED) { drops++; A::saState = A::SA_ARMED; } });
    }
    printf("  armed for 2 min with a busy partner: dropped by itself %d times\n", drops);
    check("an armed gate stays armed", drops == 0);
  } else if (s.rfind("clock", 0) == 0) {   // both displays drawing a running clock
    pair(2, 12, -9, 0.35 * S + (s.back() - '0') * 13e3); if (s == "clock-loss-5") { UA.g.loss = UB.g.loss = 0.2; }
    if (s == "clock-late-8") { UA.g.radioLateP = UB.g.radioLateP = 0.2; UA.g.radioLateUs = UB.g.radioLateUs = 20000; }   // one frame in five held up to 20 ms
    runTo(25 * S);
    double worst = 0, over1 = 0, n = 0, lastT = 0;
    runTo(85 * S, [&] {
      if (A::saState != A::SA_RUNNING) { GateSim* k = cur; cur = &UA.g; A::saState = A::SA_RUNNING; A::saMirror = true; A::saStartUs = A::sharedMicros(); cur = k; }
      if (B::saState != B::SA_RUNNING) { GateSim* k = cur; cur = &UB.g; B::saState = B::SA_RUNNING; B::saMirror = true; B::saStartUs = B::sharedMicros(); cur = k; }
      A::saTimeoutAtMs = B::saTimeoutAtMs = 0x7fffffff;
      double now = std::min(UA.g.t, UB.g.t); if (now - lastT < 5000) return; lastT = now;
      double e = std::fabs(clockErrMs(now)); n++; if (e > worst) worst = e; if (e > 1) over1++;
    });
    printf("  %d and %d redraws\n", UA.g.renders, UB.g.renders);
    printf("  gate-to-gate clock error over 1 min: worst %.2f ms, above 1 ms %.1f%% of the time\n", worst, 100 * over1 / n);
    check("the shared clocks never differ by more than 2 ms while in use", worst <= 2.0);
  } else if (s.rfind("master-reboot", 0) == 0) {   // the time master is power-cycled (battery swap), at three phases
    double at = 20 * S + (s.back() - '0') * 2.1 * S;   // of the follower's 10 s filter window
    boot(UA, a, "A", 1, 0, 12); boot(UC, c, "C", 2, 0.3 * S, -9); runTo(at); power(UA);
    boot(UB, b, "A'", 1, at + 2 * S, 12);              // the same gate back, its clock restarted from 0
    double ready = UB.g.t, bad = 0, last = 0;
    runTo(ready + 15 * S, [&] { double now = std::min(UB.g.t, UC.g.t); if (now - last < 5000 || now < ready) return; last = now;
      double e = std::fabs((int32_t)(SHARED(C, UC) - SHARED(B, UB)) / 1000.0); if (e > 5 && C::timeSynced) bad += 0.005; });
    printf("  the partner ran on the OLD clock, calling itself synced, for %.1f s after the master was back\n", bad);
    check("a rebooted time master leaves its partner on the old clock for no more than 2 s", bad <= 2.0);
  } else if (s == "wake-button") {     // auto-off, then B1 (held as people hold buttons) wakes it
    pair(); runTo(6 * S); cur = &UA.g; A::params.thresholdCm = 250; A::params.setNumber = 1; A::paramsSave();
    UC.g.nvs = UA.g.nvs; UC.g.wakeCause = ESP_SLEEP_WAKEUP_EXT0; UC.g.pin[32] = 0;
    boot(UC, c, "A woken", 1, 10 * S, 12);
    printf("  detection distance after waking: %d cm (was 250)\n", C::params.thresholdCm);
    check("waking a gate with B1 keeps its saved settings", C::params.thresholdCm == 250);
    // and the real escape hatch still works on a power-up
    UB.g.nvs = UA.g.nvs; cur = &UB.g; UB.g.pin[32] = 0; UB.g.wakeCause = 0; B::setup();
    check("B1 held at a normal power-up still restores defaults", B::params.thresholdCm == 100);
  } else if (s == "cmd-burst") {       // two writes land while the loop is busy drawing
    pair(); connect(UA); runTo(8 * S);
    write(UA, {0x30, 1, 0x24,0,0,0,0,1, 7}); write(UA, {0x38, 1}); write(UA, {0x37, 0xFF, 0}); write(UA, {0x37, 0xFF, 1}); runTo(UA.g.t + 0.05 * S);
    check("the first of them too: the gate has its id", A::v2GateId == 7);
    printf("  armed=%d mirror=%d\n", A::appArmed, A::saMirror);
    #ifdef G1
    check("three commands written during one redraw are all carried out", A::saState == A::SA_ARMED && A::saMirror);
#else
    check("three commands written during one redraw are all carried out", A::appArmed && A::saState == A::SA_ARMED);
#endif
  } else if (s == "ps-echo-lost") {    // the sensor enters power saving but its reply is lost
    pair(); UA.g.lunaDropPsOnEcho = true; runTo(120 * S);
    connect(UA); runTo(UA.g.t + 1 * S); write(UA, {0x38, 1}); double t0 = UA.g.t; runTo(t0 + 3 * S);
    printf("  sensor at %s, 3 s into an armed rep\n", UA.g.lunaLow ? "10 Hz" : "250 Hz");
    check("an armed gate's sensor is never left at 10 Hz", !UA.g.lunaLow);
  } else if (s == "luna-reset") {      // a sensor brown-out drops it to its 100 Hz default
    pair(); connect(UA); runTo(8 * S); write(UA, {0x38, 1}); runTo(UA.g.t + 2 * S); UA.g.lunaResetTo100 = true; runTo(UA.g.t + 4 * S);
    check("a sensor that falls back to 100 Hz is put back to 250 Hz", !UA.g.lunaResetTo100);
  } else if (s == "frames") {          // the detection rule and the event stamp, gate alone
    boot(UA, a, "A", 1, 0, 0); UA.g.hasOled = false; connect(UA); A::has_display = false;
    std::vector<double> at; for (int i = 0; i < 100; i++) at.push_back((5 + i * 0.5) * S + rnd01() * 4000);
    UA.g.dist = breaks(at, 0.05 * S); runTo(56 * S);
    double worst = 0, sum = 0; int k = 0;
    for (auto& f : UA.g.notes) if (f.d[0] == 1) { uint32_t us = f.d[2] | f.d[3] << 8 | f.d[4] << 16 | (uint32_t)f.d[5] << 24; double e = (us - at[k]) / 1000.0; sum += e; worst = std::max(worst, e); k++; }
    printf("  no display: %d breaks, stamp is %.2f ms after the break on average, %.2f ms worst\n", k, sum / k, worst);
    check("100 of 100 breaks, each stamped within one sensor frame (4 ms) + 0.9 ms of UART + 1 loop", k == 100 && worst < 5.4);
  } else if (s == "gate-times") {      // the split between two gates against the truth, app-run with mirrors on
    pair(); connect(UA); runTo(15 * S); write(UA, {0x30, 2, 0x24,0,0,0,0,1, 1, 0x24,0,0,0,0,2, 2}); runTo(UA.g.t + S);
    std::vector<double> st, fi; double t = 20 * S; for (int i = 0; i < 40; i++) { st.push_back(t + rnd01() * 20000); fi.push_back(st.back() + 1.7 * S + rnd01() * 300000); t += 3.4 * S; }
    UA.g.dist = breaks(st, 0.05 * S); UB.g.dist = breaks(fi, 0.05 * S); UA.g.loopCostUs = UB.g.loopCostUs = 80;
    for (int i = 0; i < 40; i++) { runTo((19.3 + i * 3.4) * S); write(UA, {0x37, 0xFF, 0}); runTo(UA.g.t + 0.05 * S); write(UA, {0x37, 0xFF, 1}); }
    runTo(t);
    std::vector<uint32_t> g1, g2; for (auto& f : UA.g.notes) if (f.d[0] == 1) { uint32_t us = f.d[2] | f.d[3] << 8 | f.d[4] << 16 | (uint32_t)f.d[5] << 24; (f.d[1] == 1 ? g1 : g2).push_back(us); }
    double worst = 0, sum = 0, late = 0; size_t n = std::min(g1.size(), g2.size());
    for (size_t i = 0; i < n; i++) { double e = (int32_t)(g2[i] - g1[i]) / 1000.0 - (fi[i] - st[i]) / 1000.0; sum += e; worst = std::max(worst, std::fabs(e)); if (std::fabs(e) > 5) { late++; printf("    split %zu off by %+.1f ms\n", i, e); } }
    printf("  %zu/%zu splits: mean error %+.2f ms, worst %.2f ms, %g of %zu off by more than 5 ms\n", g1.size(), g2.size(), sum / n, worst, late, n);
    check("both gates reported all 40 crossings", g1.size() == 40 && g2.size() == 40);
    check("no split is off by more than 6.5 ms (one sensor frame 4.0 + one display piece 2.0 + clock 0.5)", worst <= 6.5);
#ifndef G1
  } else if (s == "b1-start") {        // both sensors asleep, B1: STARTING until both are fast, only then armed
    pair(3); runTo(40 * S); check("both sensors are asleep", UA.g.lunaLow && UB.g.lunaLow);
    double off = UA.g.t; UA.g.dist = breaks({off + 0.03 * S}, 0.04 * S);            // someone crosses before it is ready
    UA.g.tones.clear(); UA.g.pin[32] = 0; double tArm = 0, tStart = 0; bool early = false, shown = false, beepEarly = false;
    runTo(off + 2 * S, [&] {
      if (UA.g.t > off + 0.1 * S) UA.g.pin[32] = 1;
      if (A::saState == A::SA_STARTING) { if (!tStart) tStart = UA.g.t; for (auto& t : UA.g.tones) if (t.second) beepEarly = true; }
      if (A::saState == A::SA_STARTING && shows(UA, "STARTING")) shown = true;
      if (A::saState == A::SA_ARMED || A::saState == A::SA_RUNNING || shows(UA, "ACTIVATED")) {
        if (!tArm) tArm = UA.g.t;
        if (UA.g.lunaLow || UB.g.lunaLow || A::lunaWaking || B::lunaWaking || A::lunaLow || B::lunaLow) early = true; }
    });
    printf("  B1 to armed: %.0f ms\n", (tArm - off) / 1000);
    check("it goes through STARTING", tStart > 0); check("and says so on the display", shown);
    check("it is never armed, or shown as armed, with either sensor slow", tArm > 0 && !early);
    check("the armed beep waits too", !beepEarly);
    check("a crossing before it was armed starts nothing", A::saState == A::SA_ARMED);
    check("then the display says ACTIVATED", shows(UA, "ACTIVATED") && !shows(UA, "STARTING"));
    // sensors already at full speed: no wait worth noticing
    tapB1(UA); runTo(UA.g.t + 1 * S); check("B1 cancels", A::saState == A::SA_READY);
    double t0 = UA.g.t; double t1 = 0; UA.g.pin[32] = 0; runTo(t0 + 0.5 * S, [&] { if (!t1 && A::saState == A::SA_ARMED) t1 = UA.g.t; }); UA.g.pin[32] = 1;
    printf("  again, sensors awake: %.0f ms\n", (t1 - t0) / 1000); check("with both awake it arms within 100 ms", t1 && t1 - t0 < 100e3);
    double go = UA.g.t + 1 * S; UA.g.dist = breaks({go}, 0.05 * S); UB.g.dist = breaks({go + 2 * S}, 0.05 * S); runTo(go + 3 * S);
    printf("  the run after it: %u ms\n", (unsigned)A::saSplitMs);
    check("and the run is timed (2.000 s within 7 ms)", A::saState == A::SA_RESULT && abs((int)A::saSplitMs - 2000) <= 7);
  } else if (s == "b1-slow" || s == "b1-partner-slow") {   // one sensor never gets back to full speed
    bool mine = s == "b1-slow"; Unit& bad = mine ? UA : UB;
    pair(3); runTo(40 * S); bad.g.lunaDeaf = true; bool armed = false;
    auto watch = [&] { if (A::saState == A::SA_ARMED) armed = true; };
    UA.g.pin[32] = 0; runTo(UA.g.t + 0.1 * S, watch); UA.g.pin[32] = 1; runTo(UA.g.t + 30 * S, watch);
    check("30 s later it is still STARTING, and was never armed", !armed && A::saState == A::SA_STARTING);
    check("the display names the slow one", shows(UA, mine ? "This sensor is slow" : "Other sensor is slow"));
    UA.g.dist = breaks({UA.g.t + 0.5 * S}, 0.5 * S); UB.g.dist = breaks({UA.g.t + 2 * S}, 0.5 * S); runTo(UA.g.t + 4 * S, watch);
    check("running through it times nothing", !armed && A::recentCount == 0);
    bad.g.lunaDeaf = false; runTo(UA.g.t + 1 * S, watch); check("when the sensor recovers it arms by itself", A::saState == A::SA_ARMED);
    bad.g.lunaDeaf = true; tapB1(UA); runTo(UA.g.t + 1 * S); check("B1 still cancels", A::saState == A::SA_READY);
  } else if (s == "b1-race") {         // B1 at every half millisecond around the instant the partner's sensor goes to sleep
    pair(); runTo(20 * S); int early = 0, armed = 0; const int N = 80; double D = 0;
    auto idle = [&] { A::saState = A::SA_READY; runTo(UA.g.t + 0.6 * S); tapB1(UA, 0.05); runTo(UA.g.t + 0.7 * S); tapB1(UA, 0.05); return UA.g.t; };   // arm, cancel: the 10 s starts again
    double t0 = idle(); runTo(t0 + 11 * S, [&] { if (!D && UB.g.lunaLow) D = UB.g.t - t0; });
    for (int i = 0; i < N; i++) {
      t0 = idle(); runTo(t0 + D - 20e3 + i * 500);
      UA.g.pin[32] = 0; bool was = false, bad = false; double t1 = UA.g.t;
      runTo(t1 + 0.6 * S, [&] { if (UA.g.t > t1 + 0.05 * S) UA.g.pin[32] = 1; if (A::saState == A::SA_ARMED) { was = true; if (UA.g.lunaLow || UB.g.lunaLow) bad = true; } });
      armed += was; early += bad;
    }
    printf("  the partner sleeps %.0f ms after the last run; %d tries around that, armed in %d, armed with a sensor at 10 Hz in %d\n", D / 1000, N, armed, early);
    check("never armed while a sensor was going to sleep", D > 0 && early == 0); check("and always armed in the end", armed == N);
  } else if (s == "b1-sensor-dies") {  // armed, then the partner's sensor falls silent; and a dead one at power-up
    pair(); runTo(12 * S); tapB1(UA); runTo(UA.g.t + 1 * S); check("armed", A::saState == A::SA_ARMED);
    UB.g.lunaAlive = false; runTo(UA.g.t + 5 * S); check("a sensor that stops takes ACTIVATED away", A::saState == A::SA_STARTING);
    UB.g.lunaAlive = true; UB.g.lunaNext = UB.g.t; runTo(UA.g.t + 4 * S); check("and it comes back with the sensor", A::saState == A::SA_ARMED);
    UC.g.lunaAlive = false; boot(UC, c, "C", 3, UA.g.t, 0); runTo(UC.g.t + 3 * S);
    check("a gate whose sensor never answered reports it is not ready", (C::gateInfoFlags() & GI_LUNA_WAKING) != 0);
  } else if (s == "ready-flags") {     // what the app is told, which is what it waits for
    pair(); connect(UA); runTo(8 * S); write(UA, {0x30, 2, 0x24,0,0,0,0,1, 1, 0x24,0,0,0,0,2, 2}); write(UA, {0x38, 0}); runTo(40 * S);
    check("both asleep", UA.g.lunaLow && UB.g.lunaLow);
    int bad = 0, seen = 0; double tr[3] = {0, 0, 0}; UA.g.notes.clear(); write(UA, {0x38, 1}); double t0 = UA.g.t; size_t k = 0;
    runTo(t0 + 2 * S, [&] { for (; k < UA.g.notes.size(); k++) { auto& d = UA.g.notes[k].d; if (d[0] != 0x22 || d.size() < 11) continue; seen++;
      if (!(d[8] & (GI_LUNA_LOW | GI_LUNA_WAKING)) && (d[10] & GI2_TIMING)) { if ((d[2] == 1 ? UA : UB).g.lunaLow) bad++; if (!tr[d[2]]) tr[d[2]] = UA.g.t - t0; } } });
    printf("  the app hears ready after %.0f ms (gate 1) and %.0f ms (gate 2)\n", tr[1] / 1000, tr[2] / 1000);
    check("a gate says ready only when its sensor is at full speed", seen > 0 && bad == 0);
    check("and both say so within 500 ms", tr[1] > 0 && tr[2] > 0 && tr[1] < 500e3 && tr[2] < 500e3);
    runTo(UA.g.t + 3 * S); write(UA, {0x38, 0}); runTo(UA.g.t + 0.2 * S); k = UA.g.notes.size(); tr[1] = tr[2] = 0; write(UA, {0x38, 1}); t0 = UA.g.t;
    runTo(t0 + 0.5 * S, [&] { for (; k < UA.g.notes.size(); k++) { auto& d = UA.g.notes[k].d; if (d[0] == 0x22 && (d[10] & GI2_TIMING) && !tr[d[2]]) tr[d[2]] = UA.g.t - t0; } });
    printf("  the next rep, sensors awake: %.0f and %.0f ms\n", tr[1] / 1000, tr[2] / 1000);
    check("a rep started with the sensors awake is answered within 100 ms", tr[1] && tr[2] && tr[1] < 100e3 && tr[2] < 100e3);
  } else if (s == "oled-timers") {     // full, dim at 60 s, off at 5 min, measured from the last activity
    pair(); runTo(20 * S); tapB1(UA); runTo(UA.g.t + 1 * S); tapB1(UA); double t0 = UA.g.t; int lv = 255; double tDim = 0, tOff = 0;
    UA.g.loopCostUs = UB.g.loopCostUs = 400;
    auto idle = [&](double from, double secs) { tDim = tOff = 0; lv = bright(UA); runTo(from + secs * S, [&] { int n = bright(UA); if (n == lv) return; lv = n; if (n == 8 && !tDim) tDim = UA.g.t; if (n == 0 && !tOff) tOff = UA.g.t; }); };
    idle(t0, 310); printf("  dims %.1f s and turns off %.1f s after the last button press\n", (tDim - t0) / S, (tOff - t0) / S);
    check("dims at 60 s, not before", tDim && std::fabs((tDim - t0) / S - 60) < 0.5);
    check("off at 5 min, not before", tOff && std::fabs((tOff - t0) / S - 300) < 0.5); check("and stays off", bright(UA) == 0);
    UA.g.dist = breaks({UA.g.t + 1 * S}, 0.3 * S); double br = UA.g.t + 1 * S; runTo(br + 0.6 * S);
    check("a beam break brings it back to full", bright(UA) == 255);
    double last = br + 0.3 * S; idle(last, 70); printf("  after that break: dims %.1f s later\n", (tDim - last) / S);
    check("and the 60 s starts again from there", tDim && std::fabs((tDim - last) / S - 60) < 0.6);
    tapB1(UA); runTo(UA.g.t + 1 * S); check("dimmed, a button press brings it back", bright(UA) == 255 && A::saState == A::SA_ARMED);
    idle(UA.g.t, 320); check("armed for over 5 min: never dims or turns off", !tDim && !tOff && bright(UA) == 255);
    check("nor does the partner's, though nobody touched it", bright(UB) == 255);
    tapB1(UA); t0 = UA.g.t; idle(t0, 62); check("cancelled: dims 60 s later", tDim && std::fabs((tDim - t0) / S - 60) < 0.5);
    connect(UA); runTo(UA.g.t + 1 * S); check("a phone connecting brings it back", bright(UA) == 255);
    write(UA, {0x38, 0}); runTo(UA.g.t + 62 * S); check("a connected phone with nothing started lets it dim", bright(UA) == 8);
    write(UA, {0x38, 1}); runTo(UA.g.t + 0.1 * S); check("starting a rep in the app brings it back", bright(UA) == 255);
  } else if (s == "oled-settings") {   // the two settings change the times, and 0 means never
    UA.g.nvs["eqx/dim"] = {10, 0}; UA.g.nvs["eqx/off"] = {30, 0}; UB.g.nvs["eqx/dim"] = {0, 0}; UB.g.nvs["eqx/off"] = {0, 0};
    pair(); UA.g.loopCostUs = UB.g.loopCostUs = 400; runTo(20 * S); tapB1(UA); runTo(UA.g.t + 1 * S); tapB1(UA); double t0 = UA.g.t;
    runTo(t0 + 9 * S); check("set to 10 s: still full at 9", bright(UA) == 255); runTo(t0 + 11 * S); check("dim at 11", bright(UA) == 8);
    runTo(t0 + 29 * S); check("set to 30 s: still on at 29", bright(UA) == 8); runTo(t0 + 31 * S); check("off at 31", bright(UA) == 0);
    runTo(t0 + 400 * S); check("0 means never, for both", bright(UB) == 255);
#endif
  } else if (s == "wake") {            // power saving: enters only when idle, leaves when armed
    pair(); connect(UA); runTo(6 * S); write(UA, {0x38, 0}); runTo(40 * S);
    check("an idle pair with a current app drops to 10 Hz", UA.g.lunaLow && UB.g.lunaLow);
    double t0 = UA.g.t; write(UA, {0x38, 1}); double ta = 0, tb = 0;
    runTo(t0 + 3 * S, [&] { if (!ta && !UA.g.lunaLow && !A::lunaWaking && !A::lunaLow) ta = UA.g.t - t0; if (!tb && !UB.g.lunaLow && !B::lunaWaking && !B::lunaLow) tb = UB.g.t - t0; });
    printf("  back to 250 Hz: this gate %.0f ms, partner %.0f ms\n", ta / 1000, tb / 1000);
    check("both sensors are back at 250 Hz within 500 ms of ARM", ta > 0 && tb > 0 && ta < 500e3 && tb < 500e3);
    disconnect(UA); runTo(UA.g.t + 5 * S); connect(UA); runTo(UA.g.t + 60 * S);
    check("an old app (never sends ARM) keeps both gates at 250 Hz", !UA.g.lunaLow && !UB.g.lunaLow);
#ifndef G1        // battery, buzzer and bring-up commands: gate-g2 only
  } else if (s == "test-pass") {       // bring-up commands on a good pair of v3 boards
    pair(3); UA.g.dist = [](double) { return 180; }; runTo(12 * S);
    std::string o = say(UA, "test");
    expect("TEST passes on a good board, and commands work in lower case", o, "TEST: ALL PASS");
    expect("PEERS finds the other gate", say(UA, "PEERS"), "PEERS PASS");
    expect("WATCH shows the live distance", say(UA, "WATCH", 1), "dist_cm=180");
    UA.g.tones.clear(); say(UA, "BUZZ", 2); int hz = 0; for (auto& t : UA.g.tones) if (t.second) hz++;
    check("BUZZ plays three tones and ends silent", hz == 3 && UA.g.toneHz == 0);
    runTo(45 * S); expect("LUNA passes at 10 Hz when the gate is idle", say(UA, "LUNA"), "PASS (idle");
    connect(UA); runTo(UA.g.t + 1 * S); write(UA, {0x38, 1}); runTo(UA.g.t + 1 * S); int w = UA.g.lunaWrites;
    expect("every test refuses while a run is armed", say(UA, "TEST"), "BUSY");
    check("and leaves the run armed at 250 Hz", A::appArmed && !UA.g.lunaLow && UA.g.lunaWrites == w);
    write(UA, {0x38, 0}); runTo(UA.g.t + 1 * S); disconnect(UA); power(UB); runTo(UA.g.t + 7 * S);
    expect("PEERS fails when the other gate is off", say(UA, "PEERS"), "PEERS FAIL: no other gate");
  } else if (s == "tones") {           // passive 2000 Hz buzzer: one pitch, so the rhythm must tell sounds apart
    pair(3); std::vector<std::pair<std::string, std::vector<int>>> heard; bool pitch = true, quiet = true;
    auto take = [&](const char* name) {  // note lengths in ms, to the nearest 10
      std::vector<int> on; double from = 0;
      for (auto& t : UA.g.tones) { if (t.second && t.second != 2000) pitch = false;
        if (from) on.push_back((int)((t.first - from) / 1e4 + 0.5) * 10); from = t.second ? t.first : 0; }
      if (from || UA.g.toneHz) quiet = false;
      printf("  %-12s", name); for (int d : on) printf(" %d", d); printf(" ms\n");
      heard.push_back({name, on}); UA.g.tones.clear(); };
    runTo(3 * S); take("power-on"); connect(UA); runTo(8 * S);
    write(UA, {0x30, 2, 0x24,0,0,0,0,1, 1, 0x24,0,0,0,0,2, 2}); write(UA, {0x38, 0}); runTo(UA.g.t + 1 * S); UA.g.tones.clear();
    const char* names[] = {"armed", "finish", "error"};
    for (uint8_t p = 1; p <= 3; p++) { write(UA, {0x39, 1, p}); runTo(UA.g.t + 1 * S); take(names[p - 1]); }
    UA.g.battPinMv = 1700; for (int i = 0; i < 120 && UA.g.tones.empty(); i++) runTo(UA.g.t + 1 * S);
    runTo(UA.g.t + 1 * S); take("low battery"); UA.g.battPinMv = 2000; runTo(UA.g.t + 60 * S); UA.g.tones.clear();
    write(UA, {0x3A, 1, 0xDC, 0x05, 0xDC, 0x05}); runTo(UA.g.t + 4 * S);
    double gap = UA.g.tones.size() == 4 ? (UA.g.tones[2].first - UA.g.tones[1].first) / 1000 : 0; take("set, go");
    std::vector<int> sg = heard.back().second;
    check("go is at least twice as long as set, and the pause is still the one asked for", sg.size() == 2 && sg[1] >= 2 * sg[0] && gap > 1490 && gap < 1520);
    write(UA, {0x32, 1, 0xF4, 0x01, 0}); runTo(UA.g.t + 1 * S); take("fire 500 ms");
    say(UA, "BUZZ", 2); take("BUZZ test");
    bool some = true; for (auto& h : heard) if (h.second.empty()) some = false;
    bool differ = heard[1].second.size() == 1 && heard[3].second.size() == 1 && heard[3].second[0] >= 4 * heard[1].second[0]
          && heard[2].second.size() == 2 && heard[4].second.size() == 3;
    check("every sound plays", some); check("and every tone is 2000 Hz", pitch); check("and every sound ends silent", quiet);
    check("armed, finish, error and low battery have different rhythms", differ);
  } else if (s == "beeps-b1") {        // button 1: silent at both crossings, then two on both gates a second after
    pair(3); runTo(6 * S); auto p = sounds(UA, 0); hear("power-on", p); check("power-on is one quiet beep", one(p, 60, 102));
    double t0 = UA.g.t; tapB1(UA); runTo(UA.g.t + 1 * S); p = sounds(UA, t0); hear("armed", p); check("armed is one quiet beep", one(p, 80, 102));
    double go = UA.g.t + 0.5 * S, fin = go + 2 * S; UA.g.dist = breaks({go}, 0.05 * S); UB.g.dist = breaks({fin}, 0.05 * S);
    runTo(fin + 4 * S); auto st = sounds(UA, go - 0.1 * S), f = sounds(UA, fin); hear("from the start crossing", st); hear("from the finish crossing", f);
    check("nothing sounds at the start, during the run, or at the finish", st.size() == 2);
    check("two quiet beeps start 1 s after the finish", finishTwo(f, 1000)); auto o = sounds(UB, t0); hear("the other gate", o); auto of = sounds(UB, fin);
    check("the other gate plays the same two, within 10 ms, and nothing else", o.size() == 2 && finishTwo(of, 1000) && near_(of[0].at, f[0].at, 10));
    check("the time is right (2.000 s within 7 ms)", abs((int)A::saSplitMs - 2000) <= 7);
    UA.g.dist = UB.g.dist = breaks({}, 1); tapB1(UA); runTo(UA.g.t + 1 * S); t0 = UA.g.t; tapB1(UA); runTo(UA.g.t + 1 * S);
    p = sounds(UA, t0); hear("armed again", p); check("armed is one quiet beep every time", one(p, 80, 102));
    go = UA.g.t + 0.5 * S; UA.g.dist = breaks({go}, 0.05 * S); runTo(go + 34 * S); p = sounds(UA, go); hear("no finish", p);
    check("a timeout is one long quiet beep", one(p, 400, 102) && near_(p[0].at, 30000, 30));
  } else if (s == "beeps-b2") {        // button 2: the go is loud and long, and does not move its own stamp
    pair(3); runTo(6 * S); double t0 = UA.g.t; UA.g.pin[4] = 0; runTo(t0 + 1 * S); auto p = sounds(UA, t0); hear("held: release to start", p);
    check("ready to release is one quiet beep", one(p, 80, 102));
    double rel = UA.g.t; UA.g.pin[4] = 1; double g1 = rel + 1 * S, g2 = rel + 3 * S; UA.g.dist = breaks({g1}, 0.05 * S); UB.g.dist = breaks({g2}, 0.05 * S); runTo(g2 + 3 * S);
    p = sounds(UA, rel); hear("from the release", p); printf("  total %u ms, split 1 %u ms\n", (unsigned)A::saSplitMs, (unsigned)A::saSplit1Ms);
    check("go sounds at once, loud, for 300 ms", p.size() == 3 && p[0].at < 5 && near_(p[0].ms, 300, 3) && p[0].duty == 511);
    check("then only the two finish beeps", finishTwo(sounds(UA, g2), 1000));
    check("the times are right (3.000 s and 1.000 s within 7 ms)", abs((int)A::saSplitMs - 3000) <= 7 && abs((int)A::saSplit1Ms - 1000) <= 7);
    double t1 = UA.g.t; tapB1(UA); runTo(UA.g.t + 1 * S); UA.g.dist = UB.g.dist = breaks({}, 1);
    UA.g.pin[4] = 0; runTo(UA.g.t + 0.32 * S); UA.g.pin[4] = 1; rel = UA.g.t; runTo(rel + 1 * S); p = sounds(UA, rel); hear("released mid-beep", p);
    check("released during the quiet beep, the go is still loud and full length", p.size() == 1 && one(p, 300, 511)); (void)t1;
  } else if (s == "beeps-cancel") {    // the pending finish beep, and everything that must stop it
    pair(3); connect(UA); runTo(6 * S); write(UA, {0x30, 2, 0x24,0,0,0,0,1, 1, 0x24,0,0,0,0,2, 2}); write(UA, {0x38, 0}); runTo(UA.g.t + 3 * S);
    auto run = [&](Unit& on) { UA.g.dist = UB.g.dist = breaks({}, 1); double go = UA.g.t + 1.2 * S; tapB1(on); UA.g.dist = breaks({go}, 0.05 * S); UB.g.dist = breaks({go + 1 * S}, 0.05 * S); runTo(go + 1.55 * S); return go + 1 * S; };
    auto reset = [&] { runTo(UA.g.t + 1 * S); A::saState = A::SA_READY; B::saState = B::SA_READY; write(UA, {0x38, 0}); runTo(UA.g.t + 5 * S); };
    double f = run(UA); check("a result is waiting to beep", A::saState == A::SA_RESULT && A::finBeepPending); runTo(f + 3 * S); auto p = sounds(UA, f); hear("left alone", p); check("left alone it plays, on both", finishTwo(p, 1000) && finishTwo(sounds(UB, f), 1000)); reset();
    f = run(UA); tapB1(UA, 0.05); runTo(f + 3 * S); p = sounds(UA, f); hear("result dismissed", p); check("dismissing the result screen keeps it: the run was saved", finishTwo(p, 1000)); reset();
    f = run(UA); A::saState = A::SA_READY; A::saBtnLockMs = 0; tapB1(UA, 0.05); runTo(f + 3 * S); p = sounds(UA, f); hear("armed again, same gate", p); check("a new arm on the same gate stops it, on both", one(p, 80, 102) && sounds(UB, f).empty()); reset();
    f = run(UA); tapB1(UB, 0.05); runTo(f + 3 * S); p = sounds(UA, f); hear("armed on the other gate", p); check("so does one on the other gate", p.empty() && one(sounds(UB, f), 80, 102) && B::saState != B::SA_READY); reset();
    f = run(UA); write(UA, {0x38, 1}); runTo(f + 3 * S); p = sounds(UA, f); hear("app starts a rep", p); check("so does a rep started in the app", p.empty() && sounds(UB, f).empty()); reset();
    f = run(UB); write(UA, {0x38, 1}); runTo(f + 3 * S); p = sounds(UB, f); hear("the same, far gate", p); check("on the gate the phone is not connected to as well", p.empty()); reset();
    f = run(UB); write(UA, {0x3A, 1, 0xDC, 0x05, 0xDC, 0x05}); runTo(f + 3 * S); p = sounds(UB, f); hear("start signal", p); check("and a start signal", p.empty());
  } else if (s == "beeps-app") {       // app timing: the app sends BEEP, once saved, to the gate that finished
    pair(3); connect(UA); runTo(6 * S); write(UA, {0x30, 2, 0x24,0,0,0,0,1, 1, 0x24,0,0,0,0,2, 2}); write(UA, {0x38, 0}); runTo(UA.g.t + 3 * S);
    double t0 = UA.g.t; write(UA, {0x38, 1}); runTo(t0 + 0.5 * S); write(UA, {0x37, 0xFF, 0}); write(UA, {0x37, 0xFF, 1}); write(UA, {0x39, 1, 1}); runTo(UA.g.t + 0.5 * S);
    auto p = sounds(UA, t0); hear("app arms", p); check("armed is one quiet beep on the start gate only", one(p, 80, 102) && sounds(UB, t0).empty());
    double go = UA.g.t + 1 * S, f = go + 2 * S; UA.g.dist = breaks({go}, 0.05 * S); UB.g.dist = breaks({f}, 0.05 * S);
    runTo(f + 0.2 * S); check("the gates beep nothing by themselves", sounds(UA, go).empty() && sounds(UB, go).empty());
    write(UA, {0x38, 0}); uint32_t us = lastBreak(UA, 2); for (int k = 0; k < 2; k++) { write(UA, finAt(1, us)); write(UA, finAt(2, us)); runTo(UA.g.t + 0.12 * S); } runTo(f + 4 * S);
    p = sounds(UB, f); hear("finish gate", p); auto q1 = sounds(UA, f); hear("start gate", q1); check("two quiet beeps on both gates together, 1 s after the crossing", finishTwo(p, 1000) && finishTwo(q1, 1000) && near_(p[0].at, q1[0].at, 10));
    for (int k = 0; k < 2; k++) { write(UA, finAt(1, us - 9)); write(UA, finAt(2, us - 9)); runTo(UA.g.t + 0.12 * S); } double z = UA.g.t - 0.24 * S; runTo(z + 3 * S); check("saved late: both beep at once, and only once", finishTwo(sounds(UA, z), 0) && finishTwo(sounds(UB, z), 0));
    double q = UA.g.t; write(UA, {0x39, 2, 2}); runTo(q + 0.12 * S); write(UA, {0x39, 2, 2}); runTo(q + 2 * S); p = sounds(UB, q); hear("the b7 app, late", p); check("the b7 app still beeps the finish gate, once", finishTwo(p, 0));
    UB.g.dist = breaks({UA.g.t + 0.1 * S}, 0.05 * S); q = UA.g.t; runTo(q + 0.3 * S); write(UA, {0x39, 2, 2}); runTo(q + 0.6 * S); write(UA, {0x39, 2, 0}); runTo(q + 3 * S);
    check("a discarded run is silent", sounds(UB, q).empty());
    UB.g.dist = breaks({UA.g.t + 0.1 * S}, 0.05 * S); q = UA.g.t; runTo(q + 0.3 * S); write(UA, {0x39, 2, 2}); runTo(q + 0.9 * S); write(UA, {0x38, 1}); runTo(q + 3 * S);
    check("and so is one when the next rep has been started", sounds(UB, q).empty());
  } else if (s == "beeps-off") {       // the setting silences feedback, never the start signal
    pair(3); connect(UA); runTo(6 * S); write(UA, {0x30, 2, 0x24,0,0,0,0,1, 1, 0x24,0,0,0,0,2, 2}); write(UA, {0x38, 0}); write(UA, {0x36, 0xFF, 1, 0x0A, 0x00, 0,0,0,0}); runTo(UA.g.t + 3 * S);
    check("the setting reached both gates", !A::xp.buzzerEnable && UB.g.nvs["eqx/buz"] == std::vector<uint8_t>{0}); double t0 = UA.g.t; tapB1(UA); runTo(UA.g.t + 1 * S);
    double go = UA.g.t; UA.g.dist = breaks({go}, 0.05 * S); UB.g.dist = breaks({go + 1 * S}, 0.05 * S); runTo(go + 4 * S); check("the run was timed", A::saState == A::SA_RESULT);
    tapB1(UA); runTo(UA.g.t + 1 * S); UA.g.pin[4] = 0; runTo(UA.g.t + 0.6 * S); UA.g.pin[4] = 1; runTo(UA.g.t + 1 * S); check("button 2 started a run", A::saState == A::SA_M2_RUN1);
    write(UA, {0x39, 1, 1}); write(UA, {0x39, 1, 2}); write(UA, {0x39, 2, 2}); runTo(UA.g.t + 2 * S); write(UA, finAt(1, 5)); write(UA, finAt(2, 5)); runTo(UA.g.t + 2 * S); check("no sound from either gate", sounds(UA, t0).empty() && sounds(UB, t0).empty());
    t0 = UA.g.t; write(UA, {0x3A, 1, 0xDC, 0x05, 0xDC, 0x05}); runTo(UA.g.t + 4 * S); auto p = sounds(UA, t0); hear("start signal", p); check("set and go still sound", p.size() == 2 && near_(p[0].ms, 100, 3) && near_(p[1].ms, 800, 3) && p[0].duty == 256 && p[1].duty == 511);
  } else if (s == "beeps-rev2") {      // an older board never makes a sound, or remembers one
    pair(2); connect(UA); runTo(6 * S); write(UA, {0x30, 2, 0x24,0,0,0,0,1, 1, 0x24,0,0,0,0,2, 2}); write(UA, {0x38, 0}); runTo(UA.g.t + 3 * S); size_t w = UA.g.digitalWrites25.size();
    tapB1(UA); double go = UA.g.t + 1 * S; UA.g.dist = breaks({go}, 0.05 * S); UB.g.dist = breaks({go + 1 * S}, 0.05 * S); runTo(go + 1.5 * S);
    check("the run is timed", A::saState == A::SA_RESULT && abs((int)A::saSplitMs - 1000) <= 7); check("no finish beep is waiting", !A::finBeepPending);
    tapB1(UA); runTo(UA.g.t + 1 * S); UA.g.pin[4] = 0; runTo(UA.g.t + 0.6 * S); UA.g.pin[4] = 1; write(UA, setSnd(0xFF, 1, 3000, 500, 4)); write(UA, finAt(0xFF, 5)); write(UA, {0x39, 0xFF, 7}); write(UA, {0x39, 0xFF, 17, 0xD0, 0x07, 0x05, 0}); for (uint8_t k = 0; k < 5; k++) { write(UA, {0x39, 0xFF, k}); runTo(UA.g.t + 1.6 * S); }
    check("the PWM is never touched and GPIO25 never moves", UA.g.tones.empty() && UB.g.tones.empty() && UA.g.tunes == 0 && UA.g.digitalWrites25.size() == w);
    bool cap = false; int bad = 0; for (auto& x : UA.g.notes) if (x.d[0] == 0x22) { if (x.d.size() != 11) bad++; if (x.d[4] & 0x80) cap = true; }
    check("its messages are the same length as before, and offer no beep settings", !bad && !cap); check("and nothing about sounds is stored", !UA.g.nvs.count("eqx/snd") && !UB.g.nvs.count("eqx/snd"));
  } else if (s == "beeps-set") {       // the app's settings: taken, reported, saved, used with no phone, refused mid-run
    pair(3); connect(UA); runTo(6 * S); write(UA, {0x30, 2, 0x24,0,0,0,0,1, 1, 0x24,0,0,0,0,2, 2}); write(UA, {0x38, 0}); runTo(UA.g.t + 3 * S);
    auto told = [&](uint8_t gate, int ev) { uint32_t v = 0; for (auto& x : UA.g.notes) if (x.d[0] == 0x22 && x.d.size() == 16 && x.d[2] == gate && x.d[11] == ev) v = x.d[12] | x.d[13] << 8 | x.d[14] << 16 | (uint32_t)x.d[15] << 24; return v; };
    auto val = [](uint32_t hz, uint32_t ms, uint32_t n) { return hz | (ms << 12) | (n << 22); };
    UA.g.notes.clear(); write(UA, {0x39, 1, 7}); write(UA, {0x39, 2, 7}); runTo(UA.g.t + 0.6 * S); bool all = true; for (int g = 1; g <= 2; g++) for (int e = 0; e < 8; e++) if (!told(g, e)) all = false;
    check("asked, both gates report all eight sounds within 0.6 s", all && told(2, 3) == val(2000, 120, 2)); check("setting nothing stores nothing", !UA.g.nvs.count("eqx/snd"));
    double t0 = UA.g.t; write(UA, setSnd(1, 1, 1000, 30, 5)); write(UA, setSnd(2, 1, 1000, 30, 5)); write(UA, setSnd(1, 3, 4000, 1000, 1)); write(UA, setSnd(2, 3, 4000, 1000, 1)); runTo(t0 + 0.2 * S);
    check("each change is reported back within 0.2 s, by both", told(1, 3) == val(4000, 1000, 1) && told(2, 3) == val(4000, 1000, 1)); check("and is silent", sounds(UA, t0).empty());
    write(UA, setSnd(1, 2, 999, 300, 1)); write(UA, setSnd(1, 2, 2000, 20, 1)); write(UA, setSnd(1, 2, 2000, 300, 6)); write(UA, setSnd(1, 2, 2000, 300, 0)); runTo(UA.g.t + 0.2 * S); check("out-of-range values are refused", A::soundPack(A::evSound[2]) == val(2000, 300, 1));
    write(UA, setSnd(1, 2, 3000, 200, 2)); runTo(UA.g.t + 0.2 * S); t0 = UA.g.t; auto v = setSnd(1, 0, 1500, 200, 2); write(UA, {0x39, 1, 16 + 2, v[5], v[6], v[7], v[8]}); runTo(t0 + 1 * S);
    auto p = sounds(UA, t0); hear("test, unsaved values", p); check("a test plays the values it is given, at that sound's loudness, and saves nothing", p.size() == 2 && p[0].hz == 1500 && p[0].duty == 511 && near_(p[0].ms, 200, 3) && A::evSound[2].hz == 3000);
    disconnect(UA); power(UB); UC.g.nvs = UA.g.nvs; double cb = UA.g.t; UA.g.nvs.clear(); power(UA); UC.g.pin[32] = 1; boot(UC, c, "A again", 1, cb, 0, 3); runTo(cb + 4 * S);
    check("they survive a power cycle", C::soundPack(C::evSound[1]) == val(1000, 30, 5) && C::soundPack(C::evSound[3]) == val(4000, 1000, 1) && C::soundPack(C::evSound[2]) == val(3000, 200, 2));
    C::saState = C::SA_ARMED; cur = &UC.g; C::saState = C::SA_READY; C::saMirror = false; t0 = UC.g.t; C::saGo(C::SA_ARMED); runTo(t0 + 0.75 * S); p = sounds(UC, t0); hear("armed, no phone", p);
    check("button timing uses them: five of 30 ms at 1000 Hz, quiet", p.size() == 5 && p[0].hz == 1000 && p[4].hz == 1000 && p[0].duty == 102 && near_(p[4].ms, 30, 3));
  } else if (s.rfind("mode2", 0) == 0 || s == "gate-run") {
    // The start with three beeps, asked for by the phone. The phone is on gate 2, so every
    // command and event crosses the radio link; the beeps are all from gate 1.
    boot(UA, a, "A", 1, 0, 12, 3); boot(UB, b, "B", 2, 0.35 * S, -9, 3); connect(UB); runTo(6 * S);
    write(UB, {0x30, 2, 0x24,0,0,0,0,1, 1, 0x24,0,0,0,0,2, 2}); runTo(UB.g.t + 0.1 * S); write(UB, {0x38, 0});   // apart: a3 holds one command at a time runTo(UB.g.t + 3 * S);
#ifdef G1_B
    auto bBusy = [](bool want) { return want; };                          // a3 never knows, and never slows its sensor
#else
    auto bBusy = [](bool) { cur = &UB.g; return B::timingActive(millis()); };
#endif
    auto lo = [](int v) { return (uint8_t)v; }; auto hi = [](int v) { return (uint8_t)(v >> 8); };
    auto start = [&](int marks, int set, int mn, int mx, int seq) { return std::vector<uint8_t>{0x36, 1, 0, 0xFF, 0, 0x3A, 1, lo(mn), hi(mn), lo(mx), hi(mx), lo(marks), hi(marks), lo(set), hi(set), (uint8_t)seq}; };
    const std::vector<uint8_t> cancel{0x36, 0xFF, 0, 0xFF, 0, 0x3A, 0xFF, 0, 0, 0, 0};   // both inside a SET_PARAM, as the app sends them
    auto us = [](const std::vector<uint8_t>& d) { return d[2] | d[3] << 8 | d[4] << 16 | (uint32_t)d[5] << 24; };
    // events of one type the phone got, once each, as the app counts them: (flags, stamp)
    auto got = [&](uint8_t type) { std::vector<std::pair<int, uint32_t>> o; for (auto& x : UB.g.notes) if (x.d[0] == type && x.d[1] == 1) { std::pair<int, uint32_t> e{x.d[6], us(x.d)}; if (std::find(o.begin(), o.end(), e) == o.end()) o.push_back(e); } return o; };
    UB.g.notes.clear(); double t0 = UB.g.t;
    if (s == "mode2-start") {
      for (int i = 0; i < 3; i++) { write(UB, start(3000, 2000, 1500, 1500, 7)); runTo(UB.g.t + 0.06 * S); }   // three copies, as the app sends
      bool busy = false; runTo(t0 + 2.9 * S, [&] { if (UB.g.t > t0 + 1 * S) busy = A::ssPending && bBusy(true); });
      check("nothing sounds while it waits, and both gates know something is being timed", busy && sounds(UA, t0).empty());
      runTo(t0 + 9 * S); auto p = sounds(UA, t0); hear("marks, set, go", p); auto ev = got(3);
      check("three beeps, from the start gate only, however many copies arrive", p.size() == 3 && sounds(UB, t0).empty());
      check("marks after 3 s, set 2 s after marks ends, go 1.5 s after set ends", p.size() == 3 && near_(p[0].at, 3000, 15) && near_(p[1].at - p[0].at - 100, 2000, 5) && near_(p[2].at - p[1].at - 100, 1500, 5));
      { double z = UB.g.t; for (int i = 0; i < 3; i++) { write(UB, start(0, 1000, 1500, 1500, 6)); runTo(UB.g.t + 0.06 * S); } runTo(z + 5 * S); auto q = sounds(UA, z); hear("no wait before marks", q);
        check("no wait: marks at once, then set and go, once each", q.size() == 3 && q[0].at < 60 && near_(q[1].at - q[0].at - 100, 1000, 5) && near_(q[2].at - q[1].at - 100, 1500, 5)); UB.g.notes.clear(); }
      check("go is louder and eight times as long", p.size() == 3 && p[0].ms == 100 && p[1].ms == 100 && near_(p[2].ms, 800, 3) && p[0].duty == 256 && p[1].duty == 256 && p[2].duty == 511);
      check("the phone hears of each beep once, in order", ev.size() == 3 && ev[0].first == 2 && ev[1].first == 4 && ev[2].first == 1);
      uint32_t at = (uint32_t)localUs(UA.g, t0 + p[2].at * 1000) + (uint32_t)A::clkOffset; printf("  go stamped %.3f ms from its first sound\n", (int32_t)(ev[2].second - at) / 1000.0);
      check("go is stamped within 0.1 ms of its first sound", std::abs((int32_t)(ev[2].second - at)) < 100);
      check("the pitch never changes while a sound is playing", UA.g.tunedLoud == 0);
      // crossings either side of go: all of them reach the phone, in the clock go is in
      double w = UB.g.t + 8 * S; UA.g.dist = breaks({w - 2.5 * S, w + 2 * S}, 0.05 * S); UB.g.dist = breaks({w + 3 * S}, 0.05 * S); UB.g.notes.clear(); t0 = UB.g.t;
      write(UB, start(3000, 2000, 2800, 2800, 8)); runTo(w + 5 * S); ev = got(3);
      uint32_t g2 = 0, g1a = 0, g1b = 0; for (auto& x : UB.g.notes) if (x.d[0] == 1) { if (x.d[1] == 2) g2 = us(x.d); else if (!g1a) g1a = us(x.d); else if (us(x.d) != g1a) g1b = us(x.d); }
      int32_t early = ev.size() == 3 ? (int32_t)(g1a - ev[2].second) / 1000 : 0, leg = (int32_t)(g2 - g1b) / 1000; printf("  early crossing %d ms from go, gate 1 to gate 2 %d ms\n", early, leg);
      check("a crossing between set and go is reported, and does not stop the start", ev.size() == 3 && early < -2000 && early > -2800 && g1b && near_(leg, 1000, 8));
    } else if (s == "mode2-cancel") {
      int k = 0; for (double at : {1.0, 4.0, 6.3}) {      // before marks, after marks, after set
        t0 = UB.g.t; UB.g.notes.clear(); auto f = start(3000, 2000, 2000, 2000, 20 + k); write(UB, f); runTo(t0 + at * S); write(UB, cancel); double c = UB.g.t; if (!k) { runTo(c + 0.03 * S); write(UB, f); }   // a copy that comes late
        runTo(c + 9 * S); auto p = sounds(UA, t0); hear("cancelled", p); bool go = false; for (auto& e : got(3)) if (e.first & 1) go = true;
        check("cancelled: nothing more, no go, and both gates are free", (int)p.size() == k && !go && !A::ssPending && !bBusy(false)); k++; }
      t0 = UB.g.t; write(UB, start(500, 500, 500, 500, 40)); runTo(t0 + 0.2 * S); write(UB, cancel); runTo(UB.g.t + 0.1 * S); t0 = UB.g.t; write(UB, start(500, 500, 500, 500, 41)); runTo(t0 + 4 * S); check("cancel, then start again at once: a whole start", sounds(UA, t0).size() == 3);
      t0 = UB.g.t; write(UB, start(500, 500, 500, 500, 41)); runTo(t0 + 4 * S); check("a number used again later is a new start", sounds(UA, t0).size() == 3);
      t0 = UB.g.t; write(UB, start(2000, 500, 500, 500, 42)); runTo(t0 + 0.5 * S); tapB1(UA); runTo(UA.g.t + 0.3 * S); check("button 1 starts nothing during the countdown", A::saState == A::SA_READY); runTo(t0 + 6 * S); check("and does not disturb it", sounds(UA, t0).size() == 3);
    } else if (s == "mode2-leave") {
      write(UB, start(2000, 1000, 1500, 1500, 1)); runTo(t0 + 3.5 * S); size_t n = sounds(UA, t0).size(); disconnect(UB); runTo(t0 + 12 * S); auto p = sounds(UA, t0); hear("phone left after set", p);
#ifndef G1_B                            // a3 never says it had a phone, so nobody can know
      check("the phone leaving stops the start, on the other gate too", n >= 1 && p.size() == n && !A::ssPending);
#endif
      connect(UA); runTo(UA.g.t + 3 * S); write(UA, {0x38, 0}); t0 = UA.g.t; write(UA, start(2000, 1000, 1500, 1500, 2)); runTo(t0 + 1 * S); disconnect(UA); runTo(t0 + 12 * S); check("and when it was on the start gate itself", sounds(UA, t0).empty() && !A::ssPending);
      connect(UA); runTo(UA.g.t + 3 * S); write(UA, {0x38, 0}); t0 = UA.g.t; write(UA, start(200, 200, 300, 300, 3)); runTo(t0 + 1.2 * S); n = sounds(UA, t0).size(); disconnect(UA); runTo(t0 + 4 * S); p = sounds(UA, t0); hear("left during go", p); check("a go already sounding is not cut short", n == 3 && p.size() == 3 && near_(p[2].ms, 800, 3));
    } else if (s == "mode2-random") {
      double mn = 1e9, mx = 0; int bad = 0; for (int i = 0; i < 40; i++) { t0 = UB.g.t; write(UB, start(50, 50, 1500, 3000, 50 + i)); runTo(t0 + 4.5 * S); auto p = sounds(UA, t0); if (p.size() != 3) { bad++; continue; } double w = p[2].at - p[1].at - 100; mn = std::min(mn, w); mx = std::max(mx, w); }
      printf("  40 starts: set to go from %.0f to %.0f ms\n", mn, mx); check("always inside the range, and spread over it", !bad && mn > 1497 && mx < 3006 && mn < 1750 && mx > 2750);
      t0 = UB.g.t; write(UB, start(50, 50, 3000, 1000, 120)); runTo(t0 + 5 * S); auto p = sounds(UA, t0); check("a range the wrong way round waits the longer one", p.size() == 3 && near_(p[2].at - p[1].at - 100, 3000, 5));
      t0 = UB.g.t; write(UB, start(60000, 0, 0, 0, 121)); runTo(t0 + 1 * S); check("a set to go of 0 is still a cancel", !A::ssPending);
    } else if (s == "mode2-beeps" || s == "mode2-bad" || s == "mode2-long") {
      // START_BEEPS: the app lists the beeps. One step: {sound | 64 random | 128 GO, min, max, own sound}
      struct St { int what, mn, mx; uint32_t snd; };
      auto list = [&](int seq, std::vector<St> v) { std::vector<uint8_t> f{0x36, 1, 0, 0xFE, 0, 0x3C, 1, (uint8_t)seq, (uint8_t)v.size()};
        for (auto& x : v) { f.push_back(lo(x.what)); f.push_back(lo(x.mn)); f.push_back(hi(x.mn)); if (x.what & 64) { f.push_back(lo(x.mx)); f.push_back(hi(x.mx)); } if ((x.what & 63) == 63) for (int i = 0; i < 4; i++) f.push_back((uint8_t)(x.snd >> (8 * i))); } return f; };
      auto own = [](uint32_t hz, uint32_t ms, uint32_t n, uint32_t loud) { return hz | (ms << 12) | (n << 22) | (loud << 25); };
      const int GO = 128, RND = 64, OWN = 63;
      if (s == "mode2-beeps") {
        auto full = list(1, {{8, 3000, 0, 0}, {6, 2000, 0, 0}, {7 | GO | RND, 1500, 1500, 0}}); check("marks, set, GO with a random wait fits an a3 gate's 32 bytes", full.size() <= 32 && list(1, {{8 | RND, 1, 2, 0}, {6 | RND, 1, 2, 0}, {7 | GO | RND, 1, 2, 0}}).size() == 24);
        for (int i = 0; i < 3; i++) { write(UB, full); runTo(UB.g.t + 0.06 * S); } bool busy = false; runTo(t0 + 2.9 * S, [&] { if (UB.g.t > t0 + 1 * S) busy = A::ssPending && bBusy(true); }); check("both gates know while it waits", busy);
        runTo(t0 + 9 * S); auto p = sounds(UA, t0); hear("marks, set, go", p); auto ev = got(3);
        check("the same start as START_SIGNAL gives, once", p.size() == 3 && sounds(UB, t0).empty() && near_(p[0].at, 3000, 15) && near_(p[1].at - p[0].at - 100, 2000, 5) && near_(p[2].at - p[1].at - 100, 1500, 5) && p[0].duty == 256 && p[2].duty == 511 && near_(p[2].ms, 800, 3));
        check("each beep is reported with its step", ev.size() == 3 && ev[0].first == (0x10 | 2) && ev[1].first == (0x20 | 4) && ev[2].first == (0x30 | 1));
        // quick start
        UB.g.notes.clear(); t0 = UB.g.t; for (int i = 0; i < 3; i++) { write(UB, list(2, {{7 | GO, 3000, 0, 0}})); runTo(UB.g.t + 0.06 * S); } runTo(t0 + 6 * S); p = sounds(UA, t0); hear("GO only", p); ev = got(3);
        uint32_t at = p.size() ? (uint32_t)localUs(UA.g, t0 + p[0].at * 1000) + (uint32_t)A::clkOffset : 0;
        check("one beep, GO, after its wait", p.size() == 1 && near_(p[0].at, 3000, 15) && near_(p[0].ms, 800, 3) && p[0].duty == 511 && ev.size() == 1 && ev[0].first == (0x10 | 1));
        check("stamped within 0.1 ms of its first sound", ev.size() == 1 && std::abs((int32_t)(ev[0].second - at)) < 100);
        t0 = UB.g.t; write(UB, list(3, {{7 | GO, 0, 0, 0}})); runTo(t0 + 2 * S); p = sounds(UA, t0); check("no wait: GO at once", p.size() == 1 && p[0].at < 60);
        double mn = 1e9, mx = 0; int bad = 0; for (int i = 0; i < 40; i++) { t0 = UB.g.t; write(UB, list(10 + i, {{7 | GO | RND, 2000, 4000, 0}})); runTo(t0 + 5.5 * S); auto q = sounds(UA, t0); if (q.size() != 1) { bad++; continue; } mn = std::min(mn, q[0].at); mx = std::max(mx, q[0].at); }
        printf("  40 quick starts: GO after %.0f to %.0f ms\n", mn, mx); check("random 2 to 4 s: always inside, and spread over it", !bad && mn > 1995 && mx < 4060 && mn < 2300 && mx > 3700);
        t0 = UB.g.t; auto q1 = list(60, {{7 | GO, 2000, 0, 0}}); write(UB, q1); runTo(t0 + 1 * S); write(UB, cancel); double c = UB.g.t; runTo(c + 0.03 * S); write(UB, q1); runTo(c + 5 * S); check("cancelled: no GO, not even from a late copy", sounds(UA, t0).empty() && !A::ssPending && !bBusy(false));
        t0 = UB.g.t; write(UB, start(500, 500, 500, 500, 61)); runTo(t0 + 0.2 * S); write(UB, list(62, {{7 | GO, 1000, 0, 0}})); runTo(t0 + 5 * S); p = sounds(UA, t0); check("one kind of start replaces the other", p.size() == 1 && p[0].duty == 511);
        // a start nobody has thought of yet
        t0 = UB.g.t; UB.g.notes.clear(); write(UB, list(63, {{OWN, 500, 0, own(1500, 60, 2, 0)}, {6, 400, 0, 0}, {OWN | GO, 700, 0, own(3000, 400, 1, 2)}})); runTo(t0 + 5 * S); p = sounds(UA, t0); hear("sounds of the app's own", p); ev = got(3);
        check("any sounds, loudness and waits the app likes", p.size() == 4 && p[0].hz == 1500 && p[0].duty == 102 && near_(p[2].at - p[1].at - 60, 400, 5) && p[3].hz == 3000 && p[3].duty == 511 && near_(p[3].at - p[2].at - 100, 700, 5) && near_(p[3].ms, 400, 3) && ev.size() == 3 && ev[0].first == 0x10 && ev[2].first == (0x30 | 1));
        check("the gate's saved sounds are untouched, and the pitch never changes mid-sound", A::evSound[7].hz == 2000 && UA.g.tunedLoud == 0);
      } else if (s == "mode2-bad") {
        std::vector<std::pair<const char*, std::vector<uint8_t>>> bad = {
          {"no steps", list(1, {})}, {"more steps than it holds", list(2, {})}, {"no GO", list(3, {{8, 100, 0, 0}})}, {"GO before the end", list(4, {{7 | GO, 100, 0, 0}, {6, 100, 0, 0}})}, {"two GOs", list(5, {{7 | GO, 100, 0, 0}, {7 | GO, 100, 0, 0}})},
          {"a sound this gate does not have", list(6, {{9, 100, 0, 0}, {7 | GO, 100, 0, 0}})}, {"a pitch out of range", list(7, {{OWN | GO, 100, 0, own(9, 100, 1, 2)}})}, {"cut short in a wait", list(8, {{8, 100, 0, 0}, {7 | GO, 100, 0, 0}})}, {"cut short in a sound", list(9, {{OWN | GO, 100, 0, own(2000, 100, 1, 2)}})}};
        bad[1].second[8] = 200; bad[7].second.pop_back(); bad[8].second.pop_back();
        for (auto& x : bad) { t0 = UB.g.t; UB.g.notes.clear(); write(UB, x.second); runTo(t0 + 1 * S); check(x.first, sounds(UA, t0).empty() && !A::ssPending && got(3).empty()); }
        t0 = UB.g.t; write(UB, list(20, {{6, 1000, 0, 0}, {7 | GO, 1000, 0, 0}})); runTo(t0 + 0.3 * S); write(UB, bad[5].second); runTo(t0 + 5 * S); check("a bad one does not disturb a good one", sounds(UA, t0).size() == 2);
      } else {                          // longer than an a3 gate passes on: both gates on this build
        std::vector<St> v; for (int i = 0; i < 10; i++) v.push_back({6 | RND, 200, 200, 0}); v.push_back({7 | GO | RND, 300, 300, 0}); auto f = list(1, v); printf("  %d bytes\n", (int)f.size());
        write(UB, f); runTo(t0 + 8 * S); check("eleven beeps with random waits, through the other gate", f.size() == 64 && sounds(UA, t0).size() == 11);
        for (int k = 0; k < 2; k++) { Unit& u = k ? UB : UA; if (k) disconnect(UA); connect(u); runTo(u.g.t + 2 * S); write(u, {0x38, 0}); runTo(u.g.t + 0.1 * S); t0 = u.g.t; write(u, list(30 + k, {{7 | GO, 2000, 0, 0}})); runTo(t0 + 1 * S); disconnect(u); runTo(t0 + 5 * S);
          check(k ? "phone leaves the other gate in a quick start: no GO" : "phone leaves the start gate in a quick start: no GO", sounds(UA, t0).empty() && !A::ssPending); }
      }
    } else if (s == "mode2-sounds") {
      auto val = [](uint32_t hz, uint32_t ms, uint32_t n) { return hz | (ms << 12) | (n << 22); }; auto bytes = [](std::vector<uint32_t> v) { std::vector<uint8_t> o; for (uint32_t x : v) for (int i = 0; i < 4; i++) o.push_back((uint8_t)(x >> (8 * i))); return o; };
      write(UB, {0x39, 1, 7}); runTo(UB.g.t + 0.6 * S); bool ninth = false; for (auto& x : UB.g.notes) if (x.d[0] == 0x22 && x.d[2] == 1 && x.d.size() == 16 && x.d[11] == 8) ninth = true; check("the ninth sound is reported", ninth);
      write(UB, setSnd(1, 8, 1500, 60, 2)); runTo(UB.g.t + 0.3 * S); check("set and saved apart from the first eight", A::soundPack(A::evSound[8]) == val(1500, 60, 2) && UA.g.nvs["eqx/snd"].size() == 32 && UA.g.nvs["eqx/snd2"].size() == 4);
      t0 = UB.g.t; auto v = setSnd(1, 0, 1500, 200, 2); write(UB, {0x39, 1, 24, v[5], v[6], v[7], v[8]}); runTo(t0 + 1 * S); check("and can be tried", sounds(UA, t0).size() == 2);
      // what b12 left behind
      auto old = [&](uint32_t go) { return bytes({val(2000, 60, 1), val(1000, 30, 5), val(2000, 300, 1), val(2000, 120, 2), val(2000, 400, 1), val(2000, 150, 3), val(2000, 100, 1), go}); };
      power(UA); UC.g.nvs["eqx/snd"] = old(val(2000, 300, 1)); UC.g.pin[32] = 1; boot(UC, c, "A again", 1, UB.g.t, 0, 3);
      check("sounds set on b12 are kept, and its default go becomes the new one", C::soundPack(C::evSound[1]) == val(1000, 30, 5) && C::evSound[7].ms == 800 && C::soundPack(C::evSound[8]) == val(2000, 100, 1));
      UC.g.nvs["eqx/snd"] = old(val(3000, 500, 2)); C::extParamsLoad(); check("a go someone chose stays", C::soundPack(C::evSound[7]) == val(3000, 500, 2));
      C::evSound[7] = {2000, 300, 1}; C::soundsSave(); C::extParamsLoad(); check("and 300 ms chosen on this build stays too", C::evSound[7].ms == 300);
    } else {                            // gate-run: what the phone is told about button runs
      // button 1, once the gate has had time to decide that a silent partner is an a3
      runTo(UB.g.t + 8 * S); tapB1(UA); runTo(UA.g.t + 1 * S); auto r = got(5); check("button 1: armed", r.size() == 1 && r[0].first == 1 && A::saState == A::SA_ARMED);
      double go = UA.g.t; UA.g.dist = breaks({go}, 0.05 * S); UB.g.dist = breaks({go + 1 * S}, 0.05 * S); runTo(go + 3 * S); check("a finished run adds nothing", A::saState == A::SA_RESULT && got(5).size() == 1);
      UB.g.notes.clear(); tapB1(UA); runTo(UA.g.t + 1 * S); check("nor does clearing the result", A::saState == A::SA_READY && got(5).empty() && count(UB, 4) >= 1);
      tapB1(UA); runTo(UA.g.t + 1 * S); tapB1(UA); runTo(UA.g.t + 1 * S); r = got(5); check("armed, then cancelled", r.size() == 2 && r[0].first == 1 && r[1].first == 0);
      // button 2
      UB.g.notes.clear(); UA.g.pin[4] = 0; runTo(UA.g.t + 0.8 * S); check("holding button 2 says nothing yet", got(5).empty()); UA.g.pin[4] = 1; runTo(UA.g.t + 1 * S); r = got(5);
      check("released: the exact go of the display's clock", r.size() == 1 && r[0].first == 2 && r[0].second == A::saGoUs); runTo(UA.g.t + 31 * S); r = got(5); check("nobody runs: stopped", r.size() == 2 && r[1].first == 0);
      // a run the phone armed is not the gate's own
      UB.g.notes.clear(); runTo(UA.g.t + 3 * S); write(UB, {0x37, 0xFF, 1}); go = UA.g.t + 1 * S; UA.g.dist = breaks({go}, 0.05 * S); UB.g.dist = breaks({go + 1 * S}, 0.05 * S); runTo(go + 3 * S); write(UB, {0x37, 0xFF, 0}); runTo(UA.g.t + 1 * S); check("nothing about a run the phone armed", got(5).empty());
    }
  } else if (s == "beeps-signal") {    // start signal with other sounds; and nothing is taken mid-run
    pair(3); connect(UA); runTo(6 * S); write(UA, {0x30, 2, 0x24,0,0,0,0,1, 1, 0x24,0,0,0,0,2, 2}); write(UA, {0x38, 0}); runTo(UA.g.t + 3 * S);
    write(UA, setSnd(1, 6, 1200, 200, 3)); write(UA, setSnd(1, 7, 3500, 500, 2)); runTo(UA.g.t + 0.3 * S);
    double t0 = UA.g.t; UA.g.notes.clear(); write(UA, {0x3A, 1, 0xDC, 0x05, 0xDC, 0x05}); runTo(t0 + 5 * S); auto p = sounds(UA, t0); hear("set, go", p);
    check("three set beeps, the full 1.5 s pause after the last, then two go", p.size() == 5 && p[2].hz == 1200 && p[3].hz == 3500 && p[3].duty == 511 && near_(p[3].at - p[2].at - 200, 1500, 5) && near_(p[4].ms, 500, 3));
    uint32_t go = 0; double at = 0; int n = 0; for (auto& x : UA.g.notes) if (x.d[0] == 3 && (x.d[6] & 1)) { n++; go = x.d[2] | x.d[3] << 8 | x.d[4] << 16 | (uint32_t)x.d[5] << 24; }
    at = localUs(UA.g, t0 + p[3].at * 1000) + (uint32_t)A::clkOffset; printf("  go stamped %.3f ms from its first sound\n", (int32_t)(go - (uint32_t)at) / 1000.0);
    check("go is stamped once, within 0.1 ms of its first sound", n == 1 && std::fabs((int32_t)(go - (uint32_t)at) / 1000.0) < 0.1); check("the pitch never changes while a sound is playing", UA.g.tunedLoud == 0);
    t0 = UA.g.t; write(UA, {0x3A, 1, 0xDC, 0x05, 0xDC, 0x05}); runTo(t0 + 0.3 * S); write(UA, {0x3A, 1, 0, 0, 0, 0}); double cx = UA.g.t; runTo(t0 + 4 * S); p = sounds(UA, cx + 0.02 * S); check("cancel during the set beeps stops them and the go", p.empty() && UA.g.toneHz == 0);
    write(UA, {0x38, 1}); runTo(UA.g.t + 0.5 * S); auto nv = UA.g.nvs; t0 = UA.g.t; write(UA, setSnd(1, 1, 1100, 700, 1)); auto v = setSnd(1, 1, 1100, 700, 1); write(UA, {0x39, 1, 17, v[5], v[6], v[7], v[8]}); runTo(UA.g.t + 0.5 * S);
    check("mid-run a change and a test are both refused: no sound, no flash write", A::evSound[1].hz == 2000 && UA.g.nvs == nv && sounds(UA, t0).empty());
    write(UA, {0x38, 0}); runTo(UA.g.t + 0.5 * S); write(UA, {0x36, 1, 1, 0x16, 0, 0, 0, 0, 0}); runTo(UA.g.t + 0.2 * S); check("0 puts one sound back to its default", A::evSound[6].hz == 2000 && A::evSound[6].n == 1 && A::evSound[7].hz == 3500);
  } else if (s == "test-battery") {
    pair(2); runTo(6 * S); expect("a board still set to rev 2 says so", say(UA, "BATT"), "HWREV 3");
    UC.g.battPinMv = 1950; boot(UC, c, "C", 3, UA.g.t, 0, 3); runTo(UC.g.t + 1 * S);
    expect("reads twice the pin voltage", say(UC, "BATT"), "cell_mv=3900");
    expect("a meter reading 10% away is refused", say(UC, "BATTCAL 4300"), "FAIL");
    check("and nothing was saved", !UC.g.nvs.count("hw/bcal"));
    expect("a sensible one is saved", say(UC, "BATTCAL 4000"), "PASS");
    expect("and used", say(UC, "BATT"), "cell_mv=4000");
    runTo(UC.g.t + 6 * S); check("and used for the battery the app sees", C::battMv >= 3998 && C::battMv <= 4001);
    cur = &UC.g; C::battCal = 1; C::hwRevLoad(); check("and survives a restart", C::battCal > 1.02f && C::hwRev == 3);
    C::paramsRestoreDefaults(); C::hwRevLoad(); check("and survives Restore defaults", C::battCal > 1.02f);
    say(UC, "BATTCAL 0"); expect("BATTCAL 0 clears it", say(UC, "BATT"), "cell_mv=3900");
    UC.g.battPinMv = 20;   expect("sense wire off", say(UC, "BATT"), "FAIL: no cell voltage");
    UC.g.battPinMv = 2500; expect("5 V on the sense pin", say(UC, "BATT"), "FAIL: too high");
    UC.g.battPinMv = 1500; expect("flat cell", say(UC, "BATT"), "FAIL: cell flat");
  } else if (s == "battery-curve") {   // the run-down of two gates (minute, mV), against time left
    bool up = true; for (int mv = 3001; mv <= 4400; mv++) if (A::battPercentFromMv(mv) < A::battPercentFromMv(mv - 1)) up = false;
    check("never falls as the voltage rises", up); check("0 at 3.30 V and below", !A::battPercentFromMv(3300) && !A::battPercentFromMv(0));
    check("100 from 4.05 V up, not before", A::battPercentFromMv(4050) == 100 && A::battPercentFromMv(4200) == 100 && A::battPercentFromMv(4049) < 100);
    std::vector<std::pair<int,int>> g1{{0,4090},{10,4050},{27,4030},{53,4010},{68,3990},{103,3970},{106,3950},{120,3930},{128,3910},{164,3875},{185,3841},{192,3825},{216,3776},{226,3761},{237,3715},{242,3617},{247,3530},{249,3440},{251,3320},{256,3300}},
      g2{{0,4110},{4,4070},{27,4050},{41,4030},{53,4010},{68,3990},{103,3950},{120,3930},{128,3910},{164,3875},{185,3841},{192,3825},{216,3776},{226,3730},{227,3715},{237,3530},{238,3500},{242,3320},{247,3320}};
    double worst = 0; for (auto* g : {&g1, &g2}) { double T = g == &g1 ? 257 : 249; for (auto& p : *g) worst = std::max(worst, std::fabs(A::battPercentFromMv(p.second) - 100 * (T - p.first) / T)); }
    printf("  furthest from an even fall: %.1f points\n", worst); check("within 11 points of an even fall, all the way down, on both gates", worst <= 11);
  } else if (s == "battery-low") {     // on below 3.70 V, off from 3.80 V (the pin sees half)
    pair(3); auto at = [&](int cell) { UA.g.battPinMv = cell / 2; runTo(UA.g.t + 90 * S); return A::battLow; };
    check("3.71 V: no warning", !at(3710)); UA.g.tones.clear(); check("3.69 V: low", at(3690)); check("and it beeps", !UA.g.tones.empty());
    check("3.79 V: still low", at(3790)); check("3.81 V: clear", !at(3810)); check("3.71 V again: still clear", !at(3710));
  } else if (s == "battery-run") {     // the cell falls below 3.70 V during a run: silent until it is over, the time untouched
    pair(3); runTo(20 * S); UA.g.battPinMv = UB.g.battPinMv = 1855; runTo(110 * S); check("just above the warning", !A::battLow && !B::battLow);
    tapB1(UA); runTo(UA.g.t + 1 * S); double go = UA.g.t + 1 * S, fin = go + 20 * S; UA.g.battPinMv = UB.g.battPinMv = 1700;
    UA.g.dist = breaks({go}, 0.05 * S); UB.g.dist = breaks({fin}, 0.05 * S); int r = 0; runTo(fin, [&] { if (A::battLow || B::battLow) r++; });
    check("no warning and no sound during the run", !r && sounds(UA, go).empty() && sounds(UB, go).empty());
    runTo(fin + 0.5 * S); check("the time is right (20.000 s within 7 ms)", A::saState == A::SA_RESULT && abs((int)A::saSplitMs - 20000) <= 7);
    runTo(fin + 40 * S); int low = 0, end = 0; for (auto& x : sounds(UA, fin)) (near_(x.ms, 150, 3) ? low : end)++;
    hear("after the finish", sounds(UA, fin)); check("then both the finish beep and the warning, whole", end == 2 && low == 3 && A::battLow);
  } else if (s == "beeps-b2-after-app") { // the gate showed the app's run; the next one is started with button 2
    pair(3); connect(UA); runTo(6 * S); write(UA, {0x30, 2, 0x24,0,0,0,0,1, 1, 0x24,0,0,0,0,2, 2}); write(UA, {0x38, 0}); runTo(UA.g.t + 3 * S);
    write(UA, {0x38, 1}); write(UA, {0x37, 0xFF, 1}); runTo(UA.g.t + 1 * S); double go = UA.g.t + 0.5 * S; UA.g.dist = breaks({go}, 0.05 * S); UB.g.dist = breaks({go + 1 * S}, 0.05 * S);
    runTo(go + 1.5 * S); check("both displays mirrored the app's run", A::saMirror && A::saState == A::SA_RESULT && B::saState == B::SA_RESULT); write(UA, {0x38, 0}); runTo(UA.g.t + 6 * S); check("and went back to ready", A::saState == A::SA_READY && B::saState == B::SA_READY);
    double t0 = UA.g.t; UB.g.pin[4] = 0; runTo(t0 + 1 * S); auto p = sounds(UB, t0); hear("button 2 held", p); check("ready to release still beeps", B::saState == B::SA_M2_HOLD && one(p, 80, 102)); UB.g.pin[4] = 1; runTo(UA.g.t + 0.5 * S);
    check("and the release still sounds", sounds(UB, t0).size() == 2 && sounds(UB, t0)[1].duty == 511);
  } else if (s.rfind("off-mid-run-", 0) == 0) { // the OTHER gate loses power between start and finish, and comes back
    int n = s.back() - '0'; bool master = n == 2 || n == 4, m2 = n > 2; Unit &host = master ? UB : UA, &other = master ? UA : UB;   // UA has the lower MAC: it keeps the time
    #define H(x) (master ? (int)B::x : (int)A::x)
    pair(3); runTo(60 * S); if (m2) { host.g.pin[4] = 0; runTo(host.g.t + 0.6 * S); host.g.pin[4] = 1; } else tapB1(host); double from = host.g.t; runTo(host.g.t + 1 * S);
    double go = host.g.t + 0.2 * S; host.g.dist = breaks({go}, 0.05 * S); runTo(go + 0.5 * S); check("running", H(saState) == (m2 ? A::SA_M2_RUN2 : A::SA_RUNNING));
    double up = host.g.t; power(other); boot(UC, c, "back", master ? 1 : 2, up, 0, 3); double sync = 0;
    double fin = up + 8 * S; UC.g.dist = breaks({fin}, 0.05 * S); runTo(fin + 0.5 * S, [&] { if (!sync && C::timeSynced) sync = UC.g.t - up; });
    double want = (fin - (m2 ? from : go)) / 1000; printf("  state %d, shows %d ms, really %.0f ms\n", H(saState), H(saSplitMs), want);
    if (H(saState) == A::SA_RESULT) check("the time shown is right, within 10 ms", std::fabs(H(saSplitMs) - want) <= 10);
    else check("no time is shown, and none is listed", H(saState) == A::SA_TIMEOUT && H(recentCount) == 0);
    runTo(fin + 20 * S); check("afterwards the pair is ready again", H(saState) == A::SA_READY || H(saState) == A::SA_RESULT);
    // the same with a stamp from before the clock agreed, and with a clock past 36 minutes
    cur = &host.g; for (uint32_t from : {600000000u, 2400000000u}) { int k = H(recentCount);
      if (master) { B::saMirror = false; B::saState = B::SA_RUNNING; B::saStartLocal = true; B::saStartUs = from; B::saTimeoutAtMs = millis() + 30000; B::saOnEvent(1, false, 5000000u); }
      else { A::saMirror = false; A::saState = A::SA_RUNNING; A::saStartLocal = true; A::saStartUs = from; A::saTimeoutAtMs = millis() + 30000; A::saOnEvent(1, false, 5000000u); }
      printf("  a finish from a restarted clock: state %d, shows %d ms\n", H(saState), H(saSplitMs)); check("is not a result", H(saState) != A::SA_RESULT && H(recentCount) == k); }
    #undef H
  } else if (s == "test-luna") {       // each wiring fault gives its own message
    pair(3); runTo(6 * S); UA.g.lunaAlive = false; runTo(9 * S);
    expect("no power or no pin 3 wire", say(UA, "LUNA"), "FAIL: no data at all");
    UA.g.lunaAlive = true; UA.g.lunaNext = UA.g.t; UA.g.lunaGarbled = true; runTo(12 * S);
    expect("bytes that are not frames", say(UA, "LUNA"), "FAIL: bytes but no valid frames");
    UC.g.lunaDeaf = UC.g.lunaResetTo100 = true; boot(UC, c, "C", 3, UA.g.t, 0, 3); bool sawIt = false;
    for (int i = 0; i < 12; i++) { runTo(UC.g.t + 1 * S); sawIt |= has(say(UC, "LUNA"), "The wire on LUNA1 pin 2"); }
    check("a sensor that never hears a command (pin 2 wire)", sawIt);
  } else if (s == "test-parts") {
    pair(3); runTo(6 * S);
    UA.g.serialOut.clear(); std::string o = say(UA, "BTN", 1);
    UA.g.pin[4] = 0; runTo(UA.g.t + 0.2 * S); UA.g.pin[4] = 1; runTo(UA.g.t + 0.3 * S);
    check("one button is not a pass", !has(UA.g.serialOut, "BTN PASS"));
    tapB1(UA, 0.2); runTo(UA.g.t + 0.3 * S); expect("both buttons are", UA.g.serialOut, "BTN PASS");
    A::saState = A::SA_READY; UA.g.pin[4] = 0; o = say(UA, "BTN", 16); UA.g.pin[4] = 1;
    expect("a stuck button is named", o, "B2 stuck down"); expect("a dead one too", o, "B1 never read");
    A::saState = A::SA_READY; runTo(UA.g.t + 1 * S);
    expect("the display lights up", say(UA, "OLED"), "Every pixel is lit"); int r = UA.g.renders; A::saState = A::SA_READY; A::lastRender[0] = 0;   /* a redraw is due */
    runTo(UA.g.t + 2 * S); check("and stays lit for the test", UA.g.renders == r);
    runTo(UA.g.t + 2 * S); check("then goes back to normal", UA.g.renders > r);
    UA.g.oledAddr = 0x3D; expect("a display on the other address", say(UA, "OLED"), "set to 0x3D");
    UA.g.hasOled = false; expect("no display", say(UA, "OLED"), "FAIL: nothing answers");
#endif
  } else if (s.rfind("third-gate", 0) == 0) {      // a spare gate on the same set is switched on mid-session
    boot(UA, a, "A", 1, 0, 12); boot(UB, b, "B", 9, 0.35 * S, -9); connect(UA); runTo(8 * S);
    write(UA, {0x30, 2, 0x24,0,0,0,0,1, 1, 0x24,0,0,0,0,9, 2});       // both on 5 s heartbeats, as in a session
    // Its MAC lies between theirs. Until it hears the master it thinks IT is the master,
    // and once it has heard the follower it answers the follower's clock pings.
    const double when[] = {0.26, 3.12, 7.02, 10.14};      // four of the moments at which a3 believed it
    double worst = 0, last = 0; boot(UC, c, "spare", 5, (20 + when[s.back() - '1']) * S, 5);
    runTo(60 * S, [&] { double now = std::min(UA.g.t, UB.g.t); if (now - last < 5000) return; last = now; worst = std::max(worst, std::fabs(clockErrMs(now))); });
    printf("  clock error between the two gates in use: worst %.2f ms\n", worst);
    check("a spare gate switching on never disturbs the clock of the pair in use", worst <= 2.0);
  } else if (s == "gate-swap") {       // not in the list, it FAILS on every build (docs/QUESTIONS.md): the
    boot(UA, a, "A", 1, 0, 12); boot(UB, b, "B", 2, 0.35 * S, -9); runTo(20 * S); power(UA);   // time master is swapped for
    boot(UC, c, "other", 5, 25 * S, 5); runTo(90 * S);                                          // another gate, partner left on
    double now = std::min(UB.g.t, UC.g.t); printf("  65 s later: kept gate synced=%d, new gate synced=%d, clocks differ by %.1f s\n", (int)B::timeSynced, (int)C::timeSynced, (int32_t)(SHARED(C, UC) - SHARED(B, UB)) / 1e6);
    check("a pair with one gate swapped shares a clock", B::timeSynced && C::timeSynced && std::fabs((int32_t)(SHARED(C, UC) - SHARED(B, UB)) / 1000.0) < 2);
  } else if (s == "settings") {        // a3's saved settings load unchanged, byte for byte
    A::params.thresholdCm = 0; UA.g.nvs["gate/params"] = {
      0x01,0x00,0x51,0x45, 0x02,0x00, 0,0, 0x98,0x3A,0,0, 0xFA,0,0,0, 0x30,0x75,0,0, 0x02,0x02,0,0 };
    { uint16_t k = A::crc16(UA.g.nvs["gate/params"].data(), 24); UA.g.nvs["gate/params"][6] = k & 0xFF; UA.g.nvs["gate/params"][7] = k >> 8; }
    auto before = UA.g.nvs; boot(UA, a, "A", 1, 0, 0); runTo(3 * S);
    check("2.5 m and Set 2, saved by a3, are kept", A::params.thresholdCm == 250 && A::bootedSetNumber == 2 && A::espnowChannel == 6);
    check("and starting up writes nothing to storage", UA.g.nvs == before);
  } else if (s == "sets") {            // set numbers above 3 (docs/MORE-SETS.md)
    pair(); connect(UA); runTo(6 * S);
    auto ask = [&](int n) { write(UA, {0x36, 0xFF, 1, 9, 0, (uint8_t)n, (uint8_t)(n >> 8), 0, 0}); runTo(UA.g.t + 0.5 * S); };
    check("a gate starts on Set 1", A::params.setNumber == 1 && B::params.setNumber == 1);
    for (int n : {4, 8}) { ask(n); check("a Set 4 or Set 8 command is saved by both gates", A::params.setNumber == n && B::params.setNumber == n); }
    for (int n : {0, SET_MAX + 1, 257, 260}) { ask(n); check("a set number it does not have is refused, not turned into another", A::params.setNumber == 8 && B::params.setNumber == 8); }
    check("nothing moves until the restart", A::bootedSetNumber == 1 && A::espnowChannel == 1);
    boot(UC, c, "A restarted", 9, UA.g.t, 5); check("no saved number: Set 1", C::bootedSetNumber == 1);
    UC.g.nvs = UA.g.nvs; UC.g.notes.clear(); cur = &UC.g; C::setup(); connect(UC); runTo(UC.g.t + 3 * S);
    check("after a restart it is on Set 8, which shares channel 6", C::bootedSetNumber == 8 && C::espnowChannel == 6);
    const uint8_t want[] = {1, 6, 11, 1, 6, 11, 1, 6}; bool ok = true; for (int i = 0; i < 8; i++) ok &= A::setToChannel(i + 1) == want[i];
    check("Sets 1-3 keep channels 1, 6, 11; 4-8 take turns on them", ok);
    int hb = count(UC, 0x20, [](auto& f) { return f.size() == 9 && f[7] == 8 && f[8] == SET_MAX; });
    check("its heartbeat carries the whole number and the highest it accepts", hb > 0 && hb == count(UC, 0x20, [](auto& f) { return f[6] == 9; }));
    check("a set-1 pair next to it still counts two gates", (cur = &UA.g, A::otherGateCount(millis())) == 1);
  } else if (s == "wire") {            // the app and an a3 partner must not be able to tell
    pair(); connect(UA); runTo(8 * S); write(UA, {0x30, 2, 0x24,0,0,0,0,1, 1, 0x24,0,0,0,0,2, 2}); runTo(UA.g.t + S);
    write(UA, {0x35, 0xFF}); runTo(UA.g.t + 0.2 * S); write(UA, {0x34, 1, 2, 3, 4}); runTo(UA.g.t + S); write(UA, {0x37, 0xFF, 1}); runTo(UA.g.t + S);
    UA.g.dist = breaks({UA.g.t + S}, 0.05 * S); UB.g.dist = breaks({UA.g.t + 3 * S}, 0.05 * S); runTo(UA.g.t + 5 * S);
    std::map<int, int> len; bool same = true; for (auto& x : UA.g.notes) { int t = x.d[0]; if (len.count(t) && len[t] != (int)x.d.size()) same = false; len[t] = (int)x.d.size(); }
    std::map<int, int> a3 = {{0x01, 7}, {0x02, 7}, {0x20, 9}, {0x40, 9}, {0x41, 8}};   // a5: one byte added to the heartbeat
    for (auto& k : len) printf("  type 0x%02X, %d bytes\n", k.first, k.second);
    check("a3's message types and lengths, plus the heartbeat's highest-set byte", same && len == a3);
    int fw = 0; for (auto& x : UA.g.notes) if (x.d[0] == 0x41) fw = x.d[6]; check("and a3's version number, 3", fw == 3);
  } else if (s == "ps-off-echo-lost") {   // the sensor leaves power saving at its 100 Hz default and its reply is not understood
    pair(); connect(UA); runTo(6 * S); write(UA, {0x38, 0}); runTo(40 * S); check("starts at 10 Hz", UA.g.lunaLow);
    UA.g.lunaDropPsOffEcho = true; write(UA, {0x38, 1}); runTo(UA.g.t + 2 * S);
    check("the sensor is at 250 Hz 2 s after ARM all the same", !UA.g.lunaLow && !UA.g.lunaResetTo100 && !A::lunaWaking);
  } else if (s == "ps-off-missed") {   // it never hears the first "power saving off", but does hear "250 Hz"
    pair(); connect(UA); runTo(6 * S); write(UA, {0x38, 0}); runTo(40 * S); check("starts at 10 Hz", UA.g.lunaLow);
    UA.g.lunaMissPsOff = true; write(UA, {0x38, 1}); runTo(UA.g.t + 2 * S);
    check("the sensor is at 250 Hz 2 s after ARM all the same", !UA.g.lunaLow && !A::lunaWaking);
  } else if (s == "legacy-partner") {  // only with EQ_PARTNER=an a3 or a4 sketch, so not in the list
    pair(); connect(UA); runTo(6 * S); write(UA, {0x38, 0}); int slow = 0;
    runTo(90 * S, [&] { if (UA.g.lunaLow || UB.g.lunaLow) slow++; });
    check("beside a gate-g1 partner, an idle gate-g2 never slows its sensor", slow == 0);
    write(UA, {0x38, 1}); runTo(UA.g.t + 0.5 * S); check("and arming still works", A::appArmed);
    write(UA, {0x38, 0}); runTo(UA.g.t + 1 * S); A::saState = A::SA_READY; tapB1(UA); check("and B1 arms at once beside it", A::saState == A::SA_ARMED);
  } else if (s == "splits") {          // not a test: one setup, many runs, for scripts/sim-splits.mjs
    auto env = [](const char* k, double d) { const char* v = getenv(k); return v && *v ? atof(v) : d; };
    auto txt = [](const char* k, const char* d) { const char* v = getenv(k); return std::string(v ? v : d); };
    std::string disp = txt("DISPLAY_ON", "SF"), master = txt("MASTER", "S"), phone = txt("PHONE", "S"), b1 = txt("B1", "S");
    rngState = 2463534242u ^ (uint32_t)(env("SEED", 1) * 2654435761u); for (int i = 0; i < 20; i++) rnd();
    // UA always has the lower MAC, so UA is the time master
    Unit& st = master == "S" ? UA : UB; Unit& fi = master == "S" ? UB : UA; int startId = 1;
    st.g.hasOled = disp.find('S') != std::string::npos; fi.g.hasOled = disp.find('F') != std::string::npos;
    double xtal = env("XTAL_PPM", 10), lp = env("LUNA_PPM", 3000);
    for (Unit* u : {&UA, &UB}) { u->g.lunaPpm = (rnd01() * 2 - 1) * lp; u->g.loopCostUs = env("LOOP_US", 80); u->g.i2cGapUs = env("I2C_GAP_US", 40); u->g.drawUs = env("DRAW_US", 1000);
      u->g.radioUs = env("RADIO_US", 60); u->g.notifyUs = env("NOTIFY_US", 60); u->g.radioLateP = env("LATE_P", 0); u->g.radioLateUs = env("LATE_US", 0); u->g.loss = env("LOSS", 0);
      if (env("LUNA_100", 0)) u->g.lunaDeaf = u->g.lunaResetTo100 = true; }
    boot(UA, a, "A", 1, 0, (rnd01() * 2 - 1) * xtal); boot(UB, b, "B", 2, rnd01() * 0.9 * S, (rnd01() * 2 - 1) * xtal);
    UA.g.lunaNext += rnd01() * 4000; UB.g.lunaNext += rnd01() * 4000;
    Unit& br = phone == "F" ? fi : st; if (phone != "-") connect(br);
    runTo(15 * S + rnd01() * S);
    if (phone != "-") { uint8_t ia = master == "S" ? startId : 2, ib = master == "S" ? 2 : startId; for (int k = 0; k < 6; k++) { write(br, {0x30, 2, 0x24,0,0,0,0,1, ia, 0x24,0,0,0,0,2, ib}); runTo(UA.g.t + 0.4 * S); } }   // repeated: the app checks, and asks again
    int n = (int)env("RUNS", 40); double len = env("RUN_S", 1.7), gap = env("GAP_S", 4);
    double t0 = -1, t1 = -1; auto beam = [&](double& at) { return [&at, S = S](double t) { return at >= 0 && t >= at && t < at + 0.05 * S ? 80 : 0; }; };
    st.g.dist = beam(t0); fi.g.dist = beam(t1);
    Unit& bu = b1 == "F" ? fi : st; bool buA = &bu == &UA;
    printf("E"); int got = 0;
    for (int i = 0; i < n; i++) {
      double now = std::max(UA.g.t, UB.g.t);
      if (phone != "-") { write(br, {0x37, 0xFF, 0}); runTo(now + 0.05 * S); write(br, {0x37, 0xFF, 1}); }
      else { if ((buA ? (int)A::saState : (int)B::saState) != (int)A::SA_READY) { tapB1(bu); runTo(UA.g.t + 0.8 * S); } tapB1(bu); }
      double s0 = std::max(UA.g.t, UB.g.t) + (0.8 + rnd01()) * S, s1 = s0 + len * S * (0.9 + 0.2 * rnd01());
      t0 = s0; t1 = s1; runTo(s1 + 0.3 * S);
      double ms = NAN;
      if (phone != "-") { uint32_t u[3] = {0, 0, 0}; bool ok[3] = {false, false, false};
        for (auto& f : br.g.notes) if (f.d[0] == 1 && f.t >= s0 && f.d[1] <= 2 && !ok[f.d[1]]) { ok[f.d[1]] = true; u[f.d[1]] = f.d[2] | f.d[3] << 8 | f.d[4] << 16 | (uint32_t)f.d[5] << 24; }
        if (ok[1] && ok[2]) ms = (int32_t)(u[2] - u[1]) / 1000.0; br.g.notes.clear(); }
      else if (buA ? A::saState == A::SA_RESULT : B::saState == B::SA_RESULT) ms = buA ? A::saSplitMs : B::saSplitMs;
      if (!std::isnan(ms)) { printf(" %.2f", ms - (s1 - s0) / 1000.0); got++; }
      runTo(UA.g.t + gap * S * (0.5 + rnd01()));
    }
    printf("\n"); return got == n ? 0 : 1;
#ifndef G1
  } else if (s == "upd-good") {        // the whole thing, with the other gate there
    UA.g.flash.half[0] = OLD; pair(3); connect(UA); wait(12);
    St r = ask(UA, {6}); check("asked: idle, no last update, nothing to go back to", r.state == 0 && r.result == 0 && !(r.flags & 1)); printf("  says it runs \"%s\"\n", r.name.c_str());
    check("its GATE_INFO says it can be updated", count(UA, 0x22, [](auto& f) { return (f[10] & 0x0C) == 4; }) > 0);
    r = ask(UA, sign(beginFor(NEW))); check("a signed version is accepted, from byte 0", r.state == 1 && r.at == 0 && r.size == NEW.size());
    check("the other gate and the app hear this sensor is not ready", count(UA, 0x22, [](auto& f) { return (f[10] & 8) && (f[8] & 0x80); }) > 0);
    check("the display says so", shows(UA, "UPDATING") && shows(UA, "Keep this gate on"));
    write(UA, {0x38, 1}); write(UA, {0x37, 1, 1}); wait(0.2); check("a run cannot be armed on it from the phone", !A::appArmed && A::saState == A::SA_READY);
    write(UA, {0x3A, 0xFF, 1, 0, 1, 0}); wait(0.2); check("nor a start", !A::ssPending);
    UA.g.pin[32] = 0; wait(0.1); UA.g.pin[32] = 1; wait(0.3); check("nor with button 1", A::saState == A::SA_READY);
    UB.g.pin[32] = 0; wait(0.1); UB.g.pin[32] = 1; wait(4); check(B_WAITS, B_STARTING);
    UB.g.pin[32] = 0; wait(0.1); UB.g.pin[32] = 1; wait(0.3);
    bool all = sendImage(UA, NEW); check("all of it arrives", all);
    upd(UA, {3}); wait(3); check("it restarts by itself", UA.dead && !strcmp(UA.halt, "restart")); check("what is in flash is the file, and the old version is untouched", UA.g.flash.half[1] == NEW && UA.g.flash.half[0] == OLD);
    again(UA, UC, c, C::updHook, "A new"); connect(UC); wait(8);
    check("the new version is running, on trial", UC.g.flash.running == 1 && C::updState == C::US_TRIAL && shows(UC, "CHECKING"));
    UC.g.pin[32] = 0; wait(0.1); UC.g.pin[32] = 1; wait(0.5); check("on trial it times nothing", C::saState == C::SA_READY);
    wait(18); check("not accepted before 30 s", UC.g.flash.state[1] == 1); wait(8);
    r = told(UC); check("then it is, and says so", UC.g.flash.state[1] == 2 && r.state == 0 && r.result == 1 && (r.flags & 3) == 3 && UC.g.hungAt == 0);
    wait(3); UC.g.pin[32] = 0; wait(0.1); UC.g.pin[32] = 1; wait(1.5); check("and it times again", C::saState == C::SA_ARMED);
  } else if (s == "upd-refuse") {
    UA.g.flash.half[0] = OLD; pair(3); connect(UA); Bytes good = sign(beginFor(NEW));
    wait(3); St r = ask(UA, good, 0.3); check("battery not read yet: asks for confirmation", r.state == 0 && r.why == 3);
    wait(9); write(UA, {0x38, 1}); wait(0.3); r = ask(UA, good); check("armed from the phone: refused", r.state == 0 && r.why == 1); write(UA, {0x38, 0}); wait(1);
    UB.g.pin[32] = 0; wait(0.1); UB.g.pin[32] = 1; wait(1.5); check("  (the other gate is armed)", B::saState == B::SA_ARMED); 
#ifndef G1_B                            // a g1 never says it is armed, so nobody can know
    r = ask(UA, good); check("the other gate armed: refused", r.state == 0 && r.why == 1);
#endif
    UB.g.pin[32] = 0; wait(0.1); UB.g.pin[32] = 1; wait(1);
    Bytes x = good; x[100] ^= 1; r = ask(UA, x); check("one bit of the signature changed: refused", r.state == 0 && r.why == 8);
    x = good; x[20] ^= 1; r = ask(UA, x); check("one bit of the description changed: refused", r.state == 0 && r.why == 8);
    x = beginFor(NEW); r = ask(UA, x); check("not signed: refused", r.state == 0 && r.why == 8);
    x = beginFor(NEW); x[2 + 4] = 1; r = ask(UA, sign(x)); check("signed, for another board: refused", r.why == 6);
    x = beginFor(NEW); x[2 + 10] = 0x1F; r = ask(UA, sign(x)); check("signed, too big: refused", r.why == 7);
    x = good; x.pop_back(); r = ask(UA, x); check("cut short: refused", r.why == 5); r = ask(UA, {1}); check("one byte: refused", r.why == 5);
    upd(UA, {2, 0, 0, 0, 0, 1, 2, 3}); upd(UA, {2, 0}); upd(UA, {3}); upd(UA, {77, 1}); wait(0.3);
    check("after all that the spare half was never touched", UA.g.flash.half[1].empty() && UA.g.flash.writes == 0 && UA.g.flash.boot == 0);
    UA.g.battPinMv = 1880; wait(60); printf("  battery %d%%\n", A::battPct); r = ask(UA, sign(beginFor(NEW, true))); check("battery under 30%: refused, confirmed or not", A::battPct < 30 && r.why == 2);
  } else if (s == "upd-link") {        // a bad link
    oneGate(UA, a, "A"); connect(UA); wait(5); St r = ask(UA, sign(beginFor(NEW))); check("accepted", r.state == 1);
    bool all = sendImage(UA, NEW, 0.05, 20000); r = ask(UA, {6}); printf("  5%% of blocks lost; link dropped at %u of %u\n", r.at, r.size); check("still receiving", !all && r.state == 1 && r.at > 10000);
    disconnect(UA); wait(40); connect(UA); r = ask(UA, sign(beginFor(NEW))); check("40 s later it carries on where it was", r.state == 1 && r.at > 10000);
    upd(UA, {3}); wait(0.3); r = told(UA); check("finishing early is refused, and nothing is lost", r.state == 1 && r.why == 11);
    all = sendImage(UA, NEW, 0.05); check("the rest arrives", all); check("with no byte wrong", UA.g.flash.half[1] == NEW);
    r = ask(UA, {4}); check("cancelled: normal again, and half a version is not offered", r.state == 0 && r.why == 13 && !(r.flags & 1) && UA.g.flash.boot == 0);
    Bytes other = image(50000, 9); r = ask(UA, sign(beginFor(NEW))); sendImage(UA, NEW, 0, 9000); r = ask(UA, sign(beginFor(other))); check("another file starts from the beginning", r.state == 1 && r.at == 0 && r.size == 50000);
    sendImage(UA, other, 0, 9000); disconnect(UA); wait(118); check("a phone that left: still waiting at 118 s", A::updState == A::US_RECEIVING); wait(4); check("normal again after 2 minutes", A::updState == A::US_IDLE);
    wait(1); check("and the old version is still the one to start", UA.g.flash.boot == 0 && !UA.dead);
  } else if (s == "upd-damaged") {     // right length and order, wrong bytes; then a flash that fails
    oneGate(UA, a, "A"); connect(UA); wait(5); ask(UA, sign(beginFor(NEW))); Bytes bad = NEW; bad[20000] ^= 1; sendImage(UA, bad); St r = ask(UA, {3});
    check("one wrong bit: not used", r.state == 0 && r.why == 12 && UA.g.flash.boot == 0 && !UA.dead);
    Bytes junk(5000, 7); Bytes b0 = beginFor(junk); ask(UA, sign(b0)); sendImage(UA, junk); r = ask(UA, {3}); check("signed, but not a program: not used", r.state == 0 && r.why == 12 && UA.g.flash.boot == 0);
    UA.g.flash.fail = (int)UA.g.flash.writes + 3; ask(UA, sign(beginFor(NEW))); sendImage(UA, NEW); r = ask(UA, {6}); check("a flash write fails: stops, and says so", r.state == 0 && UA.g.flash.boot == 0 && !UA.dead);
    UA.g.flash.fail = 0; ask(UA, sign(beginFor(NEW))); sendImage(UA, NEW); upd(UA, {3}); wait(3); check("trying again works", UA.dead && UA.g.flash.boot == 1);
  } else if (s.rfind("upd-health", 0) == 0) {   // the new version is bad in one way
    int k = s.back() - '0'; cur = &UA.g; A::paramsSetDefaults(); A::params.thresholdCm = 180; A::paramsSave(); oneGate(UA, a, "A"); if (k == 2) { UA.g.lunaAlive = false; } install(UA); check("installed", UA.dead && UA.g.flash.boot == 1);
    if (k == 1 || k == 2) UC.g.lunaAlive = false; if (k == 3) UA.g.nvs["gate/params"][12] ^= 1; if (k == 4) UC.g.sendFails = true; if (k == 5) UC.g.advertiseFails = true;
    bool up = again(UA, UC, c, C::updHook, "new"); check("it starts, on trial", up && C::updState == C::US_TRIAL);
    if (k == 6) { UC.api.loop = [] { cur->t += 50e3; }; }                       // hung: loop() never runs again
    if (k == 7) { wait(12); power(UC); } else wait(95);                          // switched off during the trial
    printf("  %s after %.0f s\n", UC.dead ? "restarted" : "kept", (UC.g.t - UC.g.bootT) / S);
    if (k == 2) { check("a sensor that was dead before the update does not count against it", !UC.dead && UC.g.flash.state[1] == 2); }
    else {
      check("it does not stay", UC.dead); again(UC, UB, b, bHook, "old"); connect(UB); wait(1); St r = ask(UB, {6});
      const int want[] = {0, 2, 0, 1, 4, 8, 0x80, 0x80}; check("the old version is back, not on trial, and says why", UB.g.flash.running == 0 && r.state == 0 && r.result == 2 && r.went == want[k]);
      wait(100); check("and stays", !UB.dead); }
  } else if (s == "upd-partner") {     // on trial the clock master changes hands; the pair still times right after
    UA.g.flash.half[0] = OLD; pair(3); install(UA); check("installed", UA.dead); again(UA, UC, c, C::updHook, "A new"); wait(40);
    UB.g.pin[32] = 0; wait(0.1); UB.g.pin[32] = 1; wait(1.5); check("the other gate arms with it again", B::saState == B::SA_ARMED);
    double t0 = tt() + 1 * S; UB.g.dist = breaks({t0}, 0.05 * S); UC.g.dist = breaks({t0 + 1.5 * S}, 0.05 * S); wait(4); printf("  1500 ms run shown as %u ms\n", (unsigned)B::saSplitMs); check("and the time is right", B::saState == B::SA_RESULT && near_(B::saSplitMs, 1500, 6));
  } else if (s == "upd-back") {        // from the phone
    oneGate(UA, a, "A"); UA.g.flash.half[1] = NEW; cur = &UA.g; A::updBoot(); connect(UA); wait(5); St r = ask(UA, {6}); check("says there is a previous version", r.flags & 1);
    write(UA, {0x38, 1}); wait(0.2); r = ask(UA, {5}); check("refused while armed", r.why == 1 && !UA.dead); write(UA, {0x38, 0}); wait(0.2);
    upd(UA, {5}); wait(3); check("it restarts", UA.dead); again(UA, UC, c, C::updHook, "prev"); connect(UC); wait(40); r = ask(UC, {6}); check("the other version runs and is kept: went back by hand", UC.g.flash.running == 1 && UC.g.flash.state[1] == 2 && r.result == 3 && r.state == 0);
  } else if (s == "upd-buttons") {     // both buttons at power-up
    UA.g.nvs["hw/rev"] = {3}; UA.g.flash.half[0] = OLD; UA.g.flash.half[1] = NEW; cur = &UA.g; A::params.thresholdCm = 250; A::params.beamDebounceUs = 15000; A::params.standaloneTimeoutMs = 30000; A::params.rebroadcastN = 2; A::params.setNumber = 5; A::paramsSave();
    UA.g.pin[32] = UA.g.pin[4] = 0; bool up = again(UA, UC, c, C::updHook, "x"); (void)up; power(UC);   // pins are the new unit's own: that start had none held
    check("no buttons: an ordinary start", C::params.thresholdCm == 250 && UC.g.flash.boot == 0);
    UB.g.pin[32] = UB.g.pin[4] = 0; up = again(UC, UB, b, bHook, "held"); check("held 5 s: restarts into the other version", !up && !strcmp(UB.halt, "restart") && UB.g.flash.boot == 1);
    check("distance and set number are kept", UB.g.nvs["gate/params"] == UA.g.nvs["gate/params"]);
  } else if (s == "upd-nothing-back") {
    UA.g.flash.half[0] = OLD; UB.g.pin[32] = UB.g.pin[4] = 0; UA.g.nvs["hw/rev"] = {3}; bool up = again(UA, UB, b, bHook, "held"); check("nothing in the other half: says so and starts as usual", up && has(UB.g.serialOut, "no previous version") && UB.g.flash.boot == 0);
    UB.g.pin[32] = UB.g.pin[4] = 1; connect(UB); wait(5); St r = ask(UB, {5}); check("and from the phone", r.why == 15 && !UB.dead);
  } else if (s.rfind("upd-power", 0) == 0) {    // the power goes at every write, from the first block to the acceptance
    int k = atoi(s.c_str() + 10); cur = &UA.g; A::paramsSetDefaults(); A::params.thresholdCm = 180; A::params.setNumber = 6; A::paramsSave(); auto kept = UA.g.nvs["gate/params"];
    oneGate(UA, a, "A"); UA.g.ops = 0; UA.g.cutAt = k; install(UA); bool installed = UA.dead && UA.g.flash.boot == 1;
    printf("  first life: %s at write %d, %u bytes written, next start uses half %d\n", UA.halt ? UA.halt : "still on", UA.g.ops, (unsigned)UA.g.flash.half[1].size(), UA.g.flash.boot);
    again(UA, UC, c, C::updHook, "second"); if (!UC.dead) wait(45); Unit* last = &UC;
    if (UC.dead) { printf("  second life: %s at write %d\n", UC.halt, UC.g.ops); UC.g.cutAt = 0; again(UC, UB, b, bHook, "third"); wait(45); last = &UB; }
    FlashSim& f = last->g.flash; printf("  ends on half %d, state %u\n", f.running, f.state[f.running]);
    check("it always ends running a complete version", !last->dead && f.half[f.running] == (f.running ? NEW : OLD) && f.state[f.running] != 1 && f.boot == f.running);
    check("never the new one unless all of it arrived", f.running == 0 || installed || UA.g.flash.boot == 1); check("the settings are as they were", last->g.nvs["gate/params"] == kept);
    check("and it is ready, not stuck updating", last == &UB ? B_IDLE : C::updState == C::US_IDLE); check("this cut happened", k > 2 * (last->g.ops) || UA.halt && !strcmp(UA.halt, "power cut") || UC.halt && !strcmp(UC.halt, "power cut") || k > 30);
#endif
  } else { printf("  FAIL  unknown scenario\n"); return 2; }
  return fails ? 1 : 0;
}
