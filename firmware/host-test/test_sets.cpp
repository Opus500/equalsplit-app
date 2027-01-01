// Several independent gate sets in one place, each running reps at the same time.
//   test_sets <nSets> <leak> <loss> <burst> <hidden> <together> <seed> <secs> [buttons]
// buttons: no phones. Every run is started with button 1 on the start gate, and what is checked is
// what the coach sees and hears: the time shown, the beeps of both gates, both batteries.
// leak: chance a gate also hears frames sent on another channel (0-1). loss: chance each frame
// is lost at each gate. burst: share of time each gate hears nothing, in 20-80 ms blackouts.
// hidden: chance a sender does not notice the channel is busy. together: 0, or every set starts
// and finishes within this many seconds of the others. Built and run by scripts/sim-sets.mjs. Sets 1-3 run INO_A
// (what is on gates today), Set 4 and up run INO_B.
#define SHARED_AIR
#include <array>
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
SharedAir sharedAir;
SerialT Serial; LunaUart Serial2; EspT ESP; WireT Wire; WiFiT WiFi;
#define ARDUINO_PARTITION_min_spiffs
static const int MAX_GATES = 24;
struct Look { bool result = false, armed = false, running = false, over = false, g2 = false, low = false, otherLow = false; int split = 0, pct = 255, otherPct = 255; };
struct Unit {
  Look (*look)() = nullptr;
  GateSim g; void (*setup)() = nullptr; void (*loop)() = nullptr; void (*setNum)(int) = nullptr; int (*others)() = nullptr;
  int32_t* off = nullptr; bool* sync = nullptr; uint8_t* id = nullptr; const char* build = ""; bool on = false;
};
static Unit U[MAX_GATES];
#define long int          // unsigned long is 32-bit on the ESP32; make it so here too
#define UINO INO_A
#ifdef G1_A
#define UG1
#endif
#define UN N0
#define UIDX 0
#include "set_unit.inc"
#define UN N1
#define UIDX 1
#include "set_unit.inc"
#define UN N2
#define UIDX 2
#include "set_unit.inc"
#define UN N3
#define UIDX 3
#include "set_unit.inc"
#define UN N4
#define UIDX 4
#include "set_unit.inc"
#define UN N5
#define UIDX 5
#include "set_unit.inc"
#undef UINO
#undef UG1
#define UINO INO_B
#ifdef G1_B
#define UG1
#endif
#define UN N6
#define UIDX 6
#include "set_unit.inc"
#define UN N7
#define UIDX 7
#include "set_unit.inc"
#define UN N8
#define UIDX 8
#include "set_unit.inc"
#define UN N9
#define UIDX 9
#include "set_unit.inc"
#define UN N10
#define UIDX 10
#include "set_unit.inc"
#define UN N11
#define UIDX 11
#include "set_unit.inc"
#define UN N12
#define UIDX 12
#include "set_unit.inc"
#define UN N13
#define UIDX 13
#include "set_unit.inc"
#define UN N14
#define UIDX 14
#include "set_unit.inc"
#define UN N15
#define UIDX 15
#include "set_unit.inc"
#define UN N16
#define UIDX 16
#include "set_unit.inc"
#define UN N17
#define UIDX 17
#include "set_unit.inc"
#define UN N18
#define UIDX 18
#include "set_unit.inc"
#define UN N19
#define UIDX 19
#include "set_unit.inc"
#define UN N20
#define UIDX 20
#include "set_unit.inc"
#define UN N21
#define UIDX 21
#include "set_unit.inc"
#define UN N22
#define UIDX 22
#include "set_unit.inc"
#define UN N23
#define UIDX 23
#include "set_unit.inc"
#undef long

static const double S = 1e6;
static double T = 0;
static NimBLEConnInfo ci;
static void write(Unit& u, std::vector<uint8_t> f) { cur = &u.g; u.g.cmdValue.assign((char*)f.data(), f.size()); u.g.ccb->onWrite(nullptr, ci); }
static void runTo(double t, std::function<void()> each = nullptr) {
  for (;;) {
    Unit* n = nullptr; for (auto& u : U) if (u.on && (!n || u.g.t < n->g.t)) n = &u;
    if (!n || n->g.t >= t) { T = t; return; }
    cur = &n->g; n->g.t += n->g.loopCostUs * (0.7 + 0.6 * rnd01());
    while (!n->g.air.empty() && n->g.air.front().t <= n->g.t) {
      Radio r = n->g.air.front(); n->g.air.pop_front(); esp_now_recv_info_t i{r.src}; n->g.recv(&i, r.d.data(), (int)r.d.size());
    }
    n->loop(); T = n->g.t; if (each) each();
  }
}

