#pragma once
#include <Arduino.h>
enum nvs_open_mode_t { NVS_READONLY, NVS_READWRITE, NVS_READWRITE_PURGE };
using nvs_handle_t = int;
#define ESP_ERR_NVS_NOT_FOUND 0x1102
inline nvs_open_mode_t simNvsMode = NVS_READONLY;
inline bool simNvsSpace = false;
inline int nvs_open(const char*, nvs_open_mode_t mode, nvs_handle_t* out) {
  if (mode == NVS_READONLY && !simNvsSpace) return ESP_ERR_NVS_NOT_FOUND;
  simNvsSpace = true, simNvsMode = mode, *out = 1;
  return ESP_OK;
}
inline void nvs_close(nvs_handle_t) {}
inline int nvs_erase_key(nvs_handle_t, const char* key) {
  const auto at = sim::flash.keys.find(key);
  if (at == sim::flash.keys.end()) return ESP_ERR_NVS_NOT_FOUND;
  if (simNvsMode == NVS_READWRITE) sim::flash.attic += at->second;
  sim::flash.keys.erase(at);
  sim::flash.committed = false;
  return ESP_OK;
}
inline int nvs_set_blob(nvs_handle_t h, const char* key, const void* data, size_t n) {
  if (sim::flash.broken || simNvsMode == NVS_READONLY) return 1;
  nvs_erase_key(h, key);
  sim::flash.keys[key].assign(static_cast<const char*>(data), n);
  sim::flash.committed = false;
  return ESP_OK;
}
inline int nvs_get_blob(nvs_handle_t, const char* key, void* out, size_t* n) {
  const auto at = sim::flash.keys.find(key);
  if (at == sim::flash.keys.end()) return ESP_ERR_NVS_NOT_FOUND;
  if (at->second.size() > *n) return 1;
  *n = at->second.size();
  memcpy(out, at->second.data(), *n);
  return ESP_OK;
}
inline int nvs_purge_all(nvs_handle_t) {
  sim::flash.attic.clear();
  return ESP_OK;
}
inline int nvs_commit(nvs_handle_t) {
  sim::flash.committed = true;
  return ESP_OK;
}
