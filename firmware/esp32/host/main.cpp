// The firmware core on a computer, with a fake robot and a clock that only `#advance <ms>` moves (PROTOCOL.md,
// "Conformance transcripts"). One translation unit: c++ -std=c++17 -o firmware-host host/main.cpp
#include "../core/config.cpp"
#include "../core/core.cpp"
#include "../core/gyro.cpp"
#include "../core/json.cpp"
#include "../core/sha256.cpp"
#include "../core/wheel.cpp"

#include <cstdlib>
#include <string>

#include "plant.h"
#ifdef _WIN32
#include <fcntl.h>
#include <io.h>
#endif

namespace {
using namespace sc;

constexpr const char* kTestToken = "not-a-secret-test-token";  // what `--tcp-auth` starts provisioned with

void die(const std::string& why) {
  fprintf(stderr, "firmware-host: %s\n", why.c_str());
  exit(2);
}

class Host final : public Hal {
 public:
  Core core{this};
  std::string current;  // the client whose lines arrive

  void start(bool tcp) {
    Provision p{};
    if (tcp) strcpy(p.token, kTestToken), strcpy(p.ssid, "test"), strcpy(p.name, "car");
    core.begin(p);
    provisioned_ = tcp;
    names_[kSerial] = "serial";
    current = tcp ? "a" : "serial";
    if (tcp) connect("a");
  }

  void line(const char* s, size_t n) {
    const int conn = find(current);
    if (conn >= 0) core.onLine(conn, s, n);
  }
  void tooLong() {
    const int conn = find(current);
    if (conn >= 0) core.onTooLong(conn);
  }
  void advance(int ms) {
    for (int i = 0; i < ms; i++) {
      step();
      core.tick();
    }
  }

  void world(const Json& j) {
    Json::Ref k = j.first(j.root());
    for (int i = 0; i < j.size(j.root()); i++) {
      const Json::Ref v = j.next(k);
      set(j, k, v);
      k = j.next(v);
    }
  }

  /** A clock moves between two looks at it, also when `#advance` does not. */
  uint64_t nowUs() override { return now_ + (looks_ < 900 ? ++looks_ : looks_); }
  void random(uint8_t* out, size_t n) override {
    // fixed, and another one for each connection
    for (size_t i = 0; i < n; i++) out[i] = static_cast<uint8_t>(i + 16 * nonces_);
    nonces_++;
  }

  bool send(int conn, const char* s, size_t n) override {
    if (names_[conn] == hanging_up_) return true;  // nobody is left to read it
    if (unread_ && names_[conn] == current) return false;
    say(conn, s, n);
    return true;
  }
  void say(int conn, const char* s, size_t n) {
    if (tagged_) printf("{\"client\":\"%s\",%.*s\n", names_[conn].c_str(), static_cast<int>(n - 1), s + 1);
    else printf("%.*s\n", static_cast<int>(n), s);
  }
  void close(int conn) override {
    constexpr const char* closed = "{\"ev\":\"closed\"}";
    if (conn == kSerial || names_[conn].empty()) die("closed a connection that was not open");
    if (names_[conn] != hanging_up_) say(conn, closed, strlen(closed));
    names_[conn].clear();
  }

  void begin(const Config& config) override {
    c_ = config;
    attached_ = true;
    for (int i = 0; i < c_.motors; i++) {
      const MotorConfig& m = c_.motor[i];
      const uint32_t us = glitchUs(m.rated_deg_s, m.counts_per_turn, m.edges);
      single_[i].begin(m.edges, us, high(quarter(i, shaft_[i].deg)));
      const int q = quarter(i, shaft_[i].deg) & 3;
      quad_[i].begin(q == 1 || q == 2, q == 2 || q == 3);
      in1_[i] = in2_[i] = 0;
    }
    for (int i = 0; i < kMaxSensors; i++) echo_at_[i] = 0;
  }
  bool end() override {
    for (int i = 0; i < kMaxMotors; i++) in1_[i] = in2_[i] = 0;
    attached_ = false;
    return true;
  }
  void drive(int motor, float in1, float in2) override {
    if (!attached_ || in1 < 0 || in1 > 1 || in2 < 0 || in2 > 1) die("a motor was driven without its pins or out of 0..1");
    in1_[motor] = in1, in2_[motor] = in2;
  }
  EncoderCount encoder(int i) override {
    if (c_.motor[i].quadrature) return quad_[i].read();
    single_[i].settle(now_);
    return single_[i].read();
  }
  void ping(int i) override {
    if (now_ < next_ping_) die("two pings less than 50 ms apart: a sensor would hear the other's echo");
    next_ping_ = now_ + 50000;
    const bool heard = body_.wall && body_.wall_cm <= 400;
    echo_[i].kind = echo_dead_ ? Echo::Kind::Dead : heard ? Echo::Kind::Pulse : Echo::Kind::Absent;
    echo_[i].width_us = heard ? static_cast<uint32_t>(lround(body_.wall_cm * 58)) : 0;
    echo_at_[i] = now_ + (echo_[i].kind == Echo::Kind::Pulse ? echo_[i].width_us : 40000);
  }
  bool echo(int i, Echo* out) override {
    if (!echo_at_[i] || now_ < echo_at_[i]) return false;
    echo_at_[i] = 0;
    *out = echo_[i];
    return true;
  }
  Progress gyroProbe(int) override { return gyro_ == GyroIs::Absent ? Progress::Failed : Progress::Done; }
  bool gyroSample(int i, GyroSample* out) override {
    if (gyro_ != GyroIs::Ok || sampled_[i] == now_ || now_ % 4000 != 0) return false;
    sampled_[i] = now_;
    const double z = body_.rate + host::kGyroBias;
    *out = {now_, static_cast<float>(c_.sensor[i].upside_down ? -z : z)};
    return true;
  }
  bool level(int sensor) override { return pressed_ != c_.sensor[sensor].active_low; }
  float volts(int) override { return 1.25f; }
  float batteryVolts() override { return 2.0f; }

