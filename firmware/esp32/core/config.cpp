#include "config.h"

#include <cmath>
#include <cstdarg>
#include <cstdio>
#include <cstring>

namespace sc {
namespace {
using Type = Json::Type;
using Ref = Json::Ref;

constexpr uint64_t bit(int pin) { return uint64_t{1} << pin; }
constexpr uint64_t kInputOnly = bit(34) | bit(35) | bit(36) | bit(37) | bit(38) | bit(39);
constexpr uint64_t kFlash = bit(6) | bit(7) | bit(8) | bit(9) | bit(10) | bit(11);
constexpr uint64_t kMissing = bit(20) | bit(24) | bit(28) | bit(29) | bit(30) | bit(31);
constexpr uint64_t kStrapping = bit(0) | bit(2) | bit(5) | bit(12) | bit(15);
constexpr uint64_t kUart = bit(1) | bit(3);
constexpr uint64_t kAdc1 = kInputOnly | bit(32) | bit(33);

/** Reads fields and stops at the first problem. */
class Reader {
 public:
  Reader(const Json& json, bool serial, Config* out, char* error, size_t cap)
      : j(json), c(*out), serial_(serial), error_(error), cap_(cap) {}

  bool fail(const char* format, ...) __attribute__((format(printf, 2, 3))) {
    va_list args;
    va_start(args, format);
    vsnprintf(error_, cap_, format, args);
    va_end(args);
    return false;
  }

  /** `known`: the field names, each between spaces. */
  bool object(Ref r, const char* where, const char* known) {
    if (!j.is(r, Type::Object)) return fail("%s: expected an object", where);
    Ref k = j.first(r);
    for (int i = 0; i < j.size(r); i++) {
      char name[34] = " ";
      if (!j.string(k, name + 1, 31)) return fail("%s: unknown field", where);
      strcat(name, " ");
      if (strchr(name + 1, ' ') != name + strlen(name) - 1 || !strstr(known, name))
        return fail("%s: unknown field \"%.*s\"", where, static_cast<int>(strlen(name)) - 2, name + 1);
      k = j.next(j.next(k));
    }
    return true;
  }

  bool number(Ref parent, const char* where, const char* key, double lo, double hi, float* out) {
    const double v = j.number(j.get(parent, key));
    if (!std::isfinite(v) || v < lo || v > hi) return fail("%s.%s: expected a number from %g to %g", where, key, lo, hi);
    *out = static_cast<float>(v);
    return true;
  }
  bool integer(Ref parent, const char* where, const char* key, int lo, int hi, int* out) {
    int64_t v = 0;
    if (!j.isInteger(j.get(parent, key), lo, hi, &v))
      return fail("%s.%s: expected a whole number from %d to %d", where, key, lo, hi);
    *out = static_cast<int>(v);
    return true;
  }
  bool flag(Ref parent, const char* where, const char* key, bool absent, bool* out) {
    const Ref r = j.get(parent, key);
    if (r != Json::none && !j.isBool(r)) return fail("%s.%s: expected true or false", where, key);
    *out = r == Json::none ? absent : j.is(r, Type::True);
    return true;
  }

  enum class Use { Input, PulledInput, Output, Bus, Analog };
  bool pin(Ref parent, const char* where, const char* key, Use use, uint8_t* out) {
    int p = 0;
    if (!integer(parent, where, key, 0, kPins - 1, &p)) return false;
    if (kMissing & bit(p)) return fail("%s.%s: the ESP32 has no GPIO %d", where, key, p);
    if (kFlash & bit(p)) return fail("%s.%s: GPIO %d belongs to the flash memory", where, key, p);
    if ((use == Use::Output || use == Use::Bus) && (kInputOnly & bit(p)))
      return fail("%s.%s: GPIO %d is input only", where, key, p);
    if (use == Use::PulledInput && (kInputOnly & bit(p)))
      return fail("%s.pull: GPIO %d has no internal pull resistor", where, p);
    if (use == Use::Analog && !(kAdc1 & bit(p)))
      return fail("%s.%s: GPIO %d cannot be read while Wi-Fi is on; analog pins are 32 to 39", where, key, p);
    if (serial_ && (kUart & bit(p))) return fail("%s.%s: GPIO %d is the serial port in use", where, key, p);
    if (used_ & bit(p)) return fail("%s.%s: GPIO %d is used twice", where, key, p);
    used_ |= bit(p);
    if (kStrapping & bit(p)) c.strapping |= bit(p);
    if (kUart & bit(p)) c.strapping |= bit(p), c.uart_pins = true;
    *out = static_cast<uint8_t>(p);
    return true;
  }

