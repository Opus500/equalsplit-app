#pragma once
#include "Arduino.h"
struct WireT { void begin(int, int) {} void setClock(int) {} void beginTransmission(int) {} int endTransmission() { return cur->hasOled ? 0 : 2; } };
extern WireT Wire;
