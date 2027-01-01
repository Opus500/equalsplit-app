#pragma once
#include "sim.h"
#define ESP_PARTITION_SUBTYPE_APP_OTA_0 0x10
#define ESP_PARTITION_SUBTYPE_APP_OTA_1 0x11
struct esp_partition_t { int subtype; uint32_t address, size; const char* label; };
inline const esp_partition_t* simHalf(int i) { static const esp_partition_t p[2] = {{0x10, 0x10000, 0x1E0000, "app0"}, {0x11, 0x1F0000, 0x1E0000, "app1"}}; return &p[i]; }
inline int simIdx(const esp_partition_t* p) { return p->subtype - 0x10; }
inline int esp_partition_erase_range(const esp_partition_t* p, size_t at, size_t n) { cur->t += cur->flash.eraseUs * ((n + 4095) / 4096); auto& h = cur->flash.half[simIdx(p)]; for (size_t i = at; i < at + n && i < h.size(); i++) h[i] = 0xFF; return 0; }
inline int esp_partition_read(const esp_partition_t* p, size_t at, void* d, size_t n) { cur->t += n * 0.2; auto& h = cur->flash.half[simIdx(p)]; if (at + n > h.size()) return 1; memcpy(d, &h[at], n); return 0; }
