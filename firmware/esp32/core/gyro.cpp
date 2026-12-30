#include <algorithm>
#include <cmath>

#include "core.h"

namespace sc {
namespace {
constexpr uint64_t kWindowUs = 400000;
constexpr int kWindowSamples = 60;   // a window with fewer has holes
constexpr float kSteady = 1.5f;      // deg/s from the lowest to the highest rate of a robot at rest
constexpr float kMaxBias = 20;       // deg/s, the sensor's worst zero-rate output
constexpr float kMaxDrift = 1;       // deg/s a known bias may move between two windows
}  // namespace

void Gyro::sense(Hal* hal, int sensor, bool upside_down, bool still, uint64_t now) {
  if (state_ == State::Probing) {
    const Progress p = hal->gyroProbe(sensor);
    if (p == Progress::Pending) return;
    state_ = p == Progress::Done ? State::Calibrating : State::Absent;
    sample_us_ = now;
  }
  if (state_ == State::Absent) return;
  GyroSample s;
  while (hal->gyroSample(sensor, &s)) {
    const float raw = upside_down ? -s.rate_deg_s : s.rate_deg_s;
    if (s.t_us > sample_us_) {
      const float rate = raw - bias_;
      // across a hole nobody knows what the robot did: the heading continues from where it was
      if (state_ == State::Ready && s.t_us - sample_us_ <= 100000)
        angle_ += static_cast<double>((rate + rate_) / 2) * static_cast<double>(s.t_us - sample_us_) * 1e-6;
      rate_ = rate;
      sample_us_ = s.t_us;
    }
    window(raw, still, s.t_us);
  }
}

void Gyro::window(float raw, bool still, uint64_t t) {
  if (!still) {
    n_ = 0;
    return;
  }
  if (n_ == 0) window_us_ = t, sum_ = 0, min_ = max_ = raw;
  n_++, sum_ += raw, min_ = std::min(min_, raw), max_ = std::max(max_, raw);
  if (max_ - min_ > kSteady) {
    n_ = 0;
    return;
  }
  if (t - window_us_ < kWindowUs) return;
  const float mean = sum_ / static_cast<float>(n_);
  const bool first = state_ == State::Calibrating;
  if (n_ >= kWindowSamples && (first ? std::fabs(mean) < kMaxBias : std::fabs(mean - bias_) < kMaxDrift)) {
    bias_ = mean;
    rate_ = raw - bias_;
    state_ = State::Ready;
  }
  n_ = 0;
}

double Gyro::heading(uint64_t now) const {
  // samples come late: the angle at this instant
  const uint64_t age = now > sample_us_ ? std::min<uint64_t>(now - sample_us_, 20000) : 0;
  return angle_ + static_cast<double>(rate_) * static_cast<double>(age) * 1e-6;
}

}  // namespace sc
