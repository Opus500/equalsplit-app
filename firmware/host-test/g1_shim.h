// Names test_gate.cpp uses that gate-g1 does not have (it has no ARM, power saving or
// battery). Only so the file compiles against it; the scenarios that need them do not run.
bool appArmed = false, lunaWaking = false, lunaLow = false;
uint16_t battMv = 0; float battCal = 1; uint8_t hwRev = 2;
void hwRevLoad() {}
bool battLow = false;             // no battery sense on that board
