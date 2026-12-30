#include "core.h"

#include <algorithm>
#include <cmath>
#include <cstdio>
#include <cstring>

#include "sha256.h"

namespace sc {
namespace {
constexpr uint64_t kMs = 1000;
constexpr uint64_t kWatchdogUs = 1000 * kMs;
constexpr uint64_t kHelloUs = 5000 * kMs;
constexpr int kWrongMacs = 5;
constexpr uint64_t kBlockedUs = 10000 * kMs;
constexpr uint64_t kProbeUs = 900 * kMs;       // the longest a hello waits for the sensors
constexpr uint64_t kStopQuietUs = 60 * kMs;    // silence of an encoder that means "stopped"
constexpr uint64_t kStopMaxUs = 800 * kMs;
constexpr uint64_t kSettleQuietUs = 40 * kMs;
constexpr uint64_t kSettleMaxUs = 150 * kMs;
constexpr uint64_t kReverseMaxUs = 200 * kMs;
constexpr uint64_t kTurnSettleUs = 400 * kMs;
constexpr uint64_t kTurnCalmUs = 20 * kMs;
constexpr float kTurnCalmRate = 2;             // deg/s
constexpr double kWrongWayDeg = 15;
constexpr float kReactS = 0.005f;              // a turning body goes on this long at its rate before a brake bites
constexpr float kBrakeS = 0.03f;               // and then this long, times the share of the rated speed it had
constexpr float kSlowDownS = 0.25f;            // a rotation slows when it is this far from its end
constexpr float kDecelS = 0.4f;                // a braked move sheds its rated speed in this time
constexpr float kCreep = 0.25f;                // of the rated speed: the slowest a move ends at by itself
constexpr float kSyncGain = 3;                 // deg/s per degree one wheel is ahead of the other
constexpr float kSyncGainWithHeading = 0.1f;   // the heading leads: it also sees wheels that differ
constexpr float kHeadingGain = 8;              // deg/s per degree off the heading
constexpr uint64_t kPingEveryUs = 60 * kMs;
constexpr int kDebounceTicks = 5;
constexpr int kMaxReads = 16;
constexpr const char* kDefaultName = "esp32";
constexpr const char* kDeadEcho = "the echo pin does not move: check the sensor's power and wiring";
constexpr int64_t kMaxId = 9007199254740991;   // the largest whole number every JSON reader keeps

const char* reasonName(int reason) {
  static const char* const names[] = {"completed", "timeout", "stalled", "preempted"};
  return names[reason];
}
int sign(double v) { return v < 0 ? -1 : 1; }

bool plainName(const char* s) {
  if (*s < 'a' || *s > 'z') return false;
  for (; *s; s++)
    if (!((*s >= 'a' && *s <= 'z') || (*s >= '0' && *s <= '9') || *s == '-')) return false;
  return true;
}
}  // namespace

// ---- connections -------------------------------------------------------------------------------------------------

void Core::begin(const Provision& stored) {
  stored_ = stored;
  if (!stored_.name[0]) strcpy(stored_.name, kDefaultName);
  conn_[kSerial].link = Link::AwaitHello;
}

void Core::onConnect(int conn) {
  now_ = hal_->nowUs();
  Conn& c = conn_[conn];
  const uint64_t now = now_;
  if (stored_.token[0] == '\0' || storing_ || now < blocked_until_us_) {
    hal_->close(conn);
    return;
  }
  c.link = Link::AwaitHello;
  c.since_us = now;
  uint8_t r[16];
  hal_->random(r, sizeof r);
  for (int i = 0; i < 16; i++) {
    c.nonce[2 * i] = "0123456789abcdef"[r[i] >> 4];
    c.nonce[2 * i + 1] = "0123456789abcdef"[r[i] & 15];
  }
  c.nonce[32] = '\0';
  sayHi(conn);
}

void Core::sayHi(int conn) {
  out_.reset();
  out_.open('{').key("ev").str("hi").key("proto").integer(kProto).key("fw").str(kFirmware).key("name").str(stored_.name);
  if (conn != kSerial) out_.key("nonce").str(conn_[conn].nonce);
  out_.key("auth").boolean(conn != kSerial).close('}');
  flush(conn);
}

/** Forgets a TCP connection; the serial port goes back to waiting for a hello. */
void Core::drop(int conn) {
  if (conn == kSerial) {
    conn_[conn].link = Link::AwaitHello;
    return;
  }
  if (conn_[conn].link == Link::Free) return;
  conn_[conn].link = Link::Free;
  hal_->close(conn);
}

/** Ends what the active client was doing: brakes, answers its commands, and leaves nobody active. */
void Core::endSession(bool close, const char* lastEvent) {
  const int conn = active_;
  if (conn < 0) return;
  const uint64_t now = now_;
  if (attached_)
    for (int i = 0; i < config_.motors; i++) wheel_[i].brake();
  for (Motion& m : motion_) {
    if (m.phase == Phase::Free) continue;
    if (m.phase != Phase::Settling) m.reason = Reason::Preempted;
    finish(m, now);
  }
  // a stop from the cable, which stays, gets its answer when the wheels are still
  for (int i = 0; i < stops_ && conn != kSerial;)
    if (stop_[i].conn == conn) answerStop(i, allQuiet(now, kStopQuietUs));
    else i++;
  if (lastEvent) event(conn, lastEvent);
  active_ = -1;
  board_ = Board::Idle;
  if (close) drop(conn);
  else if (conn_[conn].link == Link::Active) conn_[conn].link = Link::AwaitHello, conn_[conn].since_us = now;
}

void Core::onClosed(int conn) {
  now_ = hal_->nowUs();
  if (conn_[conn].link == Link::Free) return;  // the core closed it first
  if (conn == active_) endSession(true, nullptr);
  else drop(conn);
}

// ---- answers -----------------------------------------------------------------------------------------------------

void Core::flush(int conn) {
  if (conn_[conn].link == Link::Free) return;
  if (hal_->send(conn, out_.data(), out_.size())) return;
  // the client does not read: what it misses would leave it waiting for ever
  if (conn == active_) endSession(true, nullptr);
  else drop(conn);
}

void Core::event(int conn, const char* name) {
  out_.reset();
  out_.open('{').key("ev").str(name).close('}');
  flush(conn);
}

void Core::ok(int64_t id) {
  out_.reset();
  out_.open('{').key("id").integer(id).key("ok").boolean(true).key("result");
}

void Core::fail(int conn, bool hasId, int64_t id, const char* code, const char* message) {
  out_.reset();
  out_.open('{').key("id");
  if (hasId) out_.integer(id);
  else out_.null();
  out_.key("ok").boolean(false).key("code").str(code).key("message").str(message).close('}');
  flush(conn);
}

// ---- lines -------------------------------------------------------------------------------------------------------

void Core::onTooLong(int conn) { onLine(conn, "", 0); }

void Core::onLine(int conn, const char* line, size_t n) {
  now_ = hal_->nowUs();
  if (conn_[conn].link == Link::Free) return;
  if (conn == active_) heard_us_ = now_;
  const bool parsed = json_.parse(line, n) && json_.is(json_.root(), Json::Type::Object);
  if (parsed) request(conn, json_.root());
  else if (conn != kSerial && conn != active_) refuseHello(conn, false, 0, "the first line must be a hello");
  else event(conn, "bad_line");
}

void Core::request(int conn, Json::Ref root) {
  int64_t id = 0;
  const bool hasId = json_.isInteger(json_.get(root, "id"), 0, kMaxId, &id);
  const Json::Ref op = json_.get(root, "op");
  const auto is = [&](const char* name) { return json_.equals(op, name); };
  const bool serial = conn == kSerial, active = conn == active_;

  if (is("hello")) return hello(conn, root, hasId, id);
  if (!serial && !active) return refuseHello(conn, hasId, id, "the first line must be a hello");
  if (is("hb")) return event(conn, "hb");
  if (is("hi") && serial) return sayHi(conn);
  if (is("abort")) {
    int64_t target;
    if (!json_.isInteger(json_.get(root, "target"), 0, kMaxId, &target)) return;
    const uint64_t now = now_;
    for (Motion& m : motion_)
      if ((m.phase == Phase::Reversing || m.phase == Phase::Driving) && m.conn == conn && m.id == target)
        settle(m, Reason::Preempted, true, now);
    return;
  }
  if (!hasId) return fail(conn, false, 0, "invalid_argument", "id: expected a whole number, 0 or more");
  if (is("stop")) return stop(conn, id);
  if (serial) {
    if (is("provision")) return provision(conn, id, root);
    if (is("forget")) return provision(conn, id, Json::none);
    if (is("status")) return status(conn, id);
  } else if (is("provision") || is("forget") || is("status") || is("hi")) {
    return fail(conn, true, id, "unsupported", "this request is served on the serial port only");
  }
  const bool many = is("read_many");
  if (!many && !is("read") && !is("command"))
    return fail(conn, true, id, "unsupported",
                "op: expected hello, read, read_many, command, abort, stop or hb; on serial also hi, provision, forget or "
                "status");
  if (!active) return fail(conn, true, id, "unauthorized", "say hello first");
  if (board_ != Board::Ready) return fail(conn, true, id, "busy", "the hello is not answered yet");
  if (is("command")) return command(conn, root, id);

  if (!many) {
    const char* code = nullptr;
    ok(id);
    if (!readings(root, &code)) {
      char message[64];
      snprintf(message, sizeof message, "%s",
               strcmp(code, "unknown_device") ? "channels: expected names of this device's channels" : "device: no such device");
      return fail(conn, true, id, code, message);
    }
    out_.close('}');
  } else {
    const Json::Ref reads = json_.get(root, "reads");
    if (!json_.is(reads, Json::Type::Array) || json_.size(reads) > kMaxReads)
      return fail(conn, true, id, "invalid_argument", "reads: expected a list of at most 16 {device, channels}");
    // which reads can be answered is found out first: a line is written once, from left to right
    bool good[kMaxReads];
    const char* code[kMaxReads];
    Json::Ref r = json_.first(reads);
    for (int i = 0; i < json_.size(reads); i++, r = json_.next(r)) {
      out_.reset();
      good[i] = readings(r, &code[i]);
    }
    ok(id);
    out_.open('{').key("results").open('[');
    r = json_.first(reads);
    for (int i = 0; i < json_.size(reads); i++, r = json_.next(r)) {
      out_.open('{').key("ok").boolean(good[i]);
      if (good[i]) out_.key("result"), readings(r, &code[i]);
      else
        out_.key("code").str(code[i]).key("message").str(
            strcmp(code[i], "unknown_device") ? "channels: expected names of this device's channels" : "device: no such device");
      out_.close('}');
    }
    out_.close(']').close('}').close('}');
  }
  if (out_.overflow()) return fail(conn, true, id, "internal", "the answer does not fit in a line; ask for less at once");
  flush(conn);
}

void Core::refuseHello(int conn, bool hasId, int64_t id, const char* why) {
  fail(conn, hasId, id, "unauthorized", why);
  if (conn == active_) endSession(true, nullptr);
  else drop(conn);
}

void Core::hello(int conn, Json::Ref root, bool hasId, int64_t id) {
  const uint64_t now = now_;
  if (conn != kSerial) {
    char mac[65], expected[65];
    hmacSha256Hex(stored_.token, strlen(stored_.token), conn_[conn].nonce, 32, expected);
    const bool shaped = json_.string(json_.get(root, "mac"), mac, sizeof mac) && strlen(mac) == 64;
    if (!shaped || !sameBytes(mac, expected, 64)) {
      if (++wrong_macs_ >= kWrongMacs) wrong_macs_ = 0, blocked_until_us_ = now + kBlockedUs;
      return refuseHello(conn, hasId, id, "mac: not the HMAC-SHA256 of this connection's nonce with the board's token");
    }
    wrong_macs_ = 0;
  }
  if (!hasId) return fail(conn, false, 0, "invalid_argument", "id: expected a whole number, 0 or more");
  if (storing_) return fail(conn, true, id, "busy", "the provisioning is being stored");
  if (conn == active_ && board_ != Board::Ready && board_ != Board::Idle)
    return fail(conn, true, id, "busy", "the hello before this one is not answered yet");

  const Json::Ref polite = json_.get(root, "polite");
  if (polite != Json::none && !json_.isBool(polite))
    return fail(conn, true, id, "invalid_argument", "polite: expected true or false");
  const bool another = active_ >= 0 && active_ != conn;
  if (another && json_.is(polite, Json::Type::True)) {
    fail(conn, true, id, "busy", "another client drives this robot");
    return drop(conn);
  }

  endSession(another, another ? "taken_over" : nullptr);
  if (conn_[conn].link == Link::Free) return;  // it stopped reading while its commands were answered
  conn_[conn].since_us = now;
  char error[160];
  if (!readConfig(json_, json_.get(root, "config"), conn == kSerial, &next_, error, sizeof error))
    return fail(conn, true, id, "misconfigured", error);
  active_ = conn;
  conn_[conn].link = Link::Active;
  heard_us_ = now;
  hello_id_ = id;
  board_ = Board::Stopping;
  board_us_ = now;
}

/** From an accepted hello to its answer. */
void Core::advanceBoard(uint64_t now) {
  if (board_ == Board::Stopping && (allQuiet(now, kStopQuietUs) || now - board_us_ >= kStopMaxUs)) {
    attached_ = false;
    board_ = Board::Releasing;
  }
  if (board_ == Board::Releasing && hal_->end()) {
    config_ = next_;
    hal_->begin(config_);
    for (int i = 0; i < config_.motors; i++) wheel_[i].begin(&config_.motor[i], config_.max_speed_pct, i, hal_, now), wheel_[i].coast();
    for (int i = 0; i < kMaxSensors; i++) gyro_[i].begin(), sonar_[i] = {}, button_[i] = {};
    pinging_ = -1;
    attached_ = true;
    board_ = Board::Probing;
    board_us_ = now;
    return;  // the sensors' first answers come from the next tick on
  }
  if (board_ == Board::Probing && (sensorsReady() || now - board_us_ >= kProbeUs)) {
    board_ = Board::Ready;
    heard_us_ = now;
    sayReady();
  }
}

bool Core::sensorsReady() const {
  for (int i = 0; i < config_.sensors; i++) {
    const SensorConfig& s = config_.sensor[i];
    if (s.type == SensorConfig::Type::Ultrasonic && !sonar_[i].have) return false;
    if (s.type == SensorConfig::Type::Gyro && gyro_[i].state() != Gyro::State::Absent &&
        gyro_[i].state() != Gyro::State::Ready)
      return false;
  }
  return true;
}

void Core::sayReady() {
  const auto device = [&](const char* name, const char* kind) -> Writer& {
    return out_.open('{').key("name").str(name).key("kind").str(kind);
  };
  ok(hello_id_);
  out_.open('{').key("proto").integer(kProto).key("fw").str(kFirmware).key("name").str(stored_.name);
  out_.key("watchdog_ms").integer(kWatchdogUs / kMs).key("max_op_ms").integer(config_.max_op_ms);
  out_.key("devices").open('[');
  for (int i = 0; i < config_.motors; i++) {
    const MotorConfig& m = config_.motor[i];
    device(m.name, "motor");
    out_.key("resolution_deg").num(m.resolution()).key("signed").boolean(m.quadrature).close('}');
  }
  if (config_.left >= 0) {
    const MotorConfig &l = config_.motor[config_.left], &r = config_.motor[config_.right];
    device("pair", "motor_pair");
    out_.key("resolution_deg").num(std::max(l.resolution(), r.resolution()));
    out_.key("signed").boolean(l.quadrature && r.quadrature);
    if (config_.heading >= 0 && gyro_[config_.heading].state() != Gyro::State::Absent) out_.key("rotate").boolean(true);
    out_.close('}');
  }
  bool steady = true;
  for (int i = 0; i < config_.sensors; i++) {
    const SensorConfig& s = config_.sensor[i];
    static const char* const kinds[] = {"ultrasonic", "gyro", "touch", "analog"};
    device(s.name, kinds[static_cast<int>(s.type)]);
    if (s.type == SensorConfig::Type::Gyro) {
      const Gyro::State state = gyro_[i].state();
      if (state == Gyro::State::Absent || state == Gyro::State::Probing) {
        char text[64];
        snprintf(text, sizeof text, "no MPU6050 answers at address 0x%02x", s.address);
        out_.key("error").str(text);
      }
      steady = steady && state != Gyro::State::Calibrating;
    }
    if (s.type == SensorConfig::Type::Ultrasonic && (!sonar_[i].have || sonar_[i].last.kind == Echo::Kind::Dead))
      out_.key("error").str(kDeadEcho);
    out_.close('}');
  }
  if (config_.battery) device("battery", "battery").close('}');
  out_.close(']').key("warnings").open('[');
  for (int pin = 0; pin < kPins; pin++) {
    if (!(config_.strapping >> pin & 1)) continue;
    char text[96];
    const bool uart = pin == 1 || pin == 3;
    snprintf(text, sizeof text, uart ? "GPIO %d is the USB serial port: it is off until the board restarts"
                                     : "GPIO %d is a strapping pin: its level at power-on changes how the board starts",
             pin);
    out_.str(text);
  }
  if (!steady) out_.str("the gyro has not found its bias: keep the robot still");
  out_.close(']').close('}').close('}');
  flush(active_);
}

// ---- reads -------------------------------------------------------------------------------------------------------

/** Writes {"readings":[...],"t_ms"} of one read, or returns false with the error's code. */
bool Core::readings(Json::Ref request, const char** code) {
  enum class What { Motor, Pair, Ultrasonic, Gyro, Touch, Analog, Battery };
  static const char* const channels[][5] = {{"position_deg", "speed_deg_s", "stalled", "power_pct", nullptr},
                                            {"left_deg", "right_deg", nullptr},
                                            {"distance_cm", nullptr},
                                            {"angle_deg", "rate_deg_s", nullptr},
                                            {"pressed", nullptr},
                                            {"volts", nullptr},
                                            {"voltage_v", "low", nullptr}};
  const uint64_t now = now_;
  const Json::Ref device = json_.get(request, "device"), wanted = json_.get(request, "channels");
  int index = -1;
  What what = What::Motor;
  for (int i = 0; i < config_.motors; i++)
    if (json_.equals(device, config_.motor[i].name)) index = i;
  for (int i = 0; i < config_.sensors; i++)
    if (json_.equals(device, config_.sensor[i].name)) {
      static const What of[] = {What::Ultrasonic, What::Gyro, What::Touch, What::Analog};
      index = i, what = of[static_cast<int>(config_.sensor[i].type)];
    }
  if (config_.left >= 0 && json_.equals(device, "pair")) index = 0, what = What::Pair;
  if (config_.battery && json_.equals(device, "battery")) index = 0, what = What::Battery;
  *code = "unknown_device";
  if (index < 0) return false;
  const char* const* const names = channels[static_cast<int>(what)];

  *code = "invalid_argument";
  const bool all = wanted == Json::none;
  if (!all && (!json_.is(wanted, Json::Type::Array) || json_.size(wanted) < 1 || json_.size(wanted) > 4)) return false;
  int count = 0, order[4];
  if (all) {
    while (names[count]) order[count] = count, count++;
  } else {
    Json::Ref w = json_.first(wanted);
    for (; count < json_.size(wanted); count++, w = json_.next(w)) {
      order[count] = -1;
      for (int k = 0; names[k]; k++)
        if (json_.equals(w, names[k])) order[count] = k;
      if (order[count] < 0) return false;
    }
  }

  out_.open('{').key("readings").open('[');
  for (int i = 0; i < count; i++) {
    const int k = order[i];
    out_.open('{').key("channel").str(names[k]).key("value");
    switch (what) {
      case What::Motor: {
        const Wheel& w = wheel_[index];
        if (k == 0) out_.num(w.position());
        if (k == 1) out_.num(w.speed());
        if (k == 2) out_.boolean(w.stalled);
        if (k == 3) out_.num(w.power());
        break;
      }
      case What::Pair:
        out_.num(wheel_[k == 0 ? config_.left : config_.right].position());
        break;
      case What::Ultrasonic: {
        const Sonar& s = sonar_[index];
        const double cm = s.last.width_us / 58.0;
        if (!s.have || s.last.kind == Echo::Kind::Dead)
          out_.null().key("error").str(kDeadEcho);
        else if (s.last.kind == Echo::Kind::Absent || cm > 400)
          out_.null().key("error").str("no echo from 400 cm or nearer").key("absent").boolean(true);
        else
          out_.num(std::max(cm, 2.0));  // nearer than the sensor can tell is not open space
        break;
      }
      case What::Gyro: {
        const Gyro& g = gyro_[index];
        const Gyro::State state = g.state();
        if (state == Gyro::State::Absent || state == Gyro::State::Probing) out_.null().key("error").str("the gyro does not answer");
        else if (g.silent(now)) out_.null().key("error").str("the gyro stopped answering");
        else if (state == Gyro::State::Calibrating) out_.null().key("error").str("calibrating: keep the robot still");
        else out_.num(k == 0 ? g.angle() : static_cast<double>(g.rate()));
        break;
      }
      case What::Touch:
        out_.boolean(button_[index].level);
        break;
      case What::Analog:
        out_.num(hal_->volts(index));
        break;
      case What::Battery: {
        const float v = hal_->batteryVolts() * config_.battery_ratio;
        if (k == 0) out_.num(v);
        else out_.boolean(v < config_.battery_low_v);
        break;
      }
    }
    out_.close('}');
  }
  out_.close(']').key("t_ms").integer(static_cast<int64_t>(now / kMs)).close('}');
  return true;
}

// ---- commands ----------------------------------------------------------------------------------------------------

bool Core::busy(int motor) const {
  for (const Motion& m : motion_)
    if (m.phase != Phase::Free)
      for (int i = 0; i < m.n; i++)
        if (m.wheel[i] == motor) return true;
  return false;
}

/** Reads `numbers` (all required) and `brake`; answers and returns false when an argument is missing or unknown. */
bool Core::arguments(int conn, int64_t id, Json::Ref args, const char* known, const char* const* numbers, double* values,
                     int n, bool* brake) {
  char message[96];
  Json::Ref k = json_.first(args);
  for (int i = 0; i < json_.size(args); i++, k = json_.next(json_.next(k))) {
    char name[24] = "";
    bool found = false;
    if (json_.string(k, name, sizeof name))
      for (int j = 0; j < n; j++) found = found || !strcmp(name, numbers[j]);
    if (found || (brake && !strcmp(name, "brake"))) continue;
    snprintf(message, sizeof message, "args: unknown argument \"%s\"; expected %s", name, known);
    fail(conn, true, id, "invalid_argument", message);
    return false;
  }
  for (int i = 0; i < n; i++) {
    values[i] = json_.number(json_.get(args, numbers[i]));
    if (std::isfinite(values[i]) && std::fabs(values[i]) <= 1e6) continue;
    snprintf(message, sizeof message, "args.%s: expected a number", numbers[i]);
    fail(conn, true, id, "invalid_argument", message);
    return false;
  }
  if (brake) {
    const Json::Ref b = json_.get(args, "brake");
    if (b != Json::none && !json_.isBool(b)) {
      fail(conn, true, id, "invalid_argument", "args.brake: expected true or false");
      return false;
    }
    *brake = b == Json::none || json_.is(b, Json::Type::True);
  }
  return true;
}

bool Core::speed(int conn, int64_t id, double value, bool isSigned, float* pct, bool* clamped) {
  if (value == 0 || (value < 0 && !isSigned)) {
    fail(conn, true, id, "invalid_argument", isSigned ? "args.speed_pct: expected a number other than 0"
                                                      : "args.speed_pct: expected a number above 0");
    return false;
  }
  const float most = config_.max_speed_pct;
  *clamped = std::fabs(value) > static_cast<double>(most);
  *pct = *clamped ? most : static_cast<float>(std::fabs(value));
  return true;
}

Core::Motion* Core::accept(int conn, int64_t id, Kind kind, int n, const int* wheels) {
  Motion* m = nullptr;
  for (Motion& slot : motion_)
    if (slot.phase == Phase::Free) m = &slot;  // one motion holds at least one motor, so a free motor has a free slot
  *m = Motion{};
  m->kind = kind;
  m->conn = conn;
  m->id = id;
  m->n = n;
  m->brake = true;
  m->accepted_us = now_;
  for (int i = 0; i < n; i++) {
    m->wheel[i] = wheels[i];
    m->from[i] = wheel_[wheels[i]].count();
    wheel_[wheels[i]].stalled = false;
  }
  return m;
}

/** An accepted motion takes its wheels: at once, or after a brake when one still turns the other way. */
void Core::drive(Motion& m, uint64_t now) {
  bool against = false;
  for (int i = 0; i < m.n; i++) {
    const Wheel& w = wheel_[m.wheel[i]];
    m.arrived[i] = m.target[i] == 0;
    if (!m.arrived[i] && w.direction() != sign(m.target[i]) && w.quietUs(now) < kSettleQuietUs) against = true;
  }
  if (m.phase == Phase::Free && against) {
    m.phase = Phase::Reversing;
    for (int i = 0; i < m.n; i++) wheel_[m.wheel[i]].brake();
    return;
  }
  m.phase = Phase::Driving;
  m.drive_us = now;
  for (int i = 0; i < m.n; i++) {
    Wheel& w = wheel_[m.wheel[i]];
    if (m.arrived[i]) w.brake();
    else w.start(sign(m.target[i]), now);
  }
  advance(m, now);
}

void Core::command(int conn, Json::Ref root, int64_t id) {
  const Json::Ref device = json_.get(root, "device"), command = json_.get(root, "command"), args = json_.get(root, "args");
  if (args != Json::none && !json_.is(args, Json::Type::Object))
    return fail(conn, true, id, "invalid_argument", "args: expected an object");
  for (int i = 0; i < config_.motors; i++)
    if (json_.equals(device, config_.motor[i].name)) return motorCommand(conn, id, i, command, args);
  if (config_.left >= 0 && json_.equals(device, "pair")) return pairCommand(conn, id, command, args);
  for (int i = 0; i < config_.sensors; i++) {
    if (!json_.equals(device, config_.sensor[i].name)) continue;
    if (config_.sensor[i].type != SensorConfig::Type::Gyro || !json_.equals(command, "reset")) break;
    if (!arguments(conn, id, args, "none", nullptr, nullptr, 0, nullptr)) return;
    gyro_[i].reset();
    ok(id);
    out_.open('{').key("measured").open('{').close('}').key("reason").str("completed").key("ms").integer(0);
    out_.key("clamped").boolean(false).close('}').close('}');
    return flush(conn);
  }
  bool known = config_.battery && json_.equals(device, "battery");
  for (int i = 0; i < config_.sensors; i++) known = known || json_.equals(device, config_.sensor[i].name);
  if (known) return fail(conn, true, id, "unsupported", "command: this device has no such command");
  fail(conn, true, id, "unknown_device", "device: no such device");
}

void Core::motorCommand(int conn, int64_t id, int motor, Json::Ref command, Json::Ref args) {
  const uint64_t now = now_;
  const bool turn = json_.equals(command, "run_degrees"), time = json_.equals(command, "run_time");
  const bool brake = json_.equals(command, "brake"), reset = json_.equals(command, "reset_position");
  if (!turn && !time && !brake && !reset)
    return fail(conn, true, id, "unsupported", "command: a motor has run_degrees, run_time, brake and reset_position");
  double v[2] = {0, 0};
  bool hold = true, clamped = false;
  float pct = 0;
  if (turn || time) {
    const char* const names[] = {turn ? "degrees" : "ms", "speed_pct"};
    if (!arguments(conn, id, args, turn ? "degrees, speed_pct, brake" : "ms, speed_pct, brake", names, v, 2, &hold)) return;
    if (!speed(conn, id, v[1], time, &pct, &clamped)) return;
    if (time && v[0] < 1) return fail(conn, true, id, "invalid_argument", "args.ms: expected 1 or more");
  } else if (!arguments(conn, id, args, "none", nullptr, nullptr, 0, nullptr)) {
    return;
  }
  if (busy(motor)) return fail(conn, true, id, "busy", "another command is using this motor");
  if (stops_ > 0) return fail(conn, true, id, "busy", "a stop is not answered yet");

  Wheel& w = wheel_[motor];
  if (brake || reset) {
    if (brake) w.brake();
    else w.resetPosition();
    ok(id);
    out_.open('{').key("measured").open('{').close('}').key("reason").str("completed").key("ms").integer(0);
    out_.key("clamped").boolean(false).close('}').close('}');
    return flush(conn);
  }
  Motion& m = *accept(conn, id, turn ? Kind::Degrees : Kind::Time, 1, &motor);
  m.speed_pct = pct;
  m.clamped = clamped;
  m.brake = hold;
  if (turn) m.target[0] = static_cast<int32_t>(lround(v[0] / w.config->resolution()));
  else m.target[0] = sign(v[1]), m.run_ms = static_cast<int>(v[0]);
  drive(m, now);
}

void Core::pairCommand(int conn, int64_t id, Json::Ref command, Json::Ref args) {
  const uint64_t now = now_;
  const bool run = json_.equals(command, "run_pair"), brake = json_.equals(command, "brake");
  const bool rotate = json_.equals(command, "rotate") && config_.heading >= 0;
  if (!run && !brake && !rotate)
    return fail(conn, true, id, "unsupported",
                config_.heading >= 0 ? "command: the pair has run_pair, rotate and brake"
                                     : "command: the pair has run_pair and brake; rotate needs a heading sensor");
  double v[3] = {0, 0, 0};
  bool hold = true, clamped = false;
  float pct = 0;
  if (run) {
    const char* const names[] = {"left_deg", "right_deg", "speed_pct"};
    if (!arguments(conn, id, args, "left_deg, right_deg, speed_pct, brake", names, v, 3, &hold)) return;
    if (!speed(conn, id, v[2], false, &pct, &clamped)) return;
  } else if (rotate) {
    const char* const names[] = {"angle_deg", "speed_pct"};
    if (!arguments(conn, id, args, "angle_deg, speed_pct", names, v, 2, nullptr)) return;
    if (!speed(conn, id, v[1], false, &pct, &clamped)) return;
  } else if (!arguments(conn, id, args, "none", nullptr, nullptr, 0, nullptr)) {
    return;
  }
  const int wheels[2] = {config_.left, config_.right};
  if (busy(wheels[0]) || busy(wheels[1])) return fail(conn, true, id, "busy", "another command is using a motor of the pair");
  if (stops_ > 0) return fail(conn, true, id, "busy", "a stop is not answered yet");
  if (brake) {
    wheel_[wheels[0]].brake();
    wheel_[wheels[1]].brake();
    ok(id);
    out_.open('{').key("measured").open('{').close('}').key("reason").str("completed").key("ms").integer(0);
    out_.key("clamped").boolean(false).close('}').close('}');
    return flush(conn);
  }
  const bool heads = config_.heading >= 0 && gyro_[config_.heading].usable(now);
  if (rotate && !heads)
    return fail(conn, true, id, "sensor_lost",
                gyro_[config_.heading].state() == Gyro::State::Calibrating
                    ? "the heading sensor has not found its bias: keep the robot still. Nothing moved"
                    : "the heading sensor does not answer. Nothing moved");
  Motion& m = *accept(conn, id, run ? Kind::Pair : Kind::Rotate, 2, wheels);
  m.speed_pct = pct;
  m.clamped = clamped;
  m.brake = hold;
  if (heads) m.heading = heading(now);
  if (run) {
    for (int i = 0; i < 2; i++) m.target[i] = static_cast<int32_t>(lround(v[i] / wheel_[wheels[i]].config->resolution()));
    m.hold = heads && v[0] == v[1];
  } else {
    m.turn = v[0];
    if (v[0] != 0) m.target[0] = -sign(v[0]), m.target[1] = sign(v[0]);
  }
  drive(m, now);
}

// ---- motions -----------------------------------------------------------------------------------------------------

void Core::settle(Motion& m, Reason reason, bool brake, uint64_t now) {
  for (int i = 0; i < m.n; i++) {
    Wheel& w = wheel_[m.wheel[i]];
    if (reason == Reason::Stalled) w.stalledNow(now);
    if (brake) w.brake();
    else w.coast();
  }
  m.reason = reason;
  m.phase = Phase::Settling;
  m.settle_us = m.calm_us = now;
  // a wheel left to coast is still turning when the command is over: there is nothing to wait for
  if (reason == Reason::Completed && !brake) finish(m, now);
}

void Core::advance(Motion& m, uint64_t now) {
  if (m.phase == Phase::Reversing) {
    bool quiet = true;
    for (int i = 0; i < m.n; i++) quiet = quiet && wheel_[m.wheel[i]].quietUs(now) >= kSettleQuietUs;
    if (quiet || now - m.accepted_us >= kReverseMaxUs) drive(m, now);
    return;
  }
  if (m.phase == Phase::Driving) return control(m, now);
  if (m.phase != Phase::Settling) return;
  const uint64_t age = now - m.settle_us;
  bool over;
  const bool stopping = stops_ > 0;  // a stop wants the wheels still, not the heading
  if (m.kind == Kind::Rotate && !stopping) {
    const Gyro& g = gyro_[config_.heading];
    if (m.reason != Reason::SensorLost && g.silent(now)) m.reason = Reason::SensorLost;
    if (std::fabs(g.rate()) >= kTurnCalmRate) m.calm_us = now;
    over = m.reason == Reason::SensorLost || now - m.calm_us >= kTurnCalmUs || age >= kTurnSettleUs;
    // the wheels' last counts belong to the answer too
    for (int i = 0; i < m.n; i++) over = over && (wheel_[m.wheel[i]].quietUs(now) >= kSettleQuietUs || age >= kSettleMaxUs);
  } else {
    over = true;
    for (int i = 0; i < m.n; i++) over = over && (wheel_[m.wheel[i]].quietUs(now) >= kSettleQuietUs || age >= kSettleMaxUs);
  }
  if (over) finish(m, now);
}

/** One step of a motion that drives: is it over, and if not, how fast each wheel should turn. */
void Core::control(Motion& m, uint64_t now) {
  const uint64_t driven = now - m.drive_us;
  float want[2] = {0, 0};
  double ahead[2] = {0, 0};  // degrees done, on the scale of the wheel that travels farther
  bool done = false;

  if (m.kind == Kind::Time) {
    done = driven >= static_cast<uint64_t>(m.run_ms) * kMs;
    want[0] = m.speed_pct / 100 * wheel_[m.wheel[0]].config->rated_deg_s;
  } else if (m.kind == Kind::Rotate) {
    const Gyro& g = gyro_[config_.heading];
    if (g.silent(now)) return settle(m, Reason::SensorLost, true, now);
    const int way = sign(m.turn);
    const double turned = (heading(now) - m.heading) * way, left = std::fabs(m.turn) - turned;
    const float rate = g.rate() * static_cast<float>(way);
    if (turned < -kWrongWayDeg) return settle(m, Reason::WrongWay, true, now);
    m.top_rate = std::max(m.top_rate, rate);
    float fastest = 0;  // share of the rated speed
    const float slow = m.top_rate > 0 ? static_cast<float>(left) / (m.top_rate * kSlowDownS) : 1;
    for (int i = 0; i < 2; i++) {
      const MotorConfig& c = *wheel_[m.wheel[i]].config;
      const float cruise = m.speed_pct / 100 * c.rated_deg_s;
      const float creep = std::min(cruise, std::max(kCreep * 100, c.min_duty_pct + 5) / 100 * c.rated_deg_s);
      want[i] = std::max(creep, std::min(cruise, cruise * slow));
      const Wheel& w = wheel_[m.wheel[i]];
      ahead[i] = w.angleOf((w.count() - m.from[i]) * w.direction());
      fastest = std::max(fastest, want[i] / c.rated_deg_s);
    }
    done = m.turn == 0 || left <= std::max(0.0f, rate * (kReactS + kBrakeS * fastest));
  } else {
    done = true;
    double most = 0, share[2] = {0, 0};  // the wheel that travels farther has the share 1
    // Wheels of different size keep the heading only with different counts: then the pair arrives as one, at its mean.
    const bool hold = m.hold && gyro_[config_.heading].usable(now);
    double missing = -1e-6;  // degrees the two wheels still have to turn together
    for (int i = 0; i < m.n; i++) {
      const Wheel& w = wheel_[m.wheel[i]];
      const double target = std::fabs(w.angleOf(m.target[i]));
      most = std::max(most, target);
      missing += target - w.angleOf((w.count() - m.from[i]) * sign(m.target[i]));
    }
    for (int i = 0; i < m.n; i++) {
      Wheel& w = wheel_[m.wheel[i]];
      const int32_t progress = (w.count() - m.from[i]) * sign(m.target[i]);
      if (!m.arrived[i] && (hold ? missing <= 0 : progress >= std::abs(m.target[i]))) {
        m.arrived[i] = true;
        if (m.brake) w.brake();
        else w.coast();
      }
      done = done && m.arrived[i];
      share[i] = std::fabs(w.angleOf(m.target[i])) / most;
      if (m.target[i] != 0) ahead[i] = w.angleOf(progress) / share[i];
    }
    // one speed for the pair, so that slowing down does not turn the robot
    const double front = hold ? (ahead[0] + ahead[1]) / 2 : std::max(ahead[0], ahead[1]);
    const float remaining = static_cast<float>(std::max(0.0, most - front));
    for (int i = 0; i < m.n && !done; i++) {
      const float rated = wheel_[m.wheel[i]].config->rated_deg_s;
      const float cruise = m.speed_pct / 100 * rated;
      const float slow = std::max(std::min(cruise, kCreep * rated), std::sqrt(2 * rated / kDecelS * remaining));
      want[i] = (m.brake ? std::min(cruise, slow) : cruise) * static_cast<float>(share[i]);
    }
  }

  if (done) return settle(m, Reason::Completed, m.brake, now);
  if (now - m.accepted_us >= static_cast<uint64_t>(config_.max_op_ms) * kMs) {
    m.limited = true;
    return settle(m, Reason::Timeout, true, now);
  }
  if (m.n == 2 && m.target[0] != 0 && m.target[1] != 0) {
    // the wheel that is ahead slows down and the other speeds up
    const bool hold = m.hold && gyro_[config_.heading].usable(now);
    float lean = (hold ? kSyncGainWithHeading : kSyncGain) * static_cast<float>(ahead[0] - ahead[1]);
    if (hold) lean -= kHeadingGain * static_cast<float>((heading(now) - m.heading) * sign(m.target[0]));
    for (int i = 0; i < 2; i++) {
      const float most = want[i] * 0.3f;
      want[i] += std::clamp(i == 0 ? -lean : lean, -most, most);
    }
  }
  for (int i = 0; i < m.n; i++)
    if (!m.arrived[i] && wheel_[m.wheel[i]].blocked(now)) return settle(m, Reason::Stalled, false, now);
  for (int i = 0; i < m.n; i++)
    if (!m.arrived[i]) wheel_[m.wheel[i]].run(want[i], now);
}

void Core::finish(Motion& m, uint64_t now) {
  const char* code = nullptr;
  const char* message = "";
  if (m.reason == Reason::SensorLost) code = "sensor_lost", message = "the heading sensor stopped answering; the robot braked";
  if (m.reason == Reason::WrongWay)
    code = "misconfigured",
    message = "the heading turned against the wheels; the robot braked. Check the motors' invert, pair and the gyro's up";
  if (code) {
    out_.reset();
    out_.open('{').key("id").integer(m.id).key("ok").boolean(false).key("code").str(code).key("message").str(message);
  } else {
    ok(m.id);
    out_.open('{');
  }
  out_.key("measured").open('{');
  double moved[2];
  for (int i = 0; i < m.n; i++) moved[i] = wheel_[m.wheel[i]].angleOf(wheel_[m.wheel[i]].count() - m.from[i]);
  if (m.kind == Kind::Rotate) out_.key("angle_deg").num(heading(now) - m.heading);
  if (m.n == 2) out_.key("left_deg").num(moved[0]).key("right_deg").num(moved[1]);
  else out_.key("degrees").num(moved[0]);
  if (m.limited) out_.key("time_limited").boolean(true);
  out_.close('}');
  if (!code) {
    out_.key("reason").str(reasonName(static_cast<int>(m.reason)));
    out_.key("ms").integer(static_cast<int64_t>((now - m.accepted_us) / kMs)).key("clamped").boolean(m.clamped).close('}');
  }
  out_.close('}');
  m.phase = Phase::Free;
  flush(m.conn);
}

void Core::stop(int conn, int64_t id) {
  const uint64_t now = now_;
  if (attached_)
    for (int i = 0; i < config_.motors; i++) wheel_[i].brake();
  for (Motion& m : motion_)
    if (m.phase == Phase::Reversing || m.phase == Phase::Driving) settle(m, Reason::Preempted, true, now);
  if (stops_ == kMaxStops)
    return fail(conn, true, id, "busy", "too many stops are waiting for their answer; the motors are braked");
  stop_[stops_++] = {conn, id, now};
}

void Core::answerStop(int i, bool quiet) {
  const StopWait s = stop_[i];
  std::copy(stop_ + i + 1, stop_ + stops_, stop_ + i);
  stops_--;
  ok(s.id);
  out_.open('{').key("motors_stopped").boolean(quiet).close('}').close('}');
  flush(s.conn);
}

// ---- provisioning ------------------------------------------------------------------------------------------------

void Core::provision(int conn, int64_t id, Json::Ref root) {
  if (storing_) return fail(conn, true, id, "busy", "the provisioning is being stored");
  for (const Motion& m : motion_)
    if (m.phase != Phase::Free) return fail(conn, true, id, "busy", "a motor is running");
  if (root != Json::none) {
    incoming_ = Provision{};
    const bool ssid = json_.string(json_.get(root, "ssid"), incoming_.ssid, sizeof incoming_.ssid) && incoming_.ssid[0];
    const bool password = json_.string(json_.get(root, "password"), incoming_.password, sizeof incoming_.password - 1) &&
                          (!incoming_.password[0] || strlen(incoming_.password) >= 8);
    const bool token =
        json_.string(json_.get(root, "token"), incoming_.token, sizeof incoming_.token) && strlen(incoming_.token) >= 16;
    const bool name =
        json_.string(json_.get(root, "name"), incoming_.name, sizeof incoming_.name) && plainName(incoming_.name);
    const char* const wrong = !ssid       ? "ssid: expected 1 to 32 bytes"
                              : !password ? "password: expected 8 to 63 characters, or \"\" for an open network"
                              : !token    ? "token: expected 16 to 128 characters"
                              : !name     ? "name: expected a-z, then up to 30 of a-z, 0-9 and \"-\""
                                          : nullptr;
    if (wrong) return fail(conn, true, id, "invalid_argument", wrong);
  }
  storing_ = true;
  forgetting_ = root == Json::none;
  store_conn_ = conn;
  store_id_ = id;
  // whoever holds the old token is out; writing the flash also stops the processor for some milliseconds
  if (active_ > kSerial) endSession(true, nullptr);
  for (int i = 1; i < kMaxConns; i++) drop(i);
  hal_->store(forgetting_ ? nullptr : &incoming_);
}

void Core::status(int conn, int64_t id) {
  char ip[16] = "";
  const Wifi wifi = hal_->wifi(ip);
  ok(id);
  out_.open('{').key("wifi").str(wifi == Wifi::Off ? "off" : wifi == Wifi::Joining ? "joining" : "on");
  if (wifi == Wifi::On) out_.key("ip").str(ip);
  out_.key("name").str(stored_.name).key("provisioned").boolean(stored_.token[0] != '\0').close('}').close('}');
  flush(conn);
}

// ---- time --------------------------------------------------------------------------------------------------------

bool Core::allQuiet(uint64_t now, uint64_t us) const {
  if (attached_)
    for (int i = 0; i < config_.motors; i++)
      if (wheel_[i].quietUs(now) < us) return false;
  return true;
}

void Core::senseAll(uint64_t now) {
  for (int i = 0; i < config_.motors; i++) wheel_[i].sense(now);
  const bool still = allQuiet(now, kStopQuietUs);
  for (int i = 0; i < config_.sensors; i++) {
    const SensorConfig& s = config_.sensor[i];
    if (s.type == SensorConfig::Type::Gyro) gyro_[i].sense(hal_, i, s.upside_down, still, now);
    if (s.type == SensorConfig::Type::Touch) {
      Button& b = button_[i];
      const bool pressed = hal_->level(i) != s.active_low;
      b.differs = pressed == b.level ? 0 : b.differs + 1;
      if (b.differs >= kDebounceTicks) b.level = pressed, b.differs = 0;
    }
  }
  // one ping at a time: two sensors would hear each other
  if (pinging_ >= 0 && hal_->echo(pinging_, &sonar_[pinging_].last)) sonar_[pinging_].have = true;
  if (now >= ping_us_) {
    for (int k = 1; k <= kMaxSensors; k++) {
      const int i = (pinging_ + k + kMaxSensors) % kMaxSensors;
      if (i >= config_.sensors || config_.sensor[i].type != SensorConfig::Type::Ultrasonic) continue;
      hal_->ping(i);
      pinging_ = i;
      break;
    }
    ping_us_ = now + kPingEveryUs;
  }
}

void Core::tick() {
  now_ = hal_->nowUs();
  const uint64_t now = now_;
  if (attached_) senseAll(now);
  for (Motion& m : motion_)
    if (m.phase != Phase::Free) advance(m, now);
  bool moving = false;  // the commands a stop ended are answered before it
  for (const Motion& m : motion_) moving = moving || m.phase != Phase::Free;
  // the oldest first: when its time is not up, neither is another's
  while (stops_ > 0 && !moving) {
    const bool quiet = allQuiet(now, kStopQuietUs);
    if (!quiet && now - stop_[0].since_us < kStopMaxUs) break;
    answerStop(0, quiet);
  }
  advanceBoard(now);
  if (active_ >= 0 && board_ == Board::Ready && now - heard_us_ >= kWatchdogUs) endSession(true, "watchdog");
  for (int i = 1; i < kMaxConns; i++)
    if (conn_[i].link == Link::AwaitHello && now - conn_[i].since_us >= kHelloUs)
      refuseHello(i, false, 0, "no hello in 5 s");
  if (storing_) {
    const Progress p = hal_->stored();
    if (p == Progress::Pending) return;
    storing_ = false;
    if (p == Progress::Failed) return fail(store_conn_, true, store_id_, "internal", "the board could not write its memory");
    if (forgetting_) stored_ = Provision{};
    else stored_ = incoming_;
    incoming_ = Provision{};
    if (!stored_.name[0]) strcpy(stored_.name, kDefaultName);
    ok(store_id_);
    out_.open('{').key("name").str(stored_.name).key("provisioned").boolean(!forgetting_).close('}').close('}');
    flush(store_conn_);
  }
}

}  // namespace sc
