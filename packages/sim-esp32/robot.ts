// The robot around the emulated board: motors with their lag, slotted discs, an echo, a gyro chip, all moved 1 ms at a
// time. What the wheels do to the body, and what there is around it, is a Body: a world (world-body.ts), or the plant
// of the transcripts (test/plant.ts).
import { countsPerTurn, type BoardConfig, type MotorHardware } from "../driver-esp32/src/board-config";
import { motorStep, type MotorDrive, type MotorModel } from "../sim-world/motor";
import { glitchUs, QuadratureEncoder, SingleEncoder } from "./encoder";
import { MS, type Echo, type EncoderCount, type Hal, type Provision } from "./hal";

/** What the wheels carry, and what its sensors see. */
export interface Body {
  /** 1 ms in which the wheels turn this far (deg, forward positive): the share of it each one really does (1: all). */
  roll(left_deg: number, right_deg: number): [number, number];
  /** Of the body, counter-clockwise, deg/s, with whatever error the gyro has besides its bias. */
  rate(): number;
  /** To what the distance sensor sees, cm; Infinity with nothing in front. */
  distance(): number;
  pressed(): boolean;
}
/** A motor as it physically is. */
export interface MotorNature extends MotorModel {
  rated_deg_s: number;
  /** Below this power it does not turn: it coasts. */
  dead_pct: number;
}
/**
 * How the small brushed gear motors of these robots answer, ms: the firmware's own plant (firmware/esp32/PROTOCOL.md).
 * Not measured on a robot; docs/hardware-log.md has the row to run.
 */
export const GEAR_MOTOR: MotorModel = { tau_ms: 80, coast_ms: 600, brake_ms: 60, settle: 0 };
/** What the gyro chip reads at rest, deg/s: any MPU6050 has some, and the board finds it by itself. */
export const GYRO_BIAS_DEG_S = 1.5;
/** An MPU6050 filtered at 1 kHz gives a sample this often. */
export const GYRO_EVERY_US = 4 * MS;
const NO_ECHO_US = 40 * MS;
const STORE_US = 5 * MS;
const JOIN_US = 500 * MS;

interface Shaft {
  hw: MotorHardware;
  nature: MotorNature;
  deg: number; // of the output shaft, in its own positive direction
  speed: number;
  in1: number;
  in2: number;
  held: boolean; // it is driven, and what the wheels push against lets it turn less
  encoder: SingleEncoder | QuadratureEncoder;
}

export class Robot implements Omit<Hal, "random" | "send" | "close"> {
  body: Body;
  gyro: "ok" | "silent" | "absent" = "ok";
  /** Whose encoder has lost its wire: the wheel turns, and no edge reaches the board. */
  unplugged: "left" | "right" | "both" | null = null;
  private t = 1_000_000;
  private looks = 0;
  private config: BoardConfig | null = null;
  private shafts: Shaft[] = [];
  private pings = new Map<number, { at: number; echo: Echo }>();
  private sampled = new Map<number, number>();
  private stored_at = 0;

  constructor(
    body: Body,
    private readonly natureOf: (m: MotorHardware) => MotorNature,
    private provisioned: boolean,
  ) {
    this.body = body;
  }
  /** A clock moves between two looks at it: one that stood at whole milliseconds would hold back every "more than". */
  now = (): number => this.t + ++this.looks;

  begin(config: BoardConfig): void {
    const turns = this.shafts.map((s) => [s.deg, s.speed]); // the discs stay where they are
    this.config = config;
    this.shafts = Object.values(config.hardware.motors).map((hw, i) => {
      const [deg, speed] = turns[i] ?? [0, 0];
      const s = { hw, nature: this.natureOf(hw), deg: deg!, speed: speed!, in1: 0, in2: 0, held: false };
      const q = quarter(hw, deg!) & 3;
      const e = hw.encoder;
      const encoder =
        "a" in e
          ? new QuadratureEncoder(q === 1 || q === 2, q === 2 || q === 3)
          : new SingleEncoder(e.edges ?? 1, glitchUs(hw.rated_deg_s, countsPerTurn(e), e.edges ?? 1), high(q));
      return { ...s, encoder };
    });
    this.pings.clear();
  }
  end(): void {
    for (const s of this.shafts) s.in1 = s.in2 = 0;
  }
  drive(motor: number, in1: number, in2: number): void {
    const s = this.shafts[motor];
    if (!s || !(in1 >= 0 && in1 <= 1 && in2 >= 0 && in2 <= 1))
      throw new Error(`the board drove motor ${motor} with ${in1}, ${in2}`);
    s.in1 = in1;
    s.in2 = in2;
  }
  encoder(motor: number): EncoderCount {
    const { encoder } = this.shafts[motor]!;
    if (encoder instanceof SingleEncoder) encoder.settle(this.t);
    return encoder.read();
  }
  ping(sensor: number): void {
    const cm = this.body.distance();
    const echo: Echo = cm <= 400 ? { kind: "pulse", width_us: Math.round(cm * 58) } : { kind: "absent" };
    this.pings.set(sensor, { at: this.t + (echo.kind === "pulse" ? echo.width_us : NO_ECHO_US), echo });
  }
  echo(sensor: number): Echo | null {
    const p = this.pings.get(sensor);
    if (!p || this.t < p.at) return null;
    this.pings.delete(sensor);
    return p.echo;
  }
  gyroAnswers = (): boolean => this.gyro !== "absent";
  gyroSample(sensor: number): { t_us: number; rate_deg_s: number } | null {
    if (this.gyro !== "ok" || this.t % GYRO_EVERY_US !== 0 || this.sampled.get(sensor) === this.t) return null;
    this.sampled.set(sensor, this.t);
    const z = this.body.rate() + GYRO_BIAS_DEG_S;
    const s = Object.values(this.config!.hardware.sensors)[sensor]!;
    return { t_us: this.t, rate_deg_s: s.type === "mpu6050" && s.up === "-z" ? -z : z };
  }
  level(sensor: number): boolean {
    const s = Object.values(this.config!.hardware.sensors)[sensor]!;
    const low = s.type === "digital" && (s.active ?? (s.pull === "down" ? "high" : "low")) === "low";
    return this.body.pressed() !== low;
  }
  volts = (): number => 1.25;
  battery_v = 2;
  batteryVolts = (): number => this.battery_v;
  store(p: Provision | null): void {
    this.provisioned = p !== null;
    this.stored_at = this.t + STORE_US;
  }
  stored = (): boolean => this.t >= this.stored_at;
  wifi(): ReturnType<Hal["wifi"]> {
    if (!this.provisioned) return { state: "off" };
    if (this.t < this.stored_at + JOIN_US) return { state: "joining" };
    return { state: "on", ip: "192.0.2.10" }; // of the documentation's network: no board is there
  }

