#pragma once
#include <Arduino.h>
struct esp_task_wdt_config_t {
  uint32_t timeout_ms, idle_core_mask;
  bool trigger_panic;
};
inline int esp_task_wdt_reconfigure(const esp_task_wdt_config_t* c) {
  sim::watchdog.timeout_ms = c->timeout_ms, sim::watchdog.panic = c->trigger_panic;
  return ESP_OK;
}
inline int esp_task_wdt_add(void*) {
  sim::watchdog.task = sim::running->name, sim::watchdog.fed = sim::now;
  return ESP_OK;
}
inline void esp_task_wdt_reset() {
  sim::watchdog.longest = std::max(sim::watchdog.longest, sim::now - sim::watchdog.fed);
  sim::watchdog.fed = sim::now;
}
