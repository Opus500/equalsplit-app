#pragma once
#include "sim.h"
#define HIGH 1
#define LOW 0
#define INPUT 0
#define OUTPUT 1
#define INPUT_PULLUP 2
#define SERIAL_8N1 0
#define ADC_11db 3
inline unsigned int micros() { cur->t += 1; return localUs(*cur, cur->t); }
inline unsigned int millis() { cur->t += 1; return (unsigned int)((uint64_t)((cur->t - cur->bootT) * (1.0 + cur->ppm * 1e-6)) / 1000); }
inline void delay(unsigned ms) { cur->t += ms * 1000.0; }
inline void pinMode(int p, int m) { cur->pinModeOf[p] = m; }
inline int digitalRead(int p) { return cur->pin[p]; }
inline void digitalWrite(int p, int v) { if (p == 25) cur->digitalWrites25.push_back(v); }
inline bool ledcAttach(int, unsigned hz, int) { cur->ledcHz = (int)hz; return true; }
inline unsigned ledcChangeFrequency(int, unsigned hz, int) { cur->ledcHz = (int)hz; cur->tunes++; if (cur->toneHz) cur->tunedLoud++; return hz; }
inline bool ledcWrite(int, unsigned duty) { int hz = duty ? cur->ledcHz : 0; cur->toneHz = hz; cur->tones.push_back({cur->t, hz}); cur->duties.push_back((int)duty); return true; }
inline unsigned ledcWriteTone(int, unsigned hz) { cur->toneHz = (int)hz; cur->tones.push_back({cur->t, (int)hz}); return hz; }
inline void analogSetPinAttenuation(int, int) {}
inline unsigned analogReadMilliVolts(int) { cur->t += 60; return (unsigned)cur->battPinMv; }
inline unsigned getCpuFrequencyMhz() { return 240; }
inline unsigned esp_random() { return rnd(); }
struct SerialT {
  void begin(int) {}
  int available() { return (int)cur->serialIn.size(); }
  int read() { int c = (unsigned char)cur->serialIn[0]; cur->serialIn.erase(0, 1); return c; }
  void print(const char* s) { cur->serialOut += s; }
  void println(const char* s) { cur->serialOut += s; cur->serialOut += "\n"; }
  int printf(const char* f, ...) { char b[1024]; va_list a; va_start(a, f); int n = vsnprintf(b, sizeof b, f, a); va_end(a); cur->serialOut += b; return n; }
};
extern SerialT Serial;
// The TF-Luna on UART2: 9-byte frames at 250 Hz (10 Hz in power saving), and echoes.
struct LunaUart {
  void begin(int, int, int, int) {}
  void pump() {
    GateSim& g = *cur;
    while (g.lunaAlive && g.lunaNext <= g.t) {
      int d = g.dist(g.lunaNext), a = g.amp(g.lunaNext);
      uint8_t f[9] = {0x59, 0x59, (uint8_t)d, (uint8_t)(d >> 8), (uint8_t)a, (uint8_t)(a >> 8), 0, 9, 0};
      for (int i = 0; i < 8; i++) f[8] = (uint8_t)(f[8] + f[i]);
      for (uint8_t b : f) if (g.uart.size() < 256) g.uart.push_back({g.lunaNext + g.uartLagUs, (uint8_t)(g.lunaGarbled ? b ^ 0x15 : b)});
      g.lunaNext += g.lunaPeriod();
    }
  }
  int available() { pump(); int n = 0; for (auto& p : cur->uart) { if (p.first > cur->t) break; n++; } return n; }
  int read() { uint8_t b = cur->uart.front().second; cur->uart.pop_front(); return b; }
  int peek() { return available() ? cur->uart.front().second : -1; }        // these two: gate-g1 only
  size_t readBytes(uint8_t* b, size_t n) {
    double until = cur->t + 1e6; size_t k = 0;
    while (k < n && cur->t < until) { if (available()) b[k++] = (uint8_t)read(); else cur->t += 20; }
    return k;
  }
  size_t write(const uint8_t* c, size_t n) {
    GateSim& g = *cur; g.lunaWrites++;
    if (!g.lunaAlive || g.lunaDeaf) return n;
    if (g.lunaMissPsOff && c[2] == 0x35 && !c[3]) { g.lunaMissPsOff = false; return n; }   // lost on the wire, once
    pump();
    bool echo = true;
    if (c[2] == 0x35) { bool on = c[3] != 0; if (on && g.lunaDropPsOnEcho) echo = false; if (!on && g.lunaDropPsOffEcho) { echo = false; if (g.lunaLow) g.lunaResetTo100 = true; } g.lunaLow = on; g.lunaNext = g.t + g.lunaPeriod(); }
    if (c[2] == 0x03) { g.lunaResetTo100 = false; }
    if (echo) for (size_t i = 0; i < n; i++) g.uart.push_back({std::max(g.t + 1500, g.uart.empty() ? 0 : g.uart.back().first), c[i]});
    if (g.lunaNext + g.uartLagUs < g.t + 1600) g.lunaNext = g.t + 1600 - g.uartLagUs;      // keep bytes in order
    return n;
  }
};
extern LunaUart Serial2;
struct EspT { void restart() { throw Halt{"restart"}; } };
extern EspT ESP;
