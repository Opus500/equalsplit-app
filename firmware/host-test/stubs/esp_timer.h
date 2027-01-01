#pragma once
#include "sim.h"
typedef void* esp_timer_handle_t; struct esp_timer_create_args_t { void (*callback)(void*); void* arg; int dispatch_method; const char* name; bool skip_unhandled_events; };
inline int esp_timer_create(const esp_timer_create_args_t* a, esp_timer_handle_t* h) { cur->hungFn = a->callback; *h = (void*)1; return 0; }
inline int esp_timer_start_once(esp_timer_handle_t, uint64_t us) { cur->hungAt = cur->t + (double)us; return 0; }
inline int esp_timer_stop(esp_timer_handle_t) { cur->hungAt = 0; return 0; }
inline int esp_timer_delete(esp_timer_handle_t) { return 0; }
