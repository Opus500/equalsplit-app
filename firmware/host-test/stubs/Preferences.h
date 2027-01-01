#pragma once
#include "sim.h"
struct Preferences {
  std::string ns; bool ro = false;
  bool begin(const char* n, bool readOnly) { ns = n; ro = readOnly; if (ro) { for (auto& k : cur->nvs) if (k.first.rfind(ns + "/", 0) == 0) return true; return false; } return true; }
  void end() {}
  size_t putBytes(const char* k, const void* d, size_t n) { const uint8_t* p = (const uint8_t*)d; simOp(false); cur->nvs[ns + "/" + k].assign(p, p + n); simOp(true); return n; }
  size_t getBytes(const char* k, void* d, size_t n) { auto i = cur->nvs.find(ns + "/" + k); if (i == cur->nvs.end() || i->second.size() > n) return 0; memcpy(d, i->second.data(), i->second.size()); return i->second.size(); }
  size_t getBytesLength(const char* k) { auto i = cur->nvs.find(ns + "/" + k); return i == cur->nvs.end() ? 0 : i->second.size(); }
  void remove(const char* k) { cur->nvs.erase(ns + "/" + k); }
  void putUChar(const char* k, uint8_t v) { putBytes(k, &v, 1); }
  uint8_t getUChar(const char* k, uint8_t d) { uint8_t v; return getBytes(k, &v, 1) == 1 ? v : d; }
  void putUShort(const char* k, uint16_t v) { putBytes(k, &v, 2); }
  uint16_t getUShort(const char* k, uint16_t d) { uint16_t v; return getBytes(k, &v, 2) == 2 ? v : d; }
  void putFloat(const char* k, float v) { putBytes(k, &v, 4); }
  float getFloat(const char* k, float d) { float v; return getBytes(k, &v, 4) == 4 ? v : d; }
};
