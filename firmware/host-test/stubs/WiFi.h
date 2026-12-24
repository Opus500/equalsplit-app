#pragma once
#include "Arduino.h"
#define WIFI_STA 1
struct WiFiT { void mode(int) {} void setSleep(bool) {} };
extern WiFiT WiFi;
