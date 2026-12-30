// Draws every screen of the REAL gate-g2.ino with the REAL U8g2 fonts at 128x64, and checks
// that nothing overlaps and nothing runs off the glass. Built by scripts/verify-oled.mjs.
//   test_oled [folder]     also writes the pictures there, as .pgm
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
GateSim* cur = nullptr; std::vector<GateSim*> gates; uint32_t rngState = 2463534242u;
SerialT Serial; LunaUart Serial2; EspT ESP; WireT Wire; WiFiT WiFi;
#define ARDUINO_PARTITION_min_spiffs
#define long int
namespace A {
#include INO
}
#undef long
using namespace A;
static int fails = 0, screens = 0; static const char* dir = nullptr;
static std::map<std::string, int> seen;
static void bad(const std::string& name, const std::string& why) { fails++; if (!seen[why]++ && seen.size() < 40) printf("  FAIL  %s: %s\n", name.c_str(), why.c_str()); }
static void draw(const std::string& name, bool save = false) {
  A::lastRender[0] = 0; A::saRender(); screens++;
  auto& v = A::u8g2.items;
  for (size_t i = 0; i < v.size(); i++) {
    if (v[i].cut) bad(name, "\"" + v[i].s + "\" is cut off");
    for (size_t j = 0; j < i; j++) {
      auto &p = v[i], &q = v[j]; if (!p.text && !q.text) continue;
      if (p.text != q.text && p.y0 >= 54 && q.y0 >= 54) {            // a low battery is text on a box: it must be inside it
        auto &t = p.text ? p : q, &k = p.text ? q : p; if (k.s == "box" && k.x0 <= t.x0 && k.x1 >= t.x1 && k.y0 <= t.y0 && k.y1 >= t.y1) continue; }
      if (p.x0 <= q.x1 && q.x0 <= p.x1 && p.y0 <= q.y1 && q.y0 <= p.y1) bad(name, "\"" + p.s + "\" overlaps \"" + q.s + "\""); } }
  if (save && dir) { FILE* f = fopen((std::string(dir) + "/" + name + ".pgm").c_str(), "wb"); fprintf(f, "P5\n128 64\n255\n");
    for (int y = 0; y < 64; y++) for (int x = 0; x < 128; x++) fputc(A::u8g2.lit(x, y) ? 255 : 0, f); fclose(f); }
}
static void batt(int mine, bool mlow, int other, bool olow) {
  A::hwRev = mine >= 0 ? 3 : 2; A::battPct = mine >= 0 ? mine : 0xFF; A::battLow = mlow;
  A::peerSet[0] = A::bootedSetNumber; A::peerLastMs[0] = A::peerInfoMs[0] = millis();
  A::peerInfoPct[0] = other >= 0 ? other : 0xFF; A::peerInfoFlags[0] = olow ? GI_LOW_BATT : 0; }
static void runs(int n, const char* kinds, uint32_t ms) {
  A::recentCount = n; for (int i = 0; i < 3; i++) A::recent[i] = { kinds[i] == '2', ms, ms / 3, ms - ms / 3 }; }
