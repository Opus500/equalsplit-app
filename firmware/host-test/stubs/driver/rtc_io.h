#pragma once
#include "../sim.h"
typedef int gpio_num_t; typedef int esp_sleep_wakeup_cause_t;
#define ESP_SLEEP_WAKEUP_EXT0 2
inline int rtc_gpio_pullup_en(gpio_num_t) { return 0; }
inline int rtc_gpio_pulldown_dis(gpio_num_t) { return 0; }
inline int rtc_gpio_deinit(gpio_num_t) { return 0; }
inline int esp_sleep_enable_ext0_wakeup(gpio_num_t, int) { return 0; }
inline esp_sleep_wakeup_cause_t esp_sleep_get_wakeup_cause() { return cur->wakeCause; }
inline void esp_deep_sleep_start() { throw Halt{"deep-sleep"}; }
