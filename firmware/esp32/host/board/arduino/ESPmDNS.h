#pragma once
#include <Arduino.h>
class SimMdns {
 public:
  bool begin(const char* name) {
    sim::radio.mdns = name;
    return true;
  }
  bool addService(const char*, const char*, int port) {
    sim::radio.service_port = port;
    return true;
  }
  void end() { sim::radio.mdns.clear(); }
};
inline SimMdns MDNS;