int main(int c, char** v) {
  if (c < 9) return 2;
  const int n = atoi(v[1]); if (n < 1 || 2 * n > MAX_GATES) return 2;
  sharedAir.leak = atof(v[2]); const double loss = atof(v[3]); sharedAir.burst = atof(v[4]); sharedAir.hidden = atof(v[5]);
  const double together = atof(v[6]); rngState = 2463534242u ^ (atoi(v[7]) * 7919u); const double secs = atof(v[8]);

  struct Rep { double s, f; };
  std::vector<std::vector<Rep>> reps(n);
  const bool buttons = c > 9;
  for (int k = 0; k < n; k++) {
    if (together > 0 && k) { for (auto& r : reps[0]) reps[k].push_back({r.s + rnd01() * together * S, r.f + rnd01() * together * S}); continue; }
    double t = 32 * S + rnd01() * 3 * S;
    while (t < (secs - 4) * S) { double d = (1 + rnd01()) * S; reps[k].push_back({t, t + d}); t += ((buttons ? 9 : 4) + rnd01() * 2) * S; }
  }
  const int lowGate = 2 * (n - 1) + 1;                               // the last set's finish gate
  // Power on in a jumble. Addresses are spread so every set has a different kind of master.
  auto mac = [](int k) { return (uint8_t)((k * 7 + 5) % 29 + 1); };
  for (int k = 0; k < 2 * n; k++) {
    Unit& u = U[k]; u.on = true; u.g.mac[0] = 0x24; u.g.mac[5] = mac(k);
    double at = rnd01() * 6 * S; u.g.t = u.g.bootT = u.g.lunaNext = at; u.g.ppm = -20 + rnd01() * 40; u.g.lunaPpm = -2000 + 4000 * rnd01();
    u.g.loss = loss; u.g.loopCostUs = 150; u.g.nvs["hw/rev"] = {3};
    auto* R = &reps[k / 2]; bool fin = k & 1;
    u.g.dist = [R, fin](double t) {
      auto it = std::upper_bound(R->begin(), R->end(), t, [fin](double x, const Rep& r) { return x < (fin ? r.f : r.s); });
      if (it == R->begin()) return 0; --it; return t < (fin ? it->f : it->s) + 0.12 * S ? 80 : 0; };
    u.g.battPinMv = k == lowGate ? 1700 : 1875 + k * 145 / MAX_GATES;   // every gate its own charge; one is low
    gates.push_back(&u.g); cur = &u.g; u.setNum(k / 2 + 1); u.setup();
  }
  if (buttons) {
    runTo(28 * S); sharedAir.airUs.clear(); const long s0 = sharedAir.sent, c0 = sharedAir.collided; const double t0 = T;
    struct Ev { double t; int k, what; size_t i; }; std::vector<Ev> ev;
    for (int k = 0; k < n; k++) for (size_t i = 0; i < reps[k].size(); i++) { auto& r = reps[k][i];
      for (int w = 0; w < 6; w++) ev.push_back({w == 0 ? r.s - 2.6 * S : w == 1 ? r.s - 2.5 * S : w == 2 ? r.s - 1.6 * S : w == 3 ? r.s - 1.5 * S : w == 4 ? r.s - 1000 : r.f + 1.8 * S, k, w, i}); }
    std::sort(ev.begin(), ev.end(), [](const Ev& a, const Ev& b) { return a.t < b.t; });
    auto look = [](Unit& u) { GateSim* was = cur; cur = &u.g; Look l = u.look(); cur = was; return l; };
    int tot = 0, right = 0, wrong = 0, foreign = 0, beeps = 0, batt = 0, blank = 0, unarmed = 0; long strangers = 0; double mx = 0, lastT = 0;
    auto each = [&] { if (T - lastT < 20000) return; lastT = T; GateSim* was = cur; for (int k = 0; k < 2 * n; k++) { cur = &U[k].g; if (U[k].others() > 1) strangers++; } cur = was; };
    // sounds since `from`, by length: {armed 80 ms, finish 120 ms, anything else}. The low battery's 150 ms is counted at the end.
    auto heard = [](Unit& u, double from) { std::array<int, 3> h{}; auto& t = u.g.tones;
      for (size_t i = 0; i + 1 < t.size(); i++) if (t[i].first >= from && u.g.duties[i]) { double ms = (t[i + 1].first - t[i].first) / 1000; if (std::fabs(ms - 150) > 4) h[std::fabs(ms - 80) < 4 ? 0 : std::fabs(ms - 120) < 4 ? 1 : 2]++; }
      return h; };
    for (auto& e : ev) { if (e.t > (secs - 1) * S) break; runTo(e.t, each); Unit &a = U[2 * e.k], &b = U[2 * e.k + 1]; auto& r = reps[e.k][e.i];
      if (e.what == 0) { Look l = look(a); if (l.over || l.running) a.g.pin[32] = 0; }   // put the last result, or a run that never finished, away
      else if (e.what == 1 || e.what == 3) a.g.pin[32] = 1;
      else if (e.what == 2) a.g.pin[32] = 0;                          // and start
      else if (e.what == 4) { Look l = look(a); if (l.running) foreign++; else if (!l.armed) unarmed++; }       // nobody of this set has run yet
      else { tot++; Look l = look(a); double er = l.split - (r.f - r.s) / 1000;
        if (l.result) { if (std::fabs(er) > 50) wrong++; else { right++; mx = std::max(mx, std::fabs(er)); }
          auto ha = heard(a, r.s - 2.7 * S), hb = heard(b, r.s - 2.7 * S);
          if (l.g2 && ha != std::array<int, 3>{1, 2, 0}) beeps++; if (l.g2 && look(b).g2 && hb != std::array<int, 3>{0, 2, 0}) beeps++; } } }
    runTo(secs * S, each);
    for (int k = 0; k < 2 * n; k++) { Look me = look(U[k]), other = look(U[k ^ 1]); if (!me.g2 || !other.g2) continue;
      if (me.otherPct == 255) { blank++; me.otherPct = other.pct; me.otherLow = other.low; }   // not heard for a while, so not shown
      int lows = 0; auto& t = U[k].g.tones; for (size_t i = 0; i + 1 < t.size(); i++) if (U[k].g.duties[i] && std::fabs((t[i + 1].first - t[i].first) / 1000 - 150) <= 4) lows++;
      if (std::abs(me.otherPct - other.pct) > 2 || me.otherLow != other.low || me.low != (k == lowGate) || lows != (k == lowGate ? 3 : 0)) { batt++;
        fprintf(stderr, "gate %d: sees %d%%%s, partner has %d%%%s, own low %d, low beeps %d\n", k, me.otherPct, me.otherLow ? "!" : "", other.pct, other.low ? "!" : "", me.low, lows); } }
    double air = 0; for (auto& x : sharedAir.airUs) air = std::max(air, x.second / (secs * S - t0) * 100);
    printf("{\"a\":\"%s\",\"b\":\"%s\",\"reps\":%d,\"right\":%d,\"wrong\":%d,\"none\":%d,\"foreign\":%d,\"strangers\":%ld,\"noId\":0,\"beeps\":%d,\"batt\":%d,\"blank\":%d,\"unarmed\":%d,\"max\":%.2f,\"air\":%.3f,\"sent\":%ld,\"collided\":%ld}\n",
      U[0].build, U[MAX_GATES - 1].build, tot, right, wrong, tot - right - wrong, foreign, strangers, beeps, batt, blank, unarmed, mx, air, sharedAir.sent - s0, sharedAir.collided - c0);
    return 0;
  }
  for (int k = 0; k < n; k++) { cur = &U[2 * k].g; U[2 * k].g.scb->onConnect(nullptr, ci); }
  runTo(14 * S);
  // The app repeats the ids until both gates have them; so does this.
  for (int r = 0; r < 20; r++) {
    for (int k = 0; k < n; k++) if (*U[2 * k].id != 1 || *U[2 * k + 1].id != 2) {
      write(U[2 * k], {0x30, 2, 0x24, 0, 0, 0, 0, mac(2 * k), 1, 0x24, 0, 0, 0, 0, mac(2 * k + 1), 2});
      runTo(T + rnd01() * 0.05 * S);           // phones do not act in step
    }
    runTo(T + 0.3 * S);
  }
  runTo(28 * S);
  int noId = 0; for (int k = 0; k < n; k++) noId += *U[2 * k].id != 1 || *U[2 * k + 1].id != 2;
  for (int k = 0; k < 2 * n; k++) U[k].g.notes.clear();
  sharedAir.airUs.clear(); long s0 = sharedAir.sent, c0 = sharedAir.collided; const double t0 = T;

  struct Ev { double t; int k, what; }; std::vector<Ev> ev;    // what the app sends around each rep
  for (int k = 0; k < n; k++) {
    for (auto& r : reps[k]) { ev.push_back({r.s - 0.9 * S, k, 0}); ev.push_back({r.s - 0.7 * S, k, 1}); }
    for (double t = 28.5 * S; t < secs * S; t += 30 * S) ev.push_back({t, k, 2});
  }
  std::sort(ev.begin(), ev.end(), [](const Ev& a, const Ev& b) { return a.t < b.t; });
  double worst = 0, lastT = 0; long strangers = 0;
  auto each = [&] {
    if (T - lastT < 20000) return; lastT = T;
    for (int k = 0; k < n; k++) {
      Unit &a = U[2 * k], &b = U[2 * k + 1]; double now = std::min(a.g.t, b.g.t);
      worst = std::max(worst, std::fabs((int32_t)((localUs(b.g, now) + (uint32_t)*b.off) - (localUs(a.g, now) + (uint32_t)*a.off)) / 1000.0));
      GateSim* was = cur; for (Unit* u : {&a, &b}) { cur = &u->g; if (u->others() > 1) strangers++; } cur = was;
    }
  };
  for (auto& e : ev) { runTo(e.t, each); if (e.what == 2) write(U[2 * e.k], {0x38, 1}); else write(U[2 * e.k], {0x37, 0xFF, (uint8_t)e.what}); }
  runTo(secs * S, each);

  int tot = 0, right = 0, wrong = 0, foreign = 0; std::vector<double> er;
  for (int k = 0; k < n; k++) {
    struct E { double t; int id; uint32_t us; }; std::vector<E> br;
    for (auto& f : U[2 * k].g.notes) if (f.d[0] == 1) br.push_back({f.t, f.d[1], (uint32_t)(f.d[2] | f.d[3] << 8 | f.d[4] << 16 | (uint32_t)f.d[5] << 24)});
    for (auto& r : reps[k]) {   // the app's rule: first break at the start gate, then first at the finish gate
      tot++; int a = -1, b = -1;
      for (size_t i = 0; i < br.size(); i++) {
        if (br[i].t < r.s - 0.5 * S || br[i].t > r.f + 1.5 * S) continue;
        if (a < 0 && br[i].id == 1) a = i; else if (a >= 0 && b < 0 && br[i].id == 2) b = i;
      }
      if (a < 0 || b < 0) continue;
      double e = (int32_t)(br[b].us - br[a].us) / 1000.0 - (r.f - r.s) / 1000;
      if (std::fabs(e) > 50) wrong++; else { right++; er.push_back(e); }
    }
    for (auto& x : br) {        // a crossing nobody in this set made
      bool mine = false; for (auto& r : reps[k]) { double tr = x.id == 1 ? r.s : r.f; if (x.t > tr - 1000 && x.t < tr + 0.3 * S) mine = true; }
      if (!mine) foreign++;
    }
  }
  double m = 0, sd = 0, mx = 0; for (double e : er) { m += e; mx = std::max(mx, std::fabs(e)); } m /= std::max<size_t>(1, er.size());
  for (double e : er) sd += (e - m) * (e - m); sd = std::sqrt(sd / std::max<size_t>(1, er.size() - 1));
  double air = 0; for (auto& a : sharedAir.airUs) air = std::max(air, a.second / (secs * S - t0) * 100);
  printf("{\"a\":\"%s\",\"b\":\"%s\",\"reps\":%d,\"right\":%d,\"wrong\":%d,\"none\":%d,\"foreign\":%d,\"strangers\":%ld,\"noId\":%d,\"sd\":%.3f,\"max\":%.2f,\"clock\":%.2f,\"air\":%.3f,\"sent\":%ld,\"collided\":%ld}\n",
    U[0].build, U[MAX_GATES - 1].build, tot, right, wrong, tot - right - wrong, foreign, strangers, noId, sd, mx, worst, air, sharedAir.sent - s0, sharedAir.collided - c0);
}
