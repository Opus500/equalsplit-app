// gate_update.h on its own, for Espressif's ESP32 emulator: real bootloader, real flash layout,
// real signature check. No sensor, display, radio or Bluetooth, which the emulator does not have:
// frames come and go as lines of hex on the serial port. Built and run by
// scripts/verify-update-emu.mjs, which copies gate_update.h and a throwaway key in beside this.
// Compiled once. The runner writes the other five letters over "a____" to make each variant, and
// what a variant does follows from its first letter:
//   a, b good   c crashes in setup   h hangs in setup   s not healthy   l crashes later
#include <Preferences.h>
#include <esp_ota_ops.h>
#include <esp_partition.h>
#include <esp_timer.h>
#include <mbedtls/ecdsa.h>
#include <mbedtls/sha256.h>
#include "update_key.h"
struct UpdKeep;
#define V2_FW_VER 100
#define FW_BUILD "emu-a____ (emulator)"
#define UPD_TRIAL_MS 4000UL        // 30 and 60 s on the gate
#define UPD_TRIAL_MAX_MS 6000UL
#define UPD_TRIAL_HUNG_MS 90000UL  // as on the gate: longer than the frozen tick below
#define UPD_QUIET_MS 120000UL
Preferences prefs;
uint32_t rd32(const uint8_t* p) { return (uint32_t)p[0] | ((uint32_t)p[1] << 8) | ((uint32_t)p[2] << 16) | ((uint32_t)p[3] << 24); }
void putU32(uint8_t* b, uint32_t v) { b[0] = v; b[1] = v >> 8; b[2] = v >> 16; b[3] = v >> 24; }
#include "gate_update.h"
uint16_t distanceCm = 100;
char kind() { return *(const volatile char*)&updMark.build[4]; }      // as it is in flash, not as compiled
uint8_t updHostRefuses(bool) { return UW_OK; }
uint8_t updHostHealth() { return kind() == 's' ? UH_BLUETOOTH : 0; }
void updHostKeep(UpdKeep& k) { memset(&k, 0, sizeof(k)); k.hwRev = 3; k.setNumber = 1; k.thresholdCm = distanceCm; k.sensorOk = 1; }
void updHostNotify(const uint8_t* f, size_t n) { Serial.print("N"); for (size_t i = 0; i < n; i++) Serial.printf("%02x", f[i]); Serial.println(); }
void updHostChanged() {}
void setup() {
  Serial.setRxBufferSize(16384);
  Serial.begin(115200);
  Serial.printf("\n[boot] %s from %s key=%08lX\n", FW_BUILD, esp_ota_get_running_partition()->label, (unsigned long)updKeyId(0));
  if (kind() == 'c') abort();
  while (kind() == 'h') delay(1000);
  // The emulator's fault, not the gate's: after a software restart its FreeRTOS tick can stand still
  // until the cycle counter wraps, 29 s seen, while millis() goes on. Flash writes then wait for it.
  for (TickType_t t = xTaskGetTickCount(); xTaskGetTickCount() == t;) {}
  delay(2);
  Serial.printf("[tick] moving at %lu ms\n", (unsigned long)millis());
  prefs.begin("gate", false);
  if (!prefs.isKey("cm")) prefs.putUShort("cm", 180);
  distanceCm = prefs.getUShort("cm");
  prefs.end();
  updBoot();
  Serial.printf("[ready] trial=%d cm=%u\n", updState == US_TRIAL, distanceCm);
}
void loop() {
  if (kind() == 'l' && millis() > 2500) abort();
  static char line[1100]; static int n = 0; static uint8_t f[512];
  while (Serial.available()) {
    char c = Serial.read();
    if (c != '\n') { if (n < (int)sizeof(line) - 1) line[n++] = c; continue; }
    if (n > 2 && line[0] == 'W') {
      int k = 0;
      for (int i = 1; i + 1 < n; i += 2) { auto h = [](char x) { return x <= '9' ? x - '0' : (x | 32) - 'a' + 10; }; f[k++] = h(line[i]) << 4 | h(line[i + 1]); }
      updOnWrite(f, k);
    }
    n = 0;
    break;                          // loop() writes what came, as on the gate
  }
  static unsigned long said = 0;
  if (updState == US_TRIAL && millis() - said >= 1000) {     // a frozen tick shows here
    said = millis();
    Serial.printf("[trial] %lu ms, tick %lu\n", said, (unsigned long)xTaskGetTickCount());
  }
  updService(millis());
}
