// Fake ESP32 hardware for running the REAL gate-g2.ino on a PC.
// Each gate has its own clock (boot time + crystal error), UART, NVS, pins and
// BLE link; `cur` is whichever gate the driver is stepping. Every millis()/micros()
// call costs 1 us, so time moves INSIDE a loop() pass exactly as it does on the chip.
#pragma once
#include <cstdint>
#include <cstddef>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <cstdarg>
#include <cmath>
#include <string>
#include <vector>
#include <deque>
#include <map>
#include <functional>
#include <algorithm>

typedef uint8_t byte;
struct GateSim;
struct Radio { double t; uint8_t src[6]; std::vector<uint8_t> d; long tx = 0; };
struct Notify { double t; std::vector<uint8_t> d; };
#define EQ_SIM                                // the sketch is running on a PC, not on a gate
// Two halves of program flash and the bootloader's notes about them (stubs/esp_ota_ops.h).
struct FlashSim {
  std::vector<uint8_t> half[2];
  int running = 0, boot = 0;                  // boot: the half the next start uses
  uint32_t state[2] = {0xFFFFFFFFu, 0xFFFFFFFFu};   // UNDEFINED, as after flashing by cable
  bool writing = false; size_t at = 0; double eraseUs = 45000, writeUs = 12000; int fail = 0;   // fail: refuse the nth write
  long writes = 0;
  void start() {                              // what the real bootloader does with rollback on
    if (state[boot] == 1) { state[boot] = 4; boot ^= 1; }        // on trial and never accepted: aborted
    else if (state[boot] == 0) state[boot] = 1;                  // new: on trial from now
    running = boot; writing = false;
  }
};
struct Halt { const char* why; };             // thrown by deep sleep / restart

struct NimBLEServerCallbacks; struct NimBLECharacteristicCallbacks;

struct GateSim {
  std::string name;
  uint8_t mac[6] = {0};
  double t = 0;                               // absolute sim time, us
  double bootT = 0, ppm = 0;
  double loopCostUs = 40;
  // beam: distance (cm) as a function of absolute time; amplitude alike
  std::function<int(double)> dist = [](double) { return 0; };
  std::function<int(double)> amp  = [](double) { return 1000; };
  // Luna
  bool lunaAlive = true, lunaLow = false, lunaDropPsOnEcho = false, lunaDropPsOffEcho = false, lunaResetTo100 = false, lunaDeaf = false, lunaMissPsOff = false, lunaGarbled = false;
  double lunaPpm = 0;                          // the sensor runs on its own clock
  // A measurement reaches available() this long after it was taken: 9 bytes at 115200
  // baud, then the 1-symbol RX timeout that makes the ESP32 driver hand them over.
  double uartLagUs = 868;
  // SH1106 over I2C, counted from the real U8g2 code: a whole frame is 1184 bytes in 64
  // transactions, the largest of 16 pieces is 78 bytes in 5. 22.5 us a byte at 400 kHz.
  double i2cGapUs = 40;                        // driver time per transaction: assumed
  double drawUs = 1000;                        // drawing a screen in memory, before sending it: assumed
  double radioUs = 60, notifyUs = 60;          // cost of a send: assumed
  double radioLateP = 0, radioLateUs = 0;      // chance and size of an extra radio delay
  double lunaNext = 0; std::deque<std::pair<double, uint8_t>> uart;
  std::vector<uint8_t> lunaCmd; int lunaWrites = 0;
  double lunaPeriod() const { return (lunaLow ? 100000.0 : (lunaResetTo100 ? 10000.0 : 4000.0)) * (1 + lunaPpm * 1e-6); }
  // pins
  int pin[64]; int pinModeOf[64]; int battPinMv = 2000;
  // OLED
  bool hasOled = true; int oledAddr = 0x3C; int oledOffCount = 0; int renders = 0;
  bool oledOn = true; int oledContrast = 255; std::vector<std::string> text;   // what the panel shows
  // buzzer
  int toneHz = 0, ledcHz = 0; std::vector<std::pair<double,int>> tones; std::vector<int> duties; int tunes = 0, tunedLoud = 0; std::vector<int> digitalWrites25;
  // radio / BLE
  std::deque<Radio> air; double loss = 0;
  void (*recv)(const struct esp_now_recv_info_t*, const uint8_t*, int) = nullptr;
  std::vector<Notify> notes;
  NimBLEServerCallbacks* scb = nullptr; NimBLECharacteristicCallbacks* ccb = nullptr;
  std::string cmdValue; bool advertising = false;
  std::map<std::string, std::vector<uint8_t>> nvs;
  int wakeCause = 0;
  FlashSim flash; NimBLECharacteristicCallbacks* ucb = nullptr; std::vector<Notify> updNotes;   // updates
  int cutAt = 0, ops = 0; bool advertiseFails = false, sendFails = false; double hungAt = 0; void (*hungFn)(void*) = nullptr;
  std::string serialIn; std::string serialOut;
  GateSim() { for (int i = 0; i < 64; i++) { pin[i] = 1; pinModeOf[i] = -1; } }
};
extern GateSim* cur;
extern std::vector<GateSim*> gates;
extern uint32_t rngState;
inline uint32_t rnd() { rngState ^= rngState << 13; rngState ^= rngState >> 17; rngState ^= rngState << 5; return rngState; }
inline double rnd01() { return rnd() / 4294967296.0; }
inline uint32_t localUs(const GateSim& g, double at) { return (uint32_t)(uint64_t)((at - g.bootT) * (1.0 + g.ppm * 1e-6)); }
// Power lost at the cutAt-th write to flash or settings: odd, just before it; even, just after.
inline void simOp(bool after) { if (!after) cur->ops++; if (cur->cutAt && cur->ops * 2 - (after ? 0 : 1) == cur->cutAt) throw Halt{"power cut"}; }
