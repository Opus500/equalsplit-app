#pragma once
#define WIFI_SECOND_CHAN_NONE 0
#ifdef SHARED_AIR
#include "esp_now.h"
inline int esp_wifi_set_channel(int c, int) { sharedAir.chan[cur] = c; return 0; }
#else
inline int esp_wifi_set_channel(int, int) { return 0; }
#endif