static bool has(const char* w) { for (auto& i : A::u8g2.items) if (i.s.find(w) != std::string::npos) return true; return false; }
static void want(const char* what, bool ok) { printf("  %s  %s\n", ok ? "ok  " : "FAIL", what); if (!ok) fails++; }
static int bars() { int n = 0; for (auto& i : A::u8g2.items) if (i.s == "box" && i.x1 - i.x0 == 1) n++; return n; }
int main(int argc, char** argv) {
  if (argc > 1) dir = argv[1];
  static GateSim g; cur = &g; g.t = 100e6; A::bootedSetNumber = A::params.setNumber = 1;
  // --- the ready screen: every battery pair that changes the drawing, run count, mix and length of time
  A::saState = A::SA_READY;
  for (int m : {-1, 0, 9, 28, 76, 100}) for (int o : {-1, 0, 9, 28, 76, 100}) for (int low = 0; low < 4; low++) {
    if ((low & 1 && (m < 0 || m > 28)) || (low & 2 && (o < 0 || o > 28))) continue;
    for (int n : {0, 1, 2, 3, 7, 20, 100, 999, 65535}) for (const char* k : {"111", "211", "121", "112", "221", "212", "122", "222"})
      for (uint32_t ms : {980u, 4321u, 12345u, 59999u, 119999u}) { batt(m, low & 1, o, low & 2); runs(n, k, ms); 
        draw("ready m" + std::to_string(m) + " o" + std::to_string(o) + " low" + std::to_string(low) + " n" + std::to_string(n) + " " + k + " " + std::to_string(ms));
        if (n >= 1 && !has((std::to_string(n) + ":").c_str())) bad("ready", "the newest run is missing"); } }
  batt(80, false, 76, false); for (int st : {1, 2, 3}) for (int extra : {0, 1, 5}) for (int pend = 0; pend < 2; pend++) {
    A::bootedSetNumber = st; A::params.setNumber = pend ? st % 3 + 1 : st; batt(80, false, 76, false);
    for (int i = 0; i < 6; i++) { A::peerSet[i] = st; A::peerLastMs[i] = i <= extra ? millis() : 0; } runs(3, "111", 12345); draw("header set" + std::to_string(st) + " +" + std::to_string(extra) + " pend" + std::to_string(pend)); }
  for (int i = 1; i < 6; i++) A::peerLastMs[i] = 0; A::bootedSetNumber = A::params.setNumber = 1;
  // --- bars and who shows
  for (auto& c : std::vector<std::pair<int,int>>{{0,1},{25,1},{26,2},{50,2},{51,3},{75,3},{76,4},{100,4}}) {
    batt(c.first, false, -1, false); runs(0, "111", 0); draw("bars"); want((std::to_string(c.first) + "% is " + std::to_string(c.second) + " bars").c_str(), bars() == c.second); }
  want("only this gate reports: only THIS is shown", has("THIS") && !has("OTHER"));
  batt(-1, false, 76, false); draw("x"); want("only the other gate reports: only OTHER is shown", !has("THIS") && has("OTHER"));
  batt(-1, false, -1, false); draw("x"); want("neither reports: nothing is shown", !has("THIS") && !has("OTHER"));
  // --- redraws
  batt(80, false, 76, false); A::saRender(); A::oledStep = 99; A::saRender(); want("nothing changed: no redraw", A::oledStep == 99);
  A::peerInfoPct[0] = 74; A::saRender(); want("the other gate's battery changed: redrawn", A::oledStep == 0);
  A::oledStep = 99; A::peerInfoFlags[0] = GI_APP_ARMED; A::peerInfoPct[0] = 50; A::battPct = 40; A::saRender(); want("a battery change while timing: no redraw", A::oledStep == 99);
  A::peerInfoFlags[0] = 0; A::saRender(); want("and it catches up afterwards", A::oledStep == 0);
  // --- pictures of the ready screen
  batt(100, false, 100, false); runs(0, "111", 0); draw("ready-no-runs", true);
  batt(80, false, 76, false); runs(20, "111", 12345); draw("list-mode1", true);
  runs(20, "222", 12345); draw("list-mode2", true); runs(20, "121", 12345); draw("list-mixed", true);
  batt(12, true, 60, false); runs(20, "111", 12345); draw("list-this-low", true);
  batt(-1, false, 76, false); runs(20, "111", 12345); draw("list-this-gate-v2", true);
  batt(100, false, 100, false); runs(999, "222", 119999); draw("list-longest", true);
  // --- every other screen
  A::saState = A::SA_NO_GATE; draw("no-gate", true); A::saState = A::SA_SYNCING; draw("syncing", true);
  A::saState = A::SA_STARTING; A::saShownMs = millis(); draw("starting", true); A::saState = A::SA_ARMED; draw("armed", true);
  A::saState = A::SA_M2_HOLD; draw("mode2-hold", true); A::saState = A::SA_TIMEOUT; draw("timed-out", true);
  A::timeSynced = true;
  for (double s : {4.3, 59.9, 119.9}) for (int m = 0; m < 2; m++) { uint32_t at = A::sharedMicros() - (uint32_t)(s * 1e6); A::saStartUs = A::saGoUs = at; A::saMirror = m; std::string t = std::to_string((int)s);
    A::saState = A::SA_RUNNING; draw("running-" + std::string(m ? "app-" : "") + t, true); A::saState = A::SA_M2_RUN1; draw("mode2-to-gate1-" + t, !m); A::saState = A::SA_M2_RUN2; draw("mode2-to-gate2-" + t, !m); }
  A::saState = A::SA_RESULT; for (uint32_t ms : {4321u, 59999u, 119999u}) for (int m = 0; m < 2; m++) { A::saMirror = m; A::saSplitMs = ms; A::saSplit1Ms = ms / 3; A::saSplit2Ms = ms - ms / 3;
    std::string t = std::string(m ? "app-" : "") + std::to_string(ms / 1000); A::saIsM2 = false; draw("result-" + t, true); A::saIsM2 = true; draw("mode2-result-" + t, true); }
  printf("  %d screens drawn, %d problem(s)\n", screens, fails); return fails ? 1 : 0;
}
