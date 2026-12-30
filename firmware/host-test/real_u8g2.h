#pragma once
// The U8G2 class as the sketch uses it, over the real U8g2 library: same fonts, same pixels
// as the panel. Every thing drawn is also kept with its own bounds, so a test can ask
// whether two of them touch, or whether one runs off the glass.
#include <u8g2.h>
#include <string>
#include <vector>
struct Item { bool text; std::string s; int x0, y0, x1, y1; bool cut; };
struct U8G2_SH1106_128X64_NONAME_F_HW_I2C {
  u8g2_t u, one; std::vector<Item> items; int color = 1;
  static uint8_t none(u8x8_t*, uint8_t, uint8_t, void*) { return 1; }
  U8G2_SH1106_128X64_NONAME_F_HW_I2C(int, int) {
    static uint8_t bufs[64][1024]; static int n = 0;
    for (u8g2_t* g : {&u, &one}) {
      u8g2_Setup_sh1106_i2c_128x64_noname_f(g, &::u8g2_cb_r0, none, none);
      g->tile_buf_ptr = bufs[n++]; u8g2_ClearBuffer(g); }
  }
  static bool px(u8g2_t* g, int x, int y) { return g->tile_buf_ptr[(y / 8) * 128 + x] >> (y % 8) & 1; }
  bool lit(int x, int y) { return px(&u, x, y); }
  template <class F> void add(bool text, const char* s, bool cut, F draw) {
    u8g2_SetDrawColor(&u, color); draw(&u); u8g2_ClearBuffer(&one); u8g2_SetDrawColor(&one, 1); draw(&one);
    Item it{text, s, 128, 64, -1, -1, cut};
    for (int y = 0; y < 64; y++) for (int x = 0; x < 128; x++) if (px(&one, x, y)) {
      it.x0 = std::min(it.x0, x); it.x1 = std::max(it.x1, x); it.y0 = std::min(it.y0, y); it.y1 = std::max(it.y1, y); }
    items.push_back(it);
  }
  int count(int x, int y, const char* s) {
    u8g2_ClearBuffer(&one); u8g2_SetDrawColor(&one, 1); u8g2_DrawStr(&one, x, y, s);
    int n = 0; for (int i = 0; i < 1024; i++) n += __builtin_popcount(one.tile_buf_ptr[i]); return n; }
  void begin() {} void sendBuffer() {} void updateDisplayArea(int, int, int, int) {} void setPowerSave(int) {} void setContrast(int) {}
  void clearBuffer() { u8g2_ClearBuffer(&u); items.clear(); }
  void setDrawColor(int c) { color = c; }
  void setFont(const uint8_t* f) { u8g2_SetFont(&u, f); u8g2_SetFont(&one, f); }
  void drawStr(int x, int y, const char* s) {
    bool cut = x + (int)u8g2_GetStrWidth(&u, s) > 128 || count(x, y, s) != count(x, 40, s);   // fewer pixels here than mid-screen
    add(true, s, cut, [&](u8g2_t* g) { u8g2_DrawStr(g, x, y, s); }); }
  void drawHLine(int x, int y, int w) { add(false, "line", x + w > 128, [&](u8g2_t* g) { u8g2_DrawHLine(g, x, y, w); }); }
  void drawVLine(int x, int y, int h) { add(false, "line", y + h > 64, [&](u8g2_t* g) { u8g2_DrawVLine(g, x, y, h); }); }
  void drawBox(int x, int y, int w, int h) { add(false, "box", x + w > 128 || y + h > 64, [&](u8g2_t* g) { u8g2_DrawBox(g, x, y, w, h); }); }
  void drawFrame(int x, int y, int w, int h) { add(false, "frame", x + w > 128 || y + h > 64, [&](u8g2_t* g) { u8g2_DrawFrame(g, x, y, w, h); }); }
};
#undef U8G2_R0                 // the sketch passes these to the constructor, which ignores them
#define U8G2_R0 0
#define U8X8_PIN_NONE 255
