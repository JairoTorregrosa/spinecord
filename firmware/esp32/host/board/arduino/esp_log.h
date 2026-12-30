#pragma once
#include <Arduino.h>
#define ESP_LOG_NONE 0
inline void esp_log_level_set(const char* tag, int level) { sim::logs = strcmp(tag, "*") != 0 || level != ESP_LOG_NONE; }