  void store(const Provision* p) override { provisioned_ = p != nullptr, stored_at_ = now_ + 5000; }
  Progress stored() override { return now_ >= stored_at_ ? Progress::Done : Progress::Pending; }
  Wifi wifi(char ip[16]) override {
    if (!provisioned_) return Wifi::Off;
    if (now_ < stored_at_ + 500000) return Wifi::Joining;
    strcpy(ip, "192.0.2.10");
    return Wifi::On;
  }

 private:
  enum class GyroIs { Ok, Silent, Absent };

  int find(const std::string& name) const {
    for (int i = 0; i < kMaxConns; i++)
      if (names_[i] == name) return i;
    return -1;
  }
  void connect(const std::string& name) {
    const int free = find("");
    if (free < 0) die("no free connection for client " + name);
    names_[free] = name;
    core.onConnect(free);
  }

  static bool high(int quarter) { return (quarter & 3) < 2; }
  /** A slot (or a cycle of two channels) has four quarters. A shaft starts as far from the count ahead as from the one
   *  behind: in the middle of the high half, or of a state of the two channels. */
  double origin(int motor) const { return c_.motor[motor].quadrature ? 1.5 : 1; }
  int quarter(int motor, double deg) const {
    return static_cast<int>(floor(deg * quartersPerDeg(motor) + origin(motor) + 1e-9));
  }
  double quartersPerDeg(int motor) const {
    const MotorConfig& m = c_.motor[motor];
    return m.counts_per_turn / 360.0 * (m.quadrature ? 1 : 4.0 / m.edges);
  }

  void step() {
    now_ += 1000;
    looks_ = 0;
    double forward[kMaxMotors] = {0};
    for (int i = 0; i < (attached_ ? c_.motors : 0); i++) {
      host::Shaft& s = shaft_[i];
      const double from = s.deg;
      s.step(in1_[i], in2_[i]);
      forward[i] = c_.motor[i].invert ? -s.speed : s.speed;
      if (unplugged_[i]) continue;
      const int q0 = quarter(i, from), q1 = quarter(i, s.deg), way = q1 > q0 ? 1 : -1;
      for (int q = q0; q != q1;) {
        q += way;
        const double at = ((way > 0 ? q : q + 1) - origin(i)) / quartersPerDeg(i);
        const uint64_t t = now_ - 1000 + static_cast<uint64_t>(std::clamp((at - from) / (s.deg - from), 0.0, 1.0) * 1000);
        const int phase = q & 3;
        if (c_.motor[i].quadrature) quad_[i].edge(phase == 1 || phase == 2, phase == 2 || phase == 3, t);
        else {
          if (bounce_) single_[i].edge(high(q), t), single_[i].edge(!high(q), t + 60);
          single_[i].edge(high(q), bounce_ ? t + 150 : t);
        }
      }
    }
    const bool pair = attached_ && c_.left >= 0;
    body_.step(pair ? forward[c_.left] : 0, pair ? forward[c_.right] : 0);
  }

