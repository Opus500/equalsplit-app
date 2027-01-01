#pragma once
#include "sim.h"
typedef int esp_err_t; typedef int esp_now_send_status_t; struct wifi_tx_info_t {};
#define ESP_OK 0
struct esp_now_recv_info_t { uint8_t* src_addr; };
struct esp_now_peer_info_t { uint8_t peer_addr[6]; int channel; bool encrypt; };
inline int esp_now_init() { return 0; }
#define ESP_NOW_SEND_SUCCESS 0
inline int esp_now_register_send_cb(void (*f)(const wifi_tx_info_t*, esp_now_send_status_t)) { if (!cur->sendFails) f(nullptr, ESP_NOW_SEND_SUCCESS); return 0; }
inline int esp_now_register_recv_cb(void (*f)(const esp_now_recv_info_t*, const uint8_t*, int)) { cur->recv = f; return 0; }
inline int esp_now_add_peer(const esp_now_peer_info_t*) { return 0; }
#ifndef SHARED_AIR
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
#else
// For test_sets.cpp: many gates on three channels. One channel carries one frame at a time.
// A sender that finds it busy waits and backs off 0-31 slots of 20 us. Two frames that
// overlap (started in the same slot, or the sender did not hear the other) are both lost.
struct SharedAir {
  std::map<GateSim*, int> chan; std::map<GateSim*, double> own;   // own: when this gate's last frame ends
  struct Tx { double start = -1e9, end = -1e9; long n = 0; }; std::map<int, Tx> last;
  std::map<GateSim*, std::pair<double, double>> black;   // each gate's current or next blackout
  std::map<int, double> airUs; double leak = 0, burst = 0, hidden = 0; long sent = 0, collided = 0;
  bool deaf(GateSim* g, double t) {
    if (burst <= 0) return false;
    auto& b = black[g];
    while (t >= b.second) { double len = 20000 + rnd01() * 60000, gap = -std::log(1 - rnd01()) * 50000 * (1 - burst) / burst; b = {b.second + gap, b.second + gap + len}; }
    return t >= b.first;
  }
};
extern SharedAir sharedAir;
inline int esp_now_send(const uint8_t*, const uint8_t* d, size_t n) {
  SharedAir& A = sharedAir; const int c = A.chan[cur]; SharedAir::Tx& L = A.last[c];
  cur->t += cur->radioUs;
  const double dur = 192 + (43 + n) * 8.0;
  double start = cur->t + 50 + (int)(rnd01() * 32) * 20.0;
  if (start > L.start + 20 && start < L.end && rnd01() >= A.hidden) start = L.end + 50 + (int)(rnd01() * 32) * 20.0;
  if (start < A.own[cur] + 50) start = A.own[cur] + 50 + (int)(rnd01() * 32) * 20.0;   // one radio: its frames queue
  A.own[cur] = start + dur; A.sent++; A.airUs[c] += dur;
  bool dead = start < L.end && start + dur > L.start;
  if (dead) {                                 // take the other one back from every gate
    A.collided++;
    for (GateSim* g : gates) for (auto it = g->air.begin(); it != g->air.end();) it = it->tx == L.n ? g->air.erase(it) : it + 1;
  }
  if (start + dur > L.end) { L.start = start; L.end = start + dur; } L.n = A.sent;
  if (dead) return 0;
  for (GateSim* g : gates) {
    if (g == cur || rnd01() < g->loss) continue;
    if (A.chan[g] != c && rnd01() >= A.leak) continue;
    if (A.deaf(g, start)) continue;
    Radio r; r.t = start + dur + 100; r.tx = A.sent; memcpy(r.src, cur->mac, 6); r.d.assign(d, d + n);
    auto it = g->air.end(); while (it != g->air.begin() && std::prev(it)->t > r.t) --it; g->air.insert(it, r);
  }
  return 0;
}
#endif
