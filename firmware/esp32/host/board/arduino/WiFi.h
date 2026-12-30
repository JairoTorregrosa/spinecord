#pragma once
#include <Arduino.h>
#define WIFI_MODE_NULL 0
#define WIFI_STA 1
#define WL_CONNECTED 3
class SimWiFi {
 public:
  void persistent(bool on) {
    if (mode_) sim::fatal("WiFi.persistent after the radio started");
    sim::radio.persistent = on;
  }
  void setHostname(const char* name) { sim::radio.host = name; }
  bool mode(int mode) {
    sim::radio.touched = true, mode_ = mode;
    return true;
  }
  int getMode() { return mode_; }
  void setSleep(bool) {}
  void setAutoReconnect(bool) {}
  void begin(const char* ssid, const char* password) {
    sim::radio.ssid = ssid, sim::radio.password = password ? password : "(open)", sim::radio.begins++;
  }
  int status() { return sim::radio.connected ? WL_CONNECTED : 0; }
  uint32_t localIP() { return 192u | 0u << 8 | 2u << 16 | 10u << 24; }
  void reconnect() { sim::radio.reconnects++; }
  void disconnect(bool) { sim::radio.left = true, sim::radio.connected = false, mode_ = 0; }

 private:
  int mode_ = 0;
};
inline SimWiFi WiFi;