  void set(const Json& j, Json::Ref key, Json::Ref v) {
    using Type = Json::Type;
    char text[32] = "";
    j.string(v, text, sizeof text);
    const std::string s = text;
    const double n = j.number(v);
    if (j.equals(key, "wall_cm") && (j.is(v, Type::Null) || n >= 0)) {
      body_.wall = !j.is(v, Type::Null);
      if (body_.wall) body_.wall_cm = n;
    } else if (j.equals(key, "block") && (j.is(v, Type::Null) || s == "left" || s == "right" || s == "both")) {
      if (c_.left < 0) die("world.block needs a pair");
      shaft_[c_.left].blocked = s == "left" || s == "both";
      shaft_[c_.right].blocked = s == "right" || s == "both";
    } else if (j.equals(key, "unplugged") && (j.is(v, Type::Null) || s == "left" || s == "right" || s == "both")) {
      if (c_.left < 0) die("world.unplugged needs a pair");
      unplugged_[c_.left] = s == "left" || s == "both";
      unplugged_[c_.right] = s == "right" || s == "both";
    } else if (j.equals(key, "turn_by_hand_deg") && std::isfinite(n)) {
      body_.hand_rate = n / host::kHandS, body_.hand_left_s = host::kHandS - host::kStepS / 2;
    } else if (j.equals(key, "gyro") && (s == "ok" || s == "silent" || s == "absent")) {
      gyro_ = s == "ok" ? GyroIs::Ok : s == "silent" ? GyroIs::Silent : GyroIs::Absent;
    } else if (j.equals(key, "slip") && n >= 0 && n <= 1) {
      body_.slip = n;
    } else if (j.equals(key, "client") && !s.empty()) {
      tagged_ = true;
      current = s;
      if (find(s) < 0) connect(s);
    } else if (j.equals(key, "hang_up") && find(s) > kSerial) {
      hanging_up_ = s;
      core.onClosed(find(s));
      hanging_up_ = "-";
    } else if (j.equals(key, "pressed") && j.isBool(v)) {
      pressed_ = j.is(v, Type::True);
    } else if (j.equals(key, "right_rated_deg_s") && n > 0 && c_.right >= 0) {
      shaft_[c_.right].rated = n;  // this and what follows: only this program's own tests use it
    } else if (j.equals(key, "right_wheel") && n > 0) {
      body_.right_wheel = n;
    } else if (j.equals(key, "dead_duty_pct") && n >= 0) {
      for (host::Shaft& shaft : shaft_) shaft.dead_duty = n / 100;
    } else if (j.equals(key, "pushed_deg_s") && std::isfinite(n)) {
      for (host::Shaft& shaft : shaft_) shaft.pushed = n;
    } else if (j.equals(key, "spin_deg_s") && std::isfinite(n)) {
      body_.spin = n;
    } else if (j.equals(key, "bounce") && j.isBool(v)) {
      bounce_ = j.is(v, Type::True);
    } else if (j.equals(key, "unread") && j.isBool(v)) {
      unread_ = j.is(v, Type::True);  // the client that speaks takes no more lines
    } else if (j.equals(key, "echo_dead") && j.isBool(v)) {
      echo_dead_ = j.is(v, Type::True);
    } else {
      die("#world: unknown key or bad value");
    }
  }

  uint64_t now_ = 1000000, looks_ = 0;
  int nonces_ = 0;
  std::string names_[kMaxConns], hanging_up_ = "-";
  bool tagged_ = false, attached_ = false, provisioned_ = false, pressed_ = false, echo_dead_ = false, bounce_ = false, unread_ = false;
  uint64_t stored_at_ = 0;
  Config c_{};
  float in1_[kMaxMotors] = {}, in2_[kMaxMotors] = {};
  bool unplugged_[kMaxMotors] = {};
  host::Shaft shaft_[kMaxMotors];
  host::Body body_;
  SingleEncoder single_[kMaxMotors];
  QuadratureEncoder quad_[kMaxMotors];
  Echo echo_[kMaxSensors] = {};
  uint64_t next_ping_ = 0;
  uint64_t echo_at_[kMaxSensors] = {}, sampled_[kMaxSensors] = {};
  GyroIs gyro_ = GyroIs::Ok;
};

Host board;
LineAssembler lines;
Json worldJson;

void take(const char* s, size_t n) {
  if (s[0] != '#') return board.line(s, n);
  const std::string text(s, s[n - 1] == '\r' ? n - 1 : n);
  if (text.rfind("#advance ", 0) == 0) {
    char* end;
    const long ms = strtol(text.c_str() + 9, &end, 10);
    if (*end || end == text.c_str() + 9 || ms < 0 || ms > 3600000) die("#advance: expected 0 to 3600000 ms");
    board.advance(static_cast<int>(ms));
  } else if (text.rfind("#world ", 0) == 0) {
    if (!worldJson.parse(text.c_str() + 7, text.size() - 7) || !worldJson.is(0, Json::Type::Object))
      die("#world: expected a JSON object");
    board.world(worldJson);
  } else {
    die("unknown control line: " + text);
  }
  printf("#ok\n");
}
}  // namespace

#ifndef SC_NO_MAIN
int main(int argc, char** argv) {
#ifdef _WIN32
  _setmode(_fileno(stdin), _O_BINARY);
  _setmode(_fileno(stdout), _O_BINARY);
#endif
  const bool tcp = argc == 2 && !strcmp(argv[1], "--tcp-auth");
  if (argc > 1 && !tcp) die("usage: firmware-host [--tcp-auth]");
  board.start(tcp);
  fflush(stdout);
  int c;
  while ((c = getchar()) != EOF) {
    const char byte = static_cast<char>(c);
    lines.feed(&byte, 1, take, [] { board.tooLong(); });
    if (byte == '\n') fflush(stdout);
  }
  return 0;
}
#endif
