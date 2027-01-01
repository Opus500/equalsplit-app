#pragma once
// The flash and the bootloader's rules, as documented for ESP-IDF 5.5 with rollback on. The real
// ones are tested by scripts/verify-update-emu.mjs on Espressif's emulator.
#include "esp_partition.h"
typedef uint32_t esp_ota_handle_t; typedef uint32_t esp_ota_img_states_t; struct esp_app_desc_t { char version[32]; };
#define ESP_OTA_IMG_NEW 0u
#define ESP_OTA_IMG_PENDING_VERIFY 1u
#define ESP_OTA_IMG_VALID 2u
#define ESP_OTA_IMG_INVALID 3u
#define ESP_OTA_IMG_ABORTED 4u
#define OTA_WITH_SEQUENTIAL_WRITES 0xfffffffe
// a pretend image: 0xE9 first, and the last 4 bytes are the sum of the rest
inline uint32_t simSum(const uint8_t* d, size_t n) { uint32_t s = 1; for (size_t i = 0; i < n; i++) s = s * 31 + d[i]; return s; }
inline bool simImageOk(const std::vector<uint8_t>& h) { if (h.size() < 1024 || h[0] != 0xE9) return false; uint32_t s; memcpy(&s, &h[h.size() - 4], 4); return s == simSum(h.data(), h.size() - 4); }
inline const esp_partition_t* esp_ota_get_running_partition() { return simHalf(cur->flash.running); }
inline const esp_partition_t* esp_ota_get_next_update_partition(const esp_partition_t*) { return simHalf(cur->flash.running ^ 1); }
inline int esp_ota_get_partition_description(const esp_partition_t* p, esp_app_desc_t*) { auto& h = cur->flash.half[simIdx(p)]; return h.size() && h[0] == 0xE9 ? 0 : 1; }
inline int esp_ota_get_state_partition(const esp_partition_t* p, esp_ota_img_states_t* s) { *s = cur->flash.state[simIdx(p)]; return 0; }
inline int esp_ota_begin(const esp_partition_t* p, size_t, esp_ota_handle_t* h) { FlashSim& f = cur->flash; if (simIdx(p) == f.running || f.state[f.running] == 1) return 1; f.half[simIdx(p)].clear(); f.writing = true; *h = 1; return 0; }
inline int esp_ota_write(esp_ota_handle_t, const void* d, size_t n) { FlashSim& f = cur->flash; if (!f.writing) return 1; cur->t += f.eraseUs + f.writeUs; f.writes++; if (f.fail && f.writes == f.fail) return 1; simOp(false); auto& h = f.half[f.running ^ 1]; h.insert(h.end(), (const uint8_t*)d, (const uint8_t*)d + n); simOp(true); return 0; }
inline int esp_ota_abort(esp_ota_handle_t) { bool w = cur->flash.writing; cur->flash.writing = false; return w ? 0 : 1; }
inline int esp_ota_end(esp_ota_handle_t) { FlashSim& f = cur->flash; if (!f.writing) return 1; f.writing = false; return simImageOk(f.half[f.running ^ 1]) ? 0 : 1; }
inline int esp_ota_set_boot_partition(const esp_partition_t* p) { FlashSim& f = cur->flash; int i = simIdx(p); if (!simImageOk(f.half[i])) return 1; simOp(false); f.boot = i; f.state[i] = ESP_OTA_IMG_NEW; simOp(true); return 0; }
inline int esp_ota_mark_app_valid_cancel_rollback() { cur->t += cur->flash.eraseUs; simOp(false); cur->flash.state[cur->flash.running] = ESP_OTA_IMG_VALID; simOp(true); return 0; }
inline void esp_restart() { throw Halt{"restart"}; }
inline int esp_ota_mark_app_invalid_rollback_and_reboot() { FlashSim& f = cur->flash; if (!simImageOk(f.half[f.running ^ 1])) return 1; f.state[f.running] = ESP_OTA_IMG_INVALID; f.boot = f.running ^ 1; throw Halt{"restart"}; }
