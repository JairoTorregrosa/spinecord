// One motor on the board: what it is told and what its encoder says, in the motor's own forward direction. A port of
// firmware/esp32/core/wheel.cpp, constant by constant: the same transcripts hold both.
import { countsPerTurn, DEFAULT_MIN_DUTY_PCT, type MotorHardware } from "../driver-esp32/src/board-config";
import type { Hal } from "./hal";

const INTEGRAL_S = 0.4; // an error of the rated speed adds full power in this time
const INTEGRAL_MAX = 60; // percent
const FEEDBACK_AFTER_US = 150_000; // the speed control waits for the motor's own rise
const SPEED_WINDOW_US = 20_000;
const STALL_MIN_US = 300_000;
// A wheel whose count is overdue gets more and more power, up to a limit, to break loose; it has stalled when that did
// not help. The limit holds because the board cannot tell a wheel that is held from one that turns uncounted.
const OVERDUE_COUNTS = 1.5; // asked for and not seen
const OVERDUE_US = 100_000; // and this much later
const PUSH_MIN = 60; // percent: the limit, unless the config allows or asks for more
const PUSH_US = 200_000; // from the power it had to the limit
const PUSHED_US = 150_000; // at the limit, before the wheel counts as stalled
const TRIED_US = 75_000; // at the limit, before another wheel's stall says that this one failed too
const PUSH_EVERY_US = 5_000_000; // after a push that ended in a stall, before the next one the same way
const PUSHES = 3; // each way in that time when the end of a motion cut them short
const KEEP_PUSH = 1 / 3; // of the push stays when the wheel moves: some of it was needed
const SPEED_ZERO_US = 200_000;
const COASTING_US = 300_000;
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

export class Wheel {
  stalled = false;
  readonly resolution: number;
  readonly signed: boolean;
  readonly rated: number;
  readonly min_duty: number;
  count = 0;
  /** 1 or -1: where it was last told to turn. */
  direction = 1;
  speed = 0; // deg/s, signed
  private out: "coast" | "brake" | "drive" = "coast";
  private duty = 0;
  private raw = 0;
  private zero = 0;
  private best = 0;
  private best_us = 0;
  private start_us = 0;
  private last_us = 0;
  private turning_us = 0;
  private ref: { count: number; us: number } | null = null;
  private period_us = 0;
  private integral = 0; // percent
  private push = 0; // percent
  private asked = 0; // degrees it should have turned since its last count
  private overdue_us = 0; // when that became too much, 0 before
  private full_us = 0; // since when it has all the power it may get without a count, 0 when it has not
  private readonly push_max: number; // that power, percent
  private counted = false; // forward, since start()
  private pushing = false; // since push_us
  private push_us = 0;
  /** By direction, forgotten when it counts. `since_us`: the first push, or the one that ended in a stall; `left`: how many more may start in the 5 s from then. */
  private pushes: { [direction: number]: { since_us: number; left: number } } = {};

  constructor(
    readonly name: string,
    private readonly c: MotorHardware,
    max_speed_pct: number,
    private readonly index: number,
    private readonly hal: Hal,
    private tick_us: number,
  ) {
    this.resolution = 360 / countsPerTurn(c.encoder);
    this.signed = "a" in c.encoder;
    this.rated = c.rated_deg_s;
    this.min_duty = c.min_duty_pct ?? DEFAULT_MIN_DUTY_PCT;
    this.push_max = Math.max(PUSH_MIN, max_speed_pct, this.min_duty);
  }
  angleOf(counts: number): number {
    return counts * this.resolution;
  }
  position(): number {
    return this.angleOf(this.count - this.zero);
  }
  resetPosition(): void {
    this.zero = this.count;
  }
  power(): number {
    return this.out === "drive" ? this.duty * this.direction : 0;
  }
  /** Time since the wheel last turned, as far as its encoder can tell: counted, driven, or left to coast. */
  quietUs(now: number): number {
    return Math.max(0, now - Math.max(this.last_us, this.turning_us));
  }

