// The firmware without its board: connections, commands, control and safety. One thread owns it: the 1 kHz control
// task calls onConnect/onLine/onTooLong/onClosed for what arrived and then tick().
#pragma once
#include <cstdint>

#include "config.h"
#include "hal.h"
#include "json.h"

namespace sc {

constexpr int kProto = 1;
constexpr int kMaxStops = 4;
constexpr const char* kFirmware = "0.1.0";

/** Time from `then` to `now`; 0 when an interrupt stamped `then` after `now` was read. */
inline uint64_t since(uint64_t then, uint64_t now) { return now > then ? now - then : 0; }

/** One motor: what it is told and what its encoder says, in the motor's own forward direction. */
class Wheel {
 public:
  enum class Out : uint8_t { Coast, Brake, Drive };

  void begin(const MotorConfig* config, float max_speed_pct, int index, Hal* hal, uint64_t now);
  void sense(uint64_t now);
  void brake() { set(Out::Brake, 0); }
  void coast() { set(Out::Coast, 0); }
  /** Starts driving toward `dir` (1 or -1): the speed control and the stall clock start over. */
  void start(int dir, uint64_t now);
  /** One control step at `speed` deg/s (above 0) toward the direction of start(). */
  void run(float speed, uint64_t now);
  /** Pushed with all the power it may get for 150 ms, and no count forward for 300 ms. */
  bool blocked(uint64_t now) const;
  /** Time since the wheel last turned, as far as its encoder can tell: counted, driven, or left to coast. */
  uint64_t quietUs(uint64_t now) const { return since(last_us_ > turning_us_ ? last_us_ : turning_us_, now); }

  int32_t count() const { return count_; }
  double angleOf(int32_t counts) const { return counts * config->resolution(); }
  double position() const { return angleOf(count_ - zero_); }
  void resetPosition() { zero_ = count_; }
  float speed() const { return speed_; }
  float power() const { return out_ == Out::Drive ? duty_ * static_cast<float>(dir_) : 0; }
  int direction() const { return dir_; }
  bool driving() const { return out_ == Out::Drive; }

  const MotorConfig* config = nullptr;
  bool stalled = false;  // how the last command ended
  void stalledNow(uint64_t now);

 private:
  void set(Out out, float duty);
  Hal* hal_ = nullptr;
  int index_ = 0;
  Out out_ = Out::Coast;
  float duty_ = 0;  // percent, never negative
  int dir_ = 1;     // of the last drive: the sign of a single-channel encoder's counts
  int32_t raw_ = 0, count_ = 0, zero_ = 0, best_ = 0;
  uint64_t last_us_ = 0, turning_us_ = 0, start_us_ = 0, best_us_ = 0, tick_us_ = 0;
  // speed from the time between two counts at least 20 ms apart
  bool have_ref_ = false;
  int32_t ref_count_ = 0;
  uint64_t ref_us_ = 0, period_us_ = 0;
  float speed_ = 0, integral_ = 0, push_ = 0;  // percent, the last two
  double asked_ = 0;         // degrees it should have turned since its last count
  uint64_t overdue_us_ = 0;  // when that became too much, 0 before
  uint64_t full_us_ = 0;     // since when it has all the power it may get without a count, 0 when it has not
  float push_max_ = 0;       // that power, percent
  bool counted_ = false;     // forward, since start()
  bool pushing_ = false;     // since push_us_
  uint64_t push_us_ = 0;
  struct Pushes {
    uint64_t since_us = 0;  // the first of them, or the one that ended in a stall
    int left = 0;           // how many more may start in the 5 s from then
  } pushes_[2];             // backward and forward, forgotten when it counts
};

class Gyro {
 public:
  enum class State : uint8_t { Probing, Absent, Calibrating, Ready };
  void begin() { *this = Gyro{}; }
  /** `still`: every wheel is at rest, so a steady rate is the sensor's bias. */
  void sense(Hal* hal, int sensor, bool upside_down, bool still, uint64_t now);
  State state() const { return state_; }
  bool silent(uint64_t now) const { return since(sample_us_, now) > 100000; }
  bool usable(uint64_t now) const { return state_ == State::Ready && !silent(now); }
  /** Counts from the start: reset() moves only what a reading shows. */
  double heading(uint64_t now) const;
  double angle() const { return angle_ - zero_; }
  float rate() const { return rate_; }
  void reset() { zero_ = angle_; }

 private:
  void window(float raw, bool still, uint64_t t);
  State state_ = State::Probing;
  float bias_ = 0, rate_ = 0;
  double angle_ = 0, zero_ = 0;
  uint64_t sample_us_ = 0, window_us_ = 0;
  int n_ = 0;
  float sum_ = 0, min_ = 0, max_ = 0;
};

class Core {
 public:
  explicit Core(Hal* hal) : hal_(hal) {}
  /** What the board has stored; an empty token refuses every TCP connection. */
  void begin(const Provision& stored);

  void onConnect(int conn);
  void onLine(int conn, const char* line, size_t n);
  void onTooLong(int conn);
  void onClosed(int conn);
  void tick();

