#pragma once
#include <Arduino.h>
class TwoWire {
 public:
  bool begin(int sda, int, uint32_t hz) {
    if (hz != 400000) sim::fatal("the I2C bus runs at 400 kHz");
    if (on_) sim::fatal("an I2C bus started twice");
    on_ = true, sda_ = sda, timeout_ms_ = 50;
    return true;
  }
  bool end() {
    on_ = false;
    return true;
  }
  void setTimeOut(uint16_t ms) { timeout_ms_ = ms; }
  void beginTransmission(uint8_t address) { address_ = address, sent_.clear(); }
  size_t write(uint8_t byte) {
    sent_ += static_cast<char>(byte);
    return 1;
  }
  uint8_t endTransmission(bool stop = true) {
    if (!stop) return 0;  // the bytes go out with the read that follows
    sim::Mpu* const chip = find();
    if (!chip) return 2;
    if (sent_.size() == 2) chip->regs[sent_[0] & 127] = static_cast<uint8_t>(sent_[1]);
    return 0;
  }
  size_t requestFrom(uint8_t, size_t n) {
    sim::Mpu* const chip = find();
    if (!chip) return 0;
    const float scale = chip->regs[0x1B] == 0x10 ? 32.8f : 131.0f;
    const int z = chip->regs[0x6B] & 0x40 ? 0 : static_cast<int>(chip->rate * scale);
    chip->regs[0x47] = static_cast<uint8_t>(z >> 8), chip->regs[0x48] = static_cast<uint8_t>(z);
    got_.assign(reinterpret_cast<const char*>(chip->regs) + (sent_[0] & 127), n);
    return n;
  }
  int read() {
    const int byte = static_cast<uint8_t>(got_[0]);
    got_.erase(0, 1);
    return byte;
  }

 private:
  sim::Mpu* find() {
    if (!on_) sim::fatal("I2C used while it is off");
    if (timeout_ms_ > 5) sim::fatal("a loose wire would hold the gyro task longer than 5 ms");
    const auto at = sim::mpus.find({sda_, address_});
    return at == sim::mpus.end() || !at->second.present ? nullptr : &at->second;
  }
  bool on_ = false;
  int sda_ = -1, timeout_ms_ = 0;
  uint8_t address_ = 0;
  std::string sent_, got_;
};
inline TwoWire Wire, Wire1;
