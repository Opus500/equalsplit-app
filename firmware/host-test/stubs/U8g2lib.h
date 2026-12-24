#pragma once
#include "Arduino.h"
#define U8G2_R0 0
#define U8X8_PIN_NONE 255
#define u8g2_font_ncenB08_tr 0
#define u8g2_font_ncenB10_tr 0
#define u8g2_font_ncenB14_tr 0
#define u8g2_font_ncenB18_tr 0
#define u8g2_font_ncenB24_tr 0
struct U8G2_SH1106_128X64_NONAME_F_HW_I2C {
  U8G2_SH1106_128X64_NONAME_F_HW_I2C(int, int) {}
  void begin() {} void clearBuffer() {} void setFont(int) {} void drawStr(int, int, const char*) {} void drawHLine(int, int, int) {} void drawBox(int, int, int, int) {}
  void sendBuffer() { cur->t += cur->renderUs; cur->renders++; }        // blocks, as on the chip
  void updateDisplayArea(int, int, int w, int h) { cur->t += cur->renderUs * w * h / 128; cur->renders++; }
  void setPowerSave(int on) { if (on) cur->oledOffCount++; cur->t += 100; } void setContrast(int) { cur->t += 100; }
};