  /** What the shaft of `motor` really does, in the motor's own forward direction. null: no hello said what is wired. */
  shaft(motor: number): { deg: number; speed_deg_s: number; held: boolean; coasting: boolean } | null {
    const s = this.shafts[motor];
    if (!s) return null;
    const way = forward(s);
    const coasting = s.speed !== 0 && driven(s) === "coast";
    return { deg: s.deg * way + 0, speed_deg_s: s.speed * way + 0, held: s.held, coasting };
  }
  get rolling(): boolean {
    return this.shafts.some((s) => s.speed !== 0);
  }
  /** Every wheel stands still at once. */
  halt(): void {
    for (const s of this.shafts) s.speed = 0;
  }

  /** One millisecond of the motors, the body and the discs. */
  step(): void {
    this.t += MS;
    this.looks = 0;
    const turned = this.shafts.map((s) => motorStep(s.speed, driven(s), 1, s.nature.rated_deg_s, s.nature));
    const names = Object.keys(this.config?.hardware.motors ?? {});
    const { pair } = this.config ?? {};
    const [l, r] = pair ? [names.indexOf(pair.left), names.indexOf(pair.right)] : [-1, -1];
    const along = (i: number) => (i < 0 ? 0 : turned[i]!.d * forward(this.shafts[i]!));
    const [doneL, doneR] = this.body.roll(along(l), along(r));
    this.shafts.forEach((s, i) => {
      const share = i === l ? doneL : i === r ? doneR : 1;
      const from = s.deg;
      s.deg += turned[i]!.d * share;
      s.speed = share < 1 ? 0 : turned[i]!.v;
      s.held = share < 1 && typeof driven(s) !== "string";
      const side = i === l ? "left" : i === r ? "right" : undefined;
      if (this.unplugged !== side && !(side && this.unplugged === "both")) this.edges(s, from);
    });
  }
  /** The edges the disc makes between `from` and where the shaft is, at the time it passed them. */
  private edges(s: Shaft, from: number): void {
    const q0 = quarter(s.hw, from),
      q1 = quarter(s.hw, s.deg);
    const way = q1 > q0 ? 1 : -1;
    for (let q = q0; q !== q1;) {
      q += way;
      const at = ((way > 0 ? q : q + 1) - origin(s.hw)) / quartersPerDeg(s.hw);
      const t = this.t - MS + Math.floor(Math.min(1, Math.max(0, (at - from) / (s.deg - from))) * MS);
      const p = q & 3;
      if (s.encoder instanceof QuadratureEncoder) s.encoder.edge(p === 1 || p === 2, p === 2 || p === 3, t);
      else s.encoder.edge(high(q), t);
    }
  }
}

/** What the driver's two inputs make of the motor. */
const driven = (s: Shaft): MotorDrive => {
  const power = s.in1 - s.in2;
  if (s.in1 >= 1 && s.in2 >= 1) return "brake";
  return power === 0 || Math.abs(power) * 100 < s.nature.dead_pct - 1e-6 // 1 - 0.8 is a hair under 0.2
    ? "coast"
    : { run: power * s.nature.rated_deg_s };
};
/** 1 when the shaft's positive direction drives the robot forward. */
const forward = (s: Shaft): 1 | -1 => (s.hw.invert ? -1 : 1);
// A slot (or a cycle of two channels) has four quarters. A shaft starts as far from the count ahead as from the one
// behind: in the middle of the high half, or of a state of the two channels.
const high = (quarters: number): boolean => (quarters & 3) < 2;
const origin = (m: MotorHardware): number => ("a" in m.encoder ? 1.5 : 1);
const quartersPerDeg = (m: MotorHardware): number =>
  (countsPerTurn(m.encoder) / 360) * ("a" in m.encoder ? 1 : 4 / (m.encoder.edges ?? 1));
const quarter = (m: MotorHardware, deg: number): number => Math.floor(deg * quartersPerDeg(m) + origin(m) + 1e-9);
