#include <algorithm>
#include <cmath>

#include "core.h"

namespace sc {
namespace {
constexpr float kIntegralS = 0.4f;           // an error of the rated speed adds full power in this time
constexpr float kIntegralMax = 60;           // percent
constexpr uint64_t kFeedbackAfterUs = 150000;  // the speed control waits for the motor's own rise
constexpr uint64_t kSpeedWindowUs = 20000;
constexpr uint64_t kStallMinUs = 300000;
// A wheel whose count is overdue gets more and more power, up to a limit, to break loose; it has stalled when that did
// not help. The limit holds because the board cannot tell a wheel that is held from one that turns uncounted.
constexpr double kOverdueCounts = 1.5;       // asked for and not seen
constexpr uint64_t kOverdueUs = 100000;      // and this much later
constexpr float kPushMin = 60;               // percent: the limit, unless the config allows or asks for more
constexpr float kPushUs = 200000;            // from the power it had to the limit
constexpr uint64_t kPushedUs = 150000;       // at the limit, before the wheel counts as stalled
constexpr uint64_t kTriedUs = 75000;         // at the limit, before another wheel's stall says that this one failed too
constexpr uint64_t kPushEveryUs = 5000000;   // after a push that ended in a stall, before the next one the same way
constexpr int kPushes = 3;                   // each way in that time when the end of a motion cut them short
constexpr float kKeepPush = 1 / 3.0f;        // of the push stays when the wheel moves: some of it was needed
constexpr uint64_t kSpeedZeroUs = 200000;
constexpr uint64_t kCoastingUs = 300000;
}  // namespace

void Wheel::begin(const MotorConfig* c, float max_speed_pct, int index, Hal* hal, uint64_t now) {
  *this = Wheel{};
  config = c;
  push_max_ = std::max({kPushMin, max_speed_pct, c->min_duty_pct});
  index_ = index;
  hal_ = hal;
  tick_us_ = now;
}

void Wheel::set(Out out, float duty) {
  out_ = out;
  duty_ = duty;
  // slow decay: one input high, the other low for `duty` of the period, so speed follows duty and 0 is a brake
  float in1 = 0, in2 = 0;
  if (out == Out::Brake) in1 = in2 = 1;
  if (out == Out::Drive) in1 = 1, in2 = 1 - duty / 100;
  if (out != Out::Drive) pushing_ = false, full_us_ = 0;
  if ((dir_ < 0) != config->invert) std::swap(in1, in2);
  hal_->drive(index_, in1, in2);
}

void Wheel::start(int dir, uint64_t now) {
  // a slow wheel that is blocked is found out over several short motions
  if (dir != dir_) asked_ = 0;
  dir_ = dir;
  start_us_ = best_us_ = now;
  best_ = count_;
  integral_ = push_ = 0;
  full_us_ = overdue_us_ = 0;
  counted_ = pushing_ = false;
}

void Wheel::sense(uint64_t now) {
  const EncoderCount e = hal_->encoder(index_);
  int32_t moved = e.count - raw_;
  raw_ = e.count;
  if (moved != 0) {
    // a single channel only says that the shaft turned: its direction is the commanded one, or the last one
    if (!config->quadrature) moved *= dir_;
    else if (config->invert) moved = -moved;
    count_ += moved;
    last_us_ = e.last_us;
    if (!have_ref_) {
      have_ref_ = true, ref_count_ = count_, ref_us_ = e.last_us;
    } else if (e.last_us - ref_us_ >= kSpeedWindowUs) {
      const int32_t counts = count_ - ref_count_;
      const float seconds = static_cast<float>(e.last_us - ref_us_) * 1e-6f;
      speed_ = static_cast<float>(angleOf(counts)) / seconds;
      period_us_ = (e.last_us - ref_us_) / static_cast<uint64_t>(std::max<int32_t>(1, std::abs(counts)));
      ref_count_ = count_, ref_us_ = e.last_us;
    }
    if ((count_ - best_) * dir_ > 0) {
      best_ = count_, best_us_ = now;
      integral_ = std::min(integral_ + push_ * kKeepPush, kIntegralMax);
      push_ = asked_ = 0;
      overdue_us_ = full_us_ = 0;
      pushes_[0] = pushes_[1] = Pushes{};
      counted_ = true, pushing_ = false;
    }
  }
  // no count for longer than the last period: the shaft is at most this fast
  const uint64_t idle = sc::since(last_us_, now);
  // a wheel that coasts turns on between two counts: only a long silence says that it stopped
  if (out_ == Out::Drive || (out_ == Out::Coast && last_us_ != 0 && idle < kCoastingUs)) turning_us_ = now;
  if (have_ref_ && idle > period_us_ && idle > kSpeedWindowUs) {
    const float most = static_cast<float>(config->resolution()) / (static_cast<float>(idle) * 1e-6f);
    if (std::fabs(speed_) > most) speed_ = std::copysign(most, speed_);
  }
  const uint64_t rest = out_ == Out::Drive ? std::max(kSpeedZeroUs, 2 * period_us_) : std::max<uint64_t>(60000, 2 * period_us_);
  if (have_ref_ && idle > rest) speed_ = 0, have_ref_ = false, period_us_ = 0;
}

void Wheel::run(float speed, uint64_t now) {
  const float dt = std::min(static_cast<float>(now - tick_us_) * 1e-6f, 0.01f);
  tick_us_ = now;
  if (now - start_us_ > kFeedbackAfterUs) {
    const float error = (speed - speed_ * static_cast<float>(dir_)) / config->rated_deg_s;
    integral_ = std::clamp(integral_ + error * 100 * dt / kIntegralS, -kIntegralMax, kIntegralMax);
  }
  const float feedforward = std::max(config->min_duty_pct, speed / config->rated_deg_s * 100);
  const bool overdue = overdue_us_ != 0 && now > overdue_us_;
  // without a count no more than the limit, and that only now and then: else no more than the speed takes
  Pushes& tried = pushes_[dir_ > 0];
  const bool fresh = tried.since_us == 0 || now - tried.since_us >= kPushEveryUs;
  const bool may = pushing_ || fresh || tried.left > 0;
  if (overdue && may && !pushing_) {
    if (fresh) tried = {now, kPushes};
    tried.left--;
    pushing_ = true, push_us_ = now;
  }
  const float limit = counted_ && !overdue ? 100 : may ? push_max_ : std::min(feedforward, push_max_);
  const float power = std::clamp(feedforward + integral_, 0.0f, limit);
  // What the wheel was asked to do since its last count, not its speed at this instant: that one changes all the time.
  asked_ += speed * dt;
  if (overdue_us_ == 0 && asked_ >= kOverdueCounts * config->resolution()) overdue_us_ = now + kOverdueUs;
  const float ramp = overdue ? std::min(static_cast<float>(now - (pushing_ ? push_us_ : overdue_us_)) / kPushUs, 1.0f) : 0;
  push_ = (limit - power) * ramp;
  if (ramp < 1) full_us_ = 0;
  else if (full_us_ == 0) full_us_ = now;
  set(Out::Drive, power + push_);
}

void Wheel::stalledNow(uint64_t now) {
  stalled = true, asked_ = 0;
  // all the power it may get did not turn it: the push failed. One that a motion's end cut short says
  // nothing, nor one that had only got there when the other wheel of a pair stalled: a free wheel counts a little later
  if (pushing_ && full_us_ != 0 && now - full_us_ > kTriedUs) pushes_[dir_ > 0] = {now, 0};
}

bool Wheel::blocked(uint64_t now) const {
  return full_us_ != 0 && now - full_us_ > kPushedUs && sc::since(best_us_, now) > kStallMinUs;
}

}  // namespace sc
