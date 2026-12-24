#pragma once
#include "sim.h"
#define ESP_PWR_LVL_P9 9
namespace NIMBLE_PROPERTY { enum { WRITE = 1, NOTIFY = 2 }; }
struct NimBLEConnInfo { uint16_t getConnHandle() { return 1; } };
struct NimBLEServer; struct NimBLECharacteristic;
struct NimBLEServerCallbacks { virtual void onConnect(NimBLEServer*, NimBLEConnInfo&) {} virtual void onDisconnect(NimBLEServer*, NimBLEConnInfo&, int) {} virtual ~NimBLEServerCallbacks() {} };
struct NimBLECharacteristicCallbacks { virtual void onWrite(NimBLECharacteristic*, NimBLEConnInfo&) {} virtual ~NimBLECharacteristicCallbacks() {} };
struct NimBLECharacteristic {
  std::vector<uint8_t> v;
  void setCallbacks(NimBLECharacteristicCallbacks* c) { cur->ccb = c; }
  std::string getValue() { return cur->cmdValue; }
  void setValue(const uint8_t* d, size_t n) { v.assign(d, d + n); }
  void notify() { cur->t += cur->notifyUs; cur->notes.push_back({cur->t, v}); }
};
struct NimBLEService { NimBLECharacteristic* createCharacteristic(const char*, int) { return new NimBLECharacteristic(); } void start() {} };
struct NimBLEServer { void setCallbacks(NimBLEServerCallbacks* c) { cur->scb = c; } NimBLEService* createService(const char*) { return new NimBLEService(); } void updateConnParams(int, int, int, int, int) {} };
struct NimBLEAdvertisementData { void setName(const char*) {} void setManufacturerData(const uint8_t*, size_t) {} };
struct NimBLEAdvertising { void addServiceUUID(const char*) {} void setScanResponseData(NimBLEAdvertisementData&) {} void enableScanResponse(bool) {} };
struct NimBLEDevice {
  static void init(const char*) {} static void setPower(int) {}
  static NimBLEServer* createServer() { static NimBLEServer s; return &s; } static NimBLEServer* getServer() { return createServer(); }
  static NimBLEAdvertising* getAdvertising() { static NimBLEAdvertising a; return &a; }
  static void startAdvertising() { cur->advertising = true; }
};
