#pragma once
#include "sim.h"
typedef int esp_err_t; typedef int esp_now_send_status_t; struct wifi_tx_info_t {};
#define ESP_OK 0
struct esp_now_recv_info_t { uint8_t* src_addr; };
struct esp_now_peer_info_t { uint8_t peer_addr[6]; int channel; bool encrypt; };
inline int esp_now_init() { return 0; }
inline int esp_now_register_send_cb(void (*)(const wifi_tx_info_t*, esp_now_send_status_t)) { return 0; }
inline int esp_now_register_recv_cb(void (*f)(const esp_now_recv_info_t*, const uint8_t*, int)) { cur->recv = f; return 0; }
inline int esp_now_add_peer(const esp_now_peer_info_t*) { return 0; }
// Air time of a 14-byte broadcast at 1 Mbit/s is about 0.65 ms; add channel access and
// the receive callback and it is 0.7 to 1.3 ms. The cost of the call is an assumption.
inline int esp_now_send(const uint8_t*, const uint8_t* d, size_t n) {
  cur->t += cur->radioUs;
  for (GateSim* g : gates) {
    if (g == cur || rnd01() < g->loss) continue;
    Radio r; r.t = cur->t + 700 + rnd01() * 600 + (g->radioLateP && rnd01() < g->radioLateP ? rnd01() * g->radioLateUs : 0); memcpy(r.src, cur->mac, 6); r.d.assign(d, d + n); g->air.push_back(r);
  }
  return 0;
}
