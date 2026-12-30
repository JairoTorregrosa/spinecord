// The robot as the computer describes it in `hello`, validated for this chip.
#pragma once
#include <cstdint>

#include "json.h"

namespace sc {

constexpr int kMaxMotors = 4;
constexpr int kMaxSensors = 8;
constexpr int kMaxGyros = 2;
constexpr int kMaxOpMs = 3000;
constexpr int kNameCap = 25;  // 24 characters and a NUL
constexpr int kPins = 40;

struct MotorConfig {
  char name[kNameCap];
  uint8_t in1, in2;
  bool quadrature;
  uint8_t a, b;  // a single channel uses `a`
  int32_t counts_per_turn;  // of the output shaft, `edges` included
  uint8_t edges;
  float rated_deg_s;
  float min_duty_pct;
  bool invert;
  double resolution() const { return 360.0 / counts_per_turn; }
};

struct SensorConfig {
  enum class Type : uint8_t { Ultrasonic, Gyro, Touch, Analog };
  enum class Pull : uint8_t { None, Up, Down };
  char name[kNameCap];
  Type type;
  uint8_t pin;   // trig, sda, or the only pin
  uint8_t pin2;  // echo, scl
  uint8_t address;
  bool upside_down;
  Pull pull;
  bool active_low;
};

struct Config {
  float max_speed_pct;
  int max_op_ms;
  int motors, sensors;
  MotorConfig motor[kMaxMotors];
  SensorConfig sensor[kMaxSensors];
  int left, right;  // motor indexes, -1 without a pair
  int heading;      // sensor index, or -1
  bool battery;
  uint8_t battery_pin;
  float battery_ratio, battery_low_v;
  uint64_t strapping;  // pins in use that deserve a warning, one bit each
  bool uart_pins;      // GPIO 1 or 3 is in use: the serial port gives way
};

/** False with a message that names the field in `error`. `serial`: the client talks over GPIO 1 and 3. */
bool readConfig(const Json& json, Json::Ref root, bool serial, Config* out, char* error, size_t errorCap);

}  // namespace sc
