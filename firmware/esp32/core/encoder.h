// Encoder decoding, called from the pin interrupts: integers only, no locks, no library calls.
#pragma once
#include <cstdint>

#ifndef SC_ISR
#define SC_ISR inline __attribute__((always_inline))
#endif

namespace sc {

/** What a wheel's encoder has seen. Quadrature counts have the sign of the shaft; a single channel only grows. */
struct EncoderCount {
  int32_t count;
  uint64_t last_us;  // time of the last count, 0 before the first
};

/** One channel. A slot's edge that bounces, or a spike, is rejected: a count needs the opposite level to have
 *  lasted `min_us` before it, and to come `min_us` after the previous count. */
class SingleEncoder {
 public:
  void begin(int edges, uint32_t min_us, bool level) {
    edges_ = edges, min_us_ = min_us, stable_ = level, raw_ = level, raw_us_ = 0, c_ = {0, 0};
  }
  /** On every edge of the pin, with the level after it. */
  SC_ISR void edge(bool level, uint64_t now) {
    settle(now);
    if (level != raw_) raw_ = level, raw_us_ = now;
  }
  /** Accepts a level that lasted: called on edges and on every control tick, so that the last edge counts too. */
  SC_ISR void settle(uint64_t now) {
    if (raw_ == stable_ || now - raw_us_ < min_us_) return;
    stable_ = raw_;
    if (stable_ || edges_ == 2) c_.count++, c_.last_us = raw_us_;
  }
  EncoderCount read() const { return c_; }

 private:
  int edges_ = 1;
  uint32_t min_us_ = 0;
  bool stable_ = false, raw_ = false;
  uint64_t raw_us_ = 0;
  EncoderCount c_{0, 0};
};

/** Two channels, every edge counted. A leading B turns forward. A double step (a missed edge) is dropped. */
class QuadratureEncoder {
 public:
  void begin(bool a, bool b) { state_ = pack(a, b), c_ = {0, 0}; }
  SC_ISR void edge(bool a, bool b, uint64_t now) {
    const unsigned next = pack(a, b);
    // the place of each state on the Gray cycle 00, 01, 11, 10
    const unsigned from = state_ ^ (state_ >> 1), to = next ^ (next >> 1), step = (to - from) & 3u;
    state_ = next;
    if (step == 3) c_.count++, c_.last_us = now;
    if (step == 1) c_.count--, c_.last_us = now;
  }
  EncoderCount read() const { return c_; }

 private:
  static SC_ISR unsigned pack(bool a, bool b) { return (a ? 2u : 0u) | (b ? 1u : 0u); }
  unsigned state_ = 0;
  EncoderCount c_{0, 0};
};

/** The shortest time a real level of a slotted disc lasts: a sixth of a slot period at 1.5 times the rated speed. */
inline uint32_t glitchUs(float rated_deg_s, int counts_per_turn, int edges) {
  const float slots_per_s = rated_deg_s * 1.5f / 360.0f * static_cast<float>(counts_per_turn) / static_cast<float>(edges);
  const float us = 1e6f / slots_per_s / 6.0f;
  return us > 5000 ? 5000u : static_cast<uint32_t>(us);
}

}  // namespace sc
