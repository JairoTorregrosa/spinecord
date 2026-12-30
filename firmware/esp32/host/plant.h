// The fake robot of PROTOCOL.md: two wheels with lag, a body that turns, and what the sensors see of them.
#pragma once
#include <cmath>
#include <cstdint>

namespace host {

constexpr double kPi = 3.14159265358979323846;
constexpr double kStepS = 0.001;
constexpr double kRated = 1200, kLagS = 0.080, kCoastS = 0.600, kBrakeS = 0.060;
constexpr double kWheelCm = 6.5, kTrackCm = 13.8, kGyroBias = 1.5;
constexpr double kHandS = 0.2;  // how long a turn by hand takes

struct Shaft {
  double deg = 0, speed = 0;  // of the output shaft, in its own positive direction
  double rated = kRated;
  bool blocked = false;
  double dead_duty = 0.15;  // the power under which it does not turn
  double pushed = 0;        // somebody turns the wheel at this speed, whatever the motor does

  /** One step under the levels of the driver's two inputs (duty 0 to 1). */
  void step(double in1, double in2) {
    const double before = speed;
    const auto slow = [&](double seconds) {
      const double less = rated / seconds * kStepS;
      speed = std::fabs(speed) <= less ? 0 : speed - std::copysign(less, speed);
    };
    const double power = in1 - in2;
    if (pushed != 0) speed = pushed;
    else if (blocked) speed = 0;
    else if (in1 >= 1 && in2 >= 1) slow(kBrakeS);
    else if (power == 0 || std::fabs(power) < dead_duty - 1e-6) slow(kCoastS);
    else speed += (power * rated - speed) * (1 - std::exp(-kStepS / kLagS));
    deg += blocked ? 0 : (before + speed) / 2 * kStepS;
  }
};

struct Body {
  double heading = 0, rate = 0;  // counter-clockwise, deg and deg/s
  double wall_cm = 100;
  bool wall = true;
  double slip = 0;
  double right_wheel = 1;  // the right wheel's size, as a share of the left one's
  double spin = 0;         // a turntable under the robot, deg/s
  double hand_rate = 0, hand_left_s = 0;

  /** `left`, `right`: wheel speeds in deg/s, positive forward. */
  void step(double left, double right) {
    const double grip = 1 - slip;
    right *= right_wheel;
    rate = (right - left) * kWheelCm / 2 / kTrackCm * grip;
    rate += spin;
    if (hand_left_s > 0) rate += hand_rate, hand_left_s -= kStepS;
    heading += rate * kStepS;
    if (wall) wall_cm = std::fmax(0, wall_cm - (left + right) / 2 * kPi / 180 * kWheelCm / 2 * grip * kStepS);
  }
};

}  // namespace host
