#pragma once
#include <Arduino.h>
inline void esp_fill_random(void* out, size_t n) {
  static uint8_t next = 1;
  for (size_t i = 0; i < n; i++) static_cast<uint8_t*>(out)[i] = next += 37;
}