  private set(out: Wheel["out"], duty: number): void {
    this.out = out;
    this.duty = duty;
    // slow decay: one input high, the other low for `duty` of the period, so speed follows duty and 0 is a brake
    const [in1, in2] = out === "brake" ? [1, 1] : out === "drive" ? [1, 1 - duty / 100] : [0, 0];
    if (out !== "drive") {
      this.pushing = false;
      this.full_us = 0;
    }
    if (this.direction < 0 !== (this.c.invert ?? false)) this.hal.drive(this.index, in2, in1);
    else this.hal.drive(this.index, in1, in2);
  }
  brake(): void {
    this.set("brake", 0);
  }
  coast(): void {
    this.set("coast", 0);
  }
  /** Starts driving toward `dir`: the speed control and the stall clock start over. */
  start(dir: 1 | -1, now: number): void {
    // a slow wheel that is blocked is found out over several short motions
    if (dir !== this.direction) this.asked = 0;
    this.direction = dir;
    this.start_us = this.best_us = now;
    this.best = this.count;
    this.integral = this.push = 0;
    this.full_us = this.overdue_us = 0;
    this.counted = this.pushing = false;
  }
  sense(now: number): void {
    const e = this.hal.encoder(this.index);
    let moved = e.count - this.raw;
    this.raw = e.count;
    if (moved !== 0) {
      // a single channel only says that the shaft turned: its direction is the commanded one, or the last one
      if (!this.signed) moved *= this.direction;
      else if (this.c.invert) moved = -moved;
      this.count += moved;
      this.last_us = e.last_us;
      if (!this.ref) this.ref = { count: this.count, us: e.last_us };
      else if (e.last_us - this.ref.us >= SPEED_WINDOW_US) {
        const counts = this.count - this.ref.count;
        const us = e.last_us - this.ref.us;
        this.speed = (this.angleOf(counts) / us) * 1e6;
        this.period_us = Math.floor(us / Math.max(1, Math.abs(counts)));
        this.ref = { count: this.count, us: e.last_us };
      }
      if ((this.count - this.best) * this.direction > 0) {
        this.best = this.count;
        this.best_us = now;
        this.integral = Math.min(this.integral + this.push * KEEP_PUSH, INTEGRAL_MAX);
        this.push = this.asked = 0;
        this.overdue_us = this.full_us = 0;
        this.pushes = {};
        this.counted = true;
        this.pushing = false;
      }
    }
    const idle = Math.max(0, now - this.last_us);
    // a wheel that coasts turns on between two counts: only a long silence says that it stopped
    if (this.out === "drive" || (this.out === "coast" && this.last_us !== 0 && idle < COASTING_US))
      this.turning_us = now;
    if (this.ref && idle > this.period_us && idle > SPEED_WINDOW_US) {
      // no count for longer than the last period: the shaft is at most this fast
      const most = (this.resolution / idle) * 1e6;
      if (Math.abs(this.speed) > most) this.speed = Math.sign(this.speed) * most;
    }
    if (this.ref && idle > Math.max(this.out === "drive" ? SPEED_ZERO_US : 60_000, 2 * this.period_us)) {
      this.speed = 0;
      this.ref = null;
      this.period_us = 0;
    }
  }
  /** One control step at `speed` deg/s (above 0) toward the direction of start(). */
  run(speed: number, now: number): void {
    const dt = Math.min((now - this.tick_us) * 1e-6, 0.01);
    this.tick_us = now;
    if (now - this.start_us > FEEDBACK_AFTER_US) {
      const error = (speed - this.speed * this.direction) / this.rated;
      this.integral = clamp(this.integral + (error * 100 * dt) / INTEGRAL_S, -INTEGRAL_MAX, INTEGRAL_MAX);
    }
    const feedforward = Math.max(this.min_duty, (speed / this.rated) * 100);
    const overdue = this.overdue_us !== 0 && now > this.overdue_us;
    // without a count no more than the limit, and that only now and then: else no more than the speed takes
    let tried: { since_us: number; left: number } | undefined = this.pushes[this.direction];
    if (tried && now - tried.since_us >= PUSH_EVERY_US) tried = undefined;
    const may = this.pushing || !tried || tried.left > 0;
    if (overdue && may && !this.pushing) {
      this.pushes[this.direction] = tried ??= { since_us: now, left: PUSHES };
      tried.left--;
      this.pushing = true;
      this.push_us = now;
    }
    let limit = 100;
    if (!this.counted || overdue) limit = may ? this.push_max : Math.min(feedforward, this.push_max);
    const power = clamp(feedforward + this.integral, 0, limit);
    // what it was asked to do since its last count, not its speed at this instant: that one changes all the time
    this.asked += speed * dt;
    if (this.overdue_us === 0 && this.asked >= OVERDUE_COUNTS * this.resolution) this.overdue_us = now + OVERDUE_US;
    const since = this.pushing ? this.push_us : this.overdue_us;
    const ramp = overdue ? Math.min((now - since) / PUSH_US, 1) : 0;
    this.push = (limit - power) * ramp;
    if (ramp < 1) this.full_us = 0;
    else if (this.full_us === 0) this.full_us = now;
    this.set("drive", power + this.push);
  }
  /** Pushed with all the power it may get for 150 ms, and no count forward for 300 ms. */
  blocked(now: number): boolean {
    return this.full_us !== 0 && now - this.full_us > PUSHED_US && now - this.best_us > STALL_MIN_US;
  }
  stalledNow(now: number): void {
    this.stalled = true;
    this.asked = 0;
    // all the power it may get did not turn it: the push failed. One that a motion's end cut short says
    // nothing, nor one that had only got there when the other wheel of a pair stalled: a free wheel counts a little later
    if (this.pushing && this.full_us !== 0 && now - this.full_us > TRIED_US)
      this.pushes[this.direction] = { since_us: now, left: 0 };
  }
}
