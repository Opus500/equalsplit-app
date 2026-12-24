#pragma once
#include "sim.h"
inline int esp_efuse_mac_get_default(uint8_t* m) { memcpy(m, cur->mac, 6); return 0; }
