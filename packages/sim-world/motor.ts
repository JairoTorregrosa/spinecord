// A DC motor's shaft on a computer: how its speed follows a command and how it runs down after it. The numbers are the
// caller's (each simulated device knows its motors); the maths is one.

/** What a motor is like, in ms. */
export interface MotorModel {
  /** Mechanical time constant: the shaft reaches 63 % of a new speed after it. */
  tau_ms: number;
  /** A released motor runs down at a constant deceleration that takes this long from full speed. */
  coast_ms: number;
  /** A braked one too; 0 = it stops at once, where the brake came. */
  brake_ms: number;
  /**
   * Within this fraction of full speed of the commanded one the shaft runs at it exactly. Default SETTLE_FRACTION.
   * 0 for a motor whose controller sets its power anew every step: it would answer each small change without a lag.
   */
  settle?: number;
}
/** What the driver does with the motor. */
export type MotorDrive = { run: number; full?: number } | "brake" | "coast";

/**
 * The lag reaches the commanded speed within this fraction of full speed, and from then on runs at it exactly: the
 * speed a device reports is then the commanded one, and a stopping motor reads exactly 0.
 */
const SETTLE_FRACTION = 0.002;

/**
 * One motor's speed (deg/s) over `h` ms, integrated exactly so that the result does not depend on how time is cut.
 * `rate`: the speed full power gives, unloaded.
 *
 * `run` is the speed the command asks for. A power command (`full` absent) is the motor's own first-order lag to the
 * speed that power gives. A speed command (`full` = the speed full power reaches now) is regulated inside the motor's
 * controller: its speed loop saturates at full power while the speed is short of the setpoint, so the shaft rises
 * along the full-power lag and holds the setpoint once there.
 */
export function motorStep(
  v0: number,
  how: MotorDrive,
  h: number,
  rate: number,
  model: MotorModel,
): { v: number; d: number } {
  const t = h / 1000,
    tau = model.tau_ms / 1000;
  if (typeof how === "object") {
    const vt = how.run,
      e0 = v0 - vt,
      eps = (model.settle ?? SETTLE_FRACTION) * rate;
    if (Math.abs(e0) <= eps) return { v: vt, d: vt * t };
    if (how.full !== undefined) {
      // Saturated: the full-power lag toward vp, until it crosses vt at ts.
      const vp = -Math.sign(e0) * how.full;
      if ((vp - vt) * -Math.sign(e0) > eps) {
        const ts = tau * Math.log((v0 - vp) / (vt - vp));
        const dAt = (u: number) => vp * u + (v0 - vp) * tau * (1 - Math.exp(-u / tau));
        if (t <= ts) return { v: vp + (v0 - vp) * Math.exp(-t / tau), d: dAt(t) };
        return { v: vt, d: dAt(ts) + vt * (t - ts) };
      }
      // the setpoint is at (or past) what full power reaches: nothing to saturate toward, the plain lag
    }
    const ts = tau * Math.log(Math.abs(e0) / eps);
    if (t <= ts) {
      const e = Math.exp(-t / tau);
      return { v: vt + e0 * e, d: vt * t + e0 * tau * (1 - e) };
    }
    return { v: vt, d: vt * t + e0 * tau * (1 - eps / Math.abs(e0)) };
  }
  const down = how === "coast" ? model.coast_ms : model.brake_ms;
  if (v0 === 0 || down === 0) return { v: 0, d: 0 };
  // Friction alone, or the brake: a constant deceleration.
  const f = rate / (down / 1000),
    s = Math.sign(v0),
    u0 = Math.abs(v0),
    ts = u0 / f,
    tt = Math.min(t, ts);
  return { v: t >= ts ? 0 : s * (u0 - f * t), d: s * (u0 * tt - (f * tt * tt) / 2) };
}