 private:
  enum class Link : uint8_t { Free, AwaitHello, Active };
  /** Stopping: a hello came while a wheel may still turn. Releasing: the old pins. Probing: the sensors' first
   *  answers. Ready: requests are served. */
  enum class Board : uint8_t { Idle, Stopping, Releasing, Probing, Ready };
  enum class Kind : uint8_t { Degrees, Time, Pair, Rotate };
  /** Reversing: braked until the wheels no longer turn the other way. Settling: over, braked or coasting; the answer
   *  waits for what the encoders (rotate: the gyro) still show. */
  enum class Phase : uint8_t { Free, Reversing, Driving, Settling };
  enum class Reason : uint8_t { Completed, Timeout, Stalled, Preempted, SensorLost, WrongWay };

  struct Conn {
    Link link = Link::Free;
    uint64_t since_us = 0;  // when the 5 s for a hello started
    char nonce[33] = "";
  };
  struct Motion {
    Phase phase = Phase::Free;
    Kind kind;
    Reason reason;
    int conn;
    int64_t id;
    int n;              // wheels: 1, or 2 for the pair (left, right)
    int wheel[2];
    int32_t from[2];    // counts when it was accepted
    int32_t target[2];  // counts from there, signed; Time: only the sign
    bool arrived[2];
    float speed_pct;
    int run_ms;
    bool brake, clamped, limited, hold;
    double heading, turn;  // rotate and heading hold: where it started; rotate: how far
    float top_rate;
    uint64_t accepted_us, drive_us, settle_us, calm_us;
  };
  struct StopWait {
    int conn;
    int64_t id;
    uint64_t since_us;
  };

  // lines
  void request(int conn, Json::Ref root);
  void hello(int conn, Json::Ref root, bool hasId, int64_t id);
  void refuseHello(int conn, bool hasId, int64_t id, const char* why);
  bool readings(Json::Ref request, const char** code);
  void command(int conn, Json::Ref root, int64_t id);
  void motorCommand(int conn, int64_t id, int motor, Json::Ref command, Json::Ref args);
  void pairCommand(int conn, int64_t id, Json::Ref command, Json::Ref args);
  void provision(int conn, int64_t id, Json::Ref root);
  void status(int conn, int64_t id);
  void stop(int conn, int64_t id);

  // answers
  void ok(int64_t id);
  void fail(int conn, bool hasId, int64_t id, const char* code, const char* message);
  void event(int conn, const char* name);
  void flush(int conn);
  void sayHi(int conn);
  void sayReady();

  /** Takes the stop at `i` out of the ones that wait, and answers it. */
  void answerStop(int i, bool quiet);

  // connections and the board's state
  void endSession(bool close, const char* lastEvent);
  void drop(int conn);
  void advanceBoard(uint64_t now);
  bool allQuiet(uint64_t now, uint64_t us) const;
  bool sensorsReady() const;
  void senseAll(uint64_t now);

  // motions
  bool busy(int motor) const;
  Motion* accept(int conn, int64_t id, Kind kind, int n, const int* wheels);
  bool arguments(int conn, int64_t id, Json::Ref args, const char* known, const char* const* numbers, double* values, int n,
                 bool* brake);
  bool speed(int conn, int64_t id, double value, bool isSigned, float* pct, bool* clamped);
  void drive(Motion& m, uint64_t now);
  void advance(Motion& m, uint64_t now);
  void control(Motion& m, uint64_t now);
  void settle(Motion& m, Reason reason, bool brake, uint64_t now);
  void finish(Motion& m, uint64_t now);
  double heading(uint64_t now) const { return gyro_[config_.heading].heading(now); }

  Hal* const hal_;
  uint64_t now_ = 0;  // read once per event, so that no time within one is later than another
  Provision stored_{};
  Conn conn_[kMaxConns];
  int active_ = -1;
  uint64_t heard_us_ = 0;  // last line of the active connection
  int wrong_macs_ = 0;
  uint64_t blocked_until_us_ = 0;

  Board board_ = Board::Idle;
  uint64_t board_us_ = 0;
  int64_t hello_id_ = 0;
  Config next_{};    // validated, waiting for the old one to be released
  Config config_{};  // in use from Probing on
  bool attached_ = false;

  Wheel wheel_[kMaxMotors];
  Gyro gyro_[kMaxSensors];
  Motion motion_[kMaxMotors];
  StopWait stop_[kMaxStops];  // the first stops_ wait for their answer, oldest first
  int stops_ = 0;
  struct Sonar {
    bool have = false;
    Echo last{};
  } sonar_[kMaxSensors];
  int pinging_ = -1;
  uint64_t ping_us_ = 0;
  struct Button {
    bool level = false;
    int differs = 0;
  } button_[kMaxSensors];

  bool storing_ = false, forgetting_ = false;
  int store_conn_ = 0;
  int64_t store_id_ = 0;
  Provision incoming_{};

  Json json_;
  Writer out_;
};

}  // namespace sc
