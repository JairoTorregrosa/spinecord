// The board's reading of an MPU6050: bias found at rest, angle integrated. A port of firmware/esp32/core/gyro.cpp.
import type { Hal } from "./hal";

const WINDOW_US = 400_000;
const WINDOW_SAMPLES = 60; // a window with fewer has holes
const STEADY = 1.5; // deg/s from the lowest to the highest rate of a robot at rest
const MAX_BIAS = 20; // deg/s, the sensor's worst zero-rate output
const MAX_DRIFT = 1; // deg/s a known bias may move between two windows
const SILENT_US = 100_000;

export class Gyro {
  state: "absent" | "calibrating" | "ready";
  rate = 0;
  private bias = 0;
  private total = 0;
  private zero = 0;
  private window_us = 0;
  private n = 0;
  private sum = 0;
  private min = 0;
  private max = 0;

  constructor(
    private readonly sensor: number,
    private readonly upside_down: boolean,
    private readonly hal: Hal,
    private sample_us: number,
  ) {
    this.state = hal.gyroAnswers(sensor) ? "calibrating" : "absent";
  }
  silent(now: number): boolean {
    return now - this.sample_us > SILENT_US;
  }
  usable(now: number): boolean {
    return this.state === "ready" && !this.silent(now);
  }
  angle(): number {
    return this.total - this.zero;
  }
  reset(): void {
    this.zero = this.total;
  }
  /** Counts from the start: reset() moves only what a reading shows. Samples come late: the angle at this instant. */
  heading(now: number): number {
    return this.total + this.rate * Math.min(Math.max(0, now - this.sample_us), 20_000) * 1e-6;
  }
  /** `still`: every wheel is at rest, so a steady rate is the sensor's bias. */
  sense(still: boolean): void {
    if (this.state === "absent") return;
    for (let s = this.hal.gyroSample(this.sensor); s; s = this.hal.gyroSample(this.sensor)) {
      const raw = this.upside_down ? -s.rate_deg_s : s.rate_deg_s;
      if (s.t_us > this.sample_us) {
        const rate = raw - this.bias;
        // across a hole nobody knows what the robot did: the heading continues from where it was
        if (this.state === "ready" && s.t_us - this.sample_us <= SILENT_US)
          this.total += ((rate + this.rate) / 2) * (s.t_us - this.sample_us) * 1e-6;
        this.rate = rate;
        this.sample_us = s.t_us;
      }
      this.window(raw, still, s.t_us);
    }
  }
  private window(raw: number, still: boolean, t: number): void {
    if (!still) {
      this.n = 0;
      return;
    }
    if (this.n === 0) {
      this.window_us = t;
      this.sum = 0;
      this.min = this.max = raw;
    }
    this.n++;
    this.sum += raw;
    this.min = Math.min(this.min, raw);
    this.max = Math.max(this.max, raw);
    if (this.max - this.min > STEADY) {
      this.n = 0;
      return;
    }
    if (t - this.window_us < WINDOW_US) return;
    const mean = this.sum / this.n;
    const near = this.state === "calibrating" ? Math.abs(mean) < MAX_BIAS : Math.abs(mean - this.bias) < MAX_DRIFT;
    if (this.n >= WINDOW_SAMPLES && near) {
      this.bias = mean;
      this.rate = raw - mean;
      this.state = "ready";
    }
    this.n = 0;
  }
}