  bool name(Ref key, const char* where, char* out) {
    if (!j.string(key, out, kNameCap)) return fail("%s: a name has 1 to %d characters", where, kNameCap - 1);
    const char first = out[0];
    bool ok = (first >= 'a' && first <= 'z') || (first >= 'A' && first <= 'Z');
    for (const char* p = out; *p; p++)
      ok = ok && ((*p >= 'a' && *p <= 'z') || (*p >= 'A' && *p <= 'Z') || (*p >= '0' && *p <= '9') || *p == '_' ||
                  *p == '-');
    if (!ok) return fail("%s: a name starts with a letter and holds letters, digits, \"_\" and \"-\"", where);
    if (!strcmp(out, "pair") || !strcmp(out, "battery")) return fail("%s: the name \"%s\" is taken", where, out);
    for (int i = 0; i < c.motors; i++)
      if (c.motor[i].name != out && !strcmp(c.motor[i].name, out)) return fail("%s: two devices named \"%s\"", where, out);
    for (int i = 0; i < c.sensors; i++)
      if (c.sensor[i].name != out && !strcmp(c.sensor[i].name, out)) return fail("%s: two devices named \"%s\"", where, out);
    return true;
  }

  bool motor(Ref key) {
    MotorConfig& m = c.motor[c.motors];
    if (!name(key, "hardware.motors", m.name)) return false;
    char at[80];
    snprintf(at, sizeof at, "hardware.motors.%s", m.name);
    const Ref r = j.next(key);
    if (!object(r, at, " in1 in2 encoder rated_deg_s min_duty_pct invert ")) return false;
    if (!pin(r, at, "in1", Use::Output, &m.in1) || !pin(r, at, "in2", Use::Output, &m.in2)) return false;
    if (!number(r, at, "rated_deg_s", 1, 100000, &m.rated_deg_s)) return false;
    m.min_duty_pct = kDefaultMinDuty;
    if (j.get(r, "min_duty_pct") != Json::none && !number(r, at, "min_duty_pct", 0, 90, &m.min_duty_pct)) return false;
    if (!flag(r, at, "invert", false, &m.invert)) return false;

    const Ref e = j.get(r, "encoder");
    strcat(at, ".encoder");
    m.quadrature = j.get(e, "a") != Json::none || j.get(e, "b") != Json::none;
    if (!object(e, at, m.quadrature ? " a b counts_per_rev " : " pin counts_per_rev edges ")) return false;
    int counts = 0;
    if (!integer(e, at, "counts_per_rev", 1, 100000, &counts)) return false;
    int edges = 1;
    if (m.quadrature) {
      if (!pin(e, at, "a", Use::Input, &m.a) || !pin(e, at, "b", Use::Input, &m.b)) return false;
    } else {
      if (!pin(e, at, "pin", Use::Input, &m.a)) return false;
      if (j.get(e, "edges") != Json::none && !integer(e, at, "edges", 1, 2, &edges)) return false;
    }
    m.edges = static_cast<uint8_t>(edges);
    m.counts_per_turn = counts * edges;
    c.motors++;
    return true;
  }

  bool sensor(Ref key) {
    SensorConfig& s = c.sensor[c.sensors];
    if (!name(key, "hardware.sensors", s.name)) return false;
    char at[64];
    snprintf(at, sizeof at, "hardware.sensors.%s", s.name);
    const Ref r = j.next(key);
    const Ref type = j.get(r, "type");
    if (j.equals(type, "hc-sr04")) {
      s.type = SensorConfig::Type::Ultrasonic;
      if (!object(r, at, " type trig echo ") || !pin(r, at, "trig", Use::Output, &s.pin) ||
          !pin(r, at, "echo", Use::Input, &s.pin2))
        return false;
    } else if (j.equals(type, "mpu6050")) {
      s.type = SensorConfig::Type::Gyro;
      if (!object(r, at, " type sda scl address up ") || !gyro(r, at, s)) return false;
    } else if (j.equals(type, "digital")) {
      s.type = SensorConfig::Type::Touch;
      if (!object(r, at, " type pin pull active ")) return false;
      const Ref pull = j.get(r, "pull"), active = j.get(r, "active");
      if (j.equals(pull, "up")) s.pull = SensorConfig::Pull::Up;
      else if (j.equals(pull, "down")) s.pull = SensorConfig::Pull::Down;
      else if (pull != Json::none) return fail("%s.pull: expected \"up\" or \"down\"", at);
      if (active != Json::none && !j.equals(active, "low") && !j.equals(active, "high"))
        return fail("%s.active: expected \"low\" or \"high\"", at);
      s.active_low = active == Json::none ? s.pull != SensorConfig::Pull::Down : j.equals(active, "low");
      if (!pin(r, at, "pin", pull == Json::none ? Use::Input : Use::PulledInput, &s.pin)) return false;
    } else if (j.equals(type, "analog")) {
      s.type = SensorConfig::Type::Analog;
      if (!object(r, at, " type pin ") || !pin(r, at, "pin", Use::Analog, &s.pin)) return false;
    } else {
      return fail("%s.type: expected \"hc-sr04\", \"mpu6050\", \"digital\" or \"analog\"", at);
    }
    c.sensors++;
    return true;
  }

