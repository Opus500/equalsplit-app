#pragma once
#include "Arduino.h"
struct WireT { int addr = 0; void begin(int, int) {} void setClock(int) {} void beginTransmission(int a) { addr = a; } int endTransmission() { return cur->hasOled && addr == cur->oledAddr ? 0 : 2; } };
extern WireT Wire;