  bool gyro(Ref r, const char* at, SensorConfig& s) {
    int address = 0x68;
    if (j.get(r, "address") != Json::none && !integer(r, at, "address", 0x68, 0x69, &address)) return false;
    s.address = static_cast<uint8_t>(address);
    const Ref up = j.get(r, "up");
    if (up != Json::none && !j.equals(up, "z") && !j.equals(up, "-z"))
      return fail("%s.up: expected \"z\" or \"-z\"", at);
    s.upside_down = j.equals(up, "-z");
    if (++gyros_ > kMaxGyros) return fail("%s: at most %d mpu6050", at, kMaxGyros);
    int64_t sda = -1, scl = -1;
    j.isInteger(j.get(r, "sda"), 0, kPins - 1, &sda);
    j.isInteger(j.get(r, "scl"), 0, kPins - 1, &scl);
    for (int i = 0; i < c.sensors; i++) {
      const SensorConfig& o = c.sensor[i];
      if (o.type != SensorConfig::Type::Gyro || o.pin != sda || o.pin2 != scl) continue;
      if (o.address == s.address) return fail("%s.address: %s has the same one on this bus", at, o.name);
      s.pin = o.pin, s.pin2 = o.pin2;  // one bus, two sensors
      return true;
    }
    return pin(r, at, "sda", Use::Bus, &s.pin) && pin(r, at, "scl", Use::Bus, &s.pin2);
  }

  /** The index of the motor or sensor a field names, or -1. */
  template <class T>
  int find(const T* items, int n, Ref r) {
    for (int i = 0; i < n; i++)
      if (j.equals(r, items[i].name)) return i;
    return -1;
  }

  bool all(Ref root) {
    if (!object(root, "config", " bounds hardware pair heading ")) return false;
    const Ref bounds = j.get(root, "bounds");
    if (!object(bounds, "bounds", " max_speed_pct max_op_ms ")) return false;
    if (!number(bounds, "bounds", "max_speed_pct", 1, 100, &c.max_speed_pct)) return false;
    if (!integer(bounds, "bounds", "max_op_ms", 1, 3600000, &c.max_op_ms)) return false;
    if (c.max_op_ms > kMaxOpMs) c.max_op_ms = kMaxOpMs;

    const Ref hw = j.get(root, "hardware");
    if (!object(hw, "hardware", " motors sensors battery ")) return false;
    const Ref motors = j.get(hw, "motors"), sensors = j.get(hw, "sensors"), battery = j.get(hw, "battery");
    if (!j.is(motors, Type::Object)) return fail("hardware.motors: expected an object");
    if (!j.is(sensors, Type::Object)) return fail("hardware.sensors: expected an object");
    if (j.size(motors) > kMaxMotors) return fail("hardware.motors: at most %d", kMaxMotors);
    if (j.size(sensors) > kMaxSensors) return fail("hardware.sensors: at most %d", kMaxSensors);
    Ref k = j.first(motors);
    for (int i = 0; i < j.size(motors); i++, k = j.next(j.next(k)))
      if (!motor(k)) return false;
    k = j.first(sensors);
    for (int i = 0; i < j.size(sensors); i++, k = j.next(j.next(k)))
      if (!sensor(k)) return false;
    if (battery != Json::none) {
      c.battery = true;
      if (!object(battery, "hardware.battery", " pin ratio low_v ") ||
          !pin(battery, "hardware.battery", "pin", Use::Analog, &c.battery_pin) ||
          !number(battery, "hardware.battery", "ratio", 0.01, 1000, &c.battery_ratio) ||
          !number(battery, "hardware.battery", "low_v", 0, 1000, &c.battery_low_v))
        return false;
    }

    const Ref pair = j.get(root, "pair"), heading = j.get(root, "heading");
    if (pair != Json::none) {
      if (!object(pair, "pair", " left right ")) return false;
      c.left = find(c.motor, c.motors, j.get(pair, "left"));
      c.right = find(c.motor, c.motors, j.get(pair, "right"));
      if (c.left < 0) return fail("pair.left: names no motor");
      if (c.right < 0) return fail("pair.right: names no motor");
      if (c.left == c.right) return fail("pair.right: the same motor as pair.left");
    }
    if (heading != Json::none) {
      c.heading = find(c.sensor, c.sensors, heading);
      if (c.heading < 0 || c.sensor[c.heading].type != SensorConfig::Type::Gyro)
        return fail("heading: names no mpu6050 sensor");
    }
    return true;
  }

 private:
  static constexpr float kDefaultMinDuty = 15;
  const Json& j;
  Config& c;
  const bool serial_;
  char* const error_;
  const size_t cap_;
  uint64_t used_ = 0;
  int gyros_ = 0;
};
}  // namespace

bool readConfig(const Json& json, Json::Ref root, bool serial, Config* out, char* error, size_t errorCap) {
  *out = Config{};
  out->left = out->right = out->heading = -1;
  return Reader(json, serial, out, error, errorCap).all(root);
}

}  // namespace sc
