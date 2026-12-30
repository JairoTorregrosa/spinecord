// What a hello tells the board about the robot around it: which pin does what (firmware/esp32/PROTOCOL.md, CONFIG).
// The checks are the firmware's (firmware/esp32/core/config.cpp), with its words: a robot file is refused here, with the
// field named, before a board is asked, and the emulator refuses what the board refuses.

export const MAX_MOTORS = 4;
export const MAX_SENSORS = 8;
export const MAX_GYROS = 2;
/** No motion lasts longer than this on the board, ms. */
export const MAX_OP_MS = 3000;
/** The board cuts a motor's power below this as "does not turn" unless its file says otherwise, percent. */
export const DEFAULT_MIN_DUTY_PCT = 15;
const PINS = 40;

/** One channel (a slotted disc under an optical switch) or two (they say the direction too). */
export type Encoder =
  | { pin: number; counts_per_rev: number; edges?: 1 | 2 }
  | { a: number; b: number; counts_per_rev: number };
export interface MotorHardware {
  in1: number;
  in2: number;
  encoder: Encoder;
  /** Speed at full power, deg/s of the output shaft. */
  rated_deg_s: number;
  /** The power under which the motor does not turn, percent. */
  min_duty_pct?: number;
  /** Turns the motor and its encoder around. */
  invert?: boolean;
}
export type SensorHardware =
  | { type: "hc-sr04"; trig: number; echo: number }
  | { type: "mpu6050"; sda: number; scl: number; address?: number; up?: "z" | "-z" }
  | { type: "digital"; pin: number; pull?: "up" | "down"; active?: "low" | "high" }
  | { type: "analog"; pin: number };
export interface Esp32Hardware {
  motors: Record<string, MotorHardware>;
  sensors: Record<string, SensorHardware>;
  battery?: { pin: number; ratio: number; low_v: number };
}
export interface BoardConfig {
  bounds: { max_speed_pct: number; max_op_ms: number };
  hardware: Esp32Hardware;
  /** Names of two motors. */
  pair?: { left: string; right: string };
  /** The name of the mpu6050 a rotation turns by. */
  heading?: string;
}

/** The counts of a motor's output shaft in one turn, as the board counts them. */
export const countsPerTurn = (e: Encoder): number =>
  "pin" in e ? e.counts_per_rev * (e.edges ?? 1) : e.counts_per_rev;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const within = (list: number[]) => (pin: number) => list.includes(pin);
const inputOnly = within([34, 35, 36, 37, 38, 39]);
const flash = within([6, 7, 8, 9, 10, 11]);
const missing = within([20, 24, 28, 29, 30, 31]);
const uart = within([1, 3]);
const analog = (pin: number) => inputOnly(pin) || pin === 32 || pin === 33;
const strapping = within([0, 2, 5, 12, 15]);

const refuse = (message: string): never => {
  throw new Error(message);
};

class Reader {
  readonly used = new Set<number>();
  private readonly names = new Set<string>();
  private readonly buses: { at: string; sda: unknown; scl: unknown; address: number }[] = [];
  constructor(private readonly serial: boolean) {}

  object(v: unknown, where: string, known: string[]): Obj {
    if (!isObj(v)) return refuse(`${where}: expected an object`);
    for (const k of Object.keys(v)) if (!known.includes(k)) refuse(`${where}: unknown field "${k}"`);
    return v;
  }
  number(o: Obj, where: string, key: string, lo: number, hi: number): void {
    const v = o[key];
    if (typeof v !== "number" || !Number.isFinite(v) || v < lo || v > hi)
      refuse(`${where}.${key}: expected a number from ${lo} to ${hi}`);
  }
  integer(o: Obj, where: string, key: string, lo: number, hi: number): number {
    const v = o[key];
    return typeof v === "number" && Number.isInteger(v) && v >= lo && v <= hi
      ? v
      : refuse(`${where}.${key}: expected a whole number from ${lo} to ${hi}`);
  }
  oneOf(o: Obj, where: string, key: string, values: string[]): void {
    if (o[key] !== undefined && !values.includes(o[key] as string))
      refuse(`${where}.${key}: expected ${values.map((v) => `"${v}"`).join(" or ")}`);
  }
  pin(o: Obj, where: string, key: string, use: "input" | "pulled" | "output" | "bus" | "analog"): void {
    const p = this.integer(o, where, key, 0, PINS - 1);
    const at = `${where}.${key}`;
    if (missing(p)) refuse(`${at}: the ESP32 has no GPIO ${p}`);
    if (flash(p)) refuse(`${at}: GPIO ${p} belongs to the flash memory`);
    if ((use === "output" || use === "bus") && inputOnly(p)) refuse(`${at}: GPIO ${p} is input only`);
    if (use === "pulled" && inputOnly(p)) refuse(`${where}.pull: GPIO ${p} has no internal pull resistor`);
    if (use === "analog" && !analog(p))
      refuse(`${at}: GPIO ${p} cannot be read while Wi-Fi is on; analog pins are 32 to 39`);
    if (this.serial && uart(p)) refuse(`${at}: GPIO ${p} is the serial port in use`);
    if (this.used.has(p)) refuse(`${at}: GPIO ${p} is used twice`);
    this.used.add(p);
  }
  name(name: string, where: string): void {
    if (name.length < 1 || name.length > 24) refuse(`${where}: a name has 1 to 24 characters`);
    if (!/^[A-Za-z][A-Za-z0-9_-]*$/.test(name))
      refuse(`${where}: a name starts with a letter and holds letters, digits, "_" and "-"`);
    if (name === "pair" || name === "battery") refuse(`${where}: the name "${name}" is taken`);
    if (this.names.has(name)) refuse(`${where}: two devices named "${name}"`);
    this.names.add(name);
  }
  motor(name: string, raw: unknown): void {
    this.name(name, "hardware.motors");
    const at = `hardware.motors.${name}`;
    const m = this.object(raw, at, ["in1", "in2", "encoder", "rated_deg_s", "min_duty_pct", "invert"]);
    this.pin(m, at, "in1", "output");
    this.pin(m, at, "in2", "output");
    this.number(m, at, "rated_deg_s", 1, 100000);
    if (m.min_duty_pct !== undefined) this.number(m, at, "min_duty_pct", 0, 90);
    if (m.invert !== undefined && typeof m.invert !== "boolean") refuse(`${at}.invert: expected true or false`);
    const where = `${at}.encoder`;
    const two = isObj(m.encoder) && (m.encoder.a !== undefined || m.encoder.b !== undefined);
    const e = this.object(m.encoder, where, two ? ["a", "b", "counts_per_rev"] : ["pin", "counts_per_rev", "edges"]);
    this.integer(e, where, "counts_per_rev", 1, 100000);
    for (const key of two ? ["a", "b"] : ["pin"]) this.pin(e, where, key, "input");
    if (e.edges !== undefined) this.integer(e, where, "edges", 1, 2);
  }
  sensor(name: string, raw: unknown): void {
    this.name(name, "hardware.sensors");
    const at = `hardware.sensors.${name}`;
    const type = isObj(raw) ? raw.type : undefined;
    if (type === "hc-sr04") {
      const s = this.object(raw, at, ["type", "trig", "echo"]);
      this.pin(s, at, "trig", "output");
      this.pin(s, at, "echo", "input");
    } else if (type === "mpu6050") this.gyro(this.object(raw, at, ["type", "sda", "scl", "address", "up"]), at, name);
    else if (type === "digital") {
      const s = this.object(raw, at, ["type", "pin", "pull", "active"]);
      this.oneOf(s, at, "pull", ["up", "down"]);
      this.oneOf(s, at, "active", ["low", "high"]);
      this.pin(s, at, "pin", s.pull === undefined ? "input" : "pulled");
    } else if (type === "analog") this.pin(this.object(raw, at, ["type", "pin"]), at, "pin", "analog");
    else refuse(`${at}.type: expected "hc-sr04", "mpu6050", "digital" or "analog"`);
  }
  private gyro(s: Obj, at: string, name: string): void {
    const address = s.address === undefined ? 0x68 : this.integer(s, at, "address", 0x68, 0x69);
    this.oneOf(s, at, "up", ["z", "-z"]);
    if (this.buses.length === MAX_GYROS) refuse(`${at}: at most ${MAX_GYROS} mpu6050`);
    const bus = this.buses.find((b) => b.sda === s.sda && b.scl === s.scl);
    if (bus?.address === address) refuse(`${at}.address: ${bus.at} has the same one on this bus`);
    this.buses.push({ at: name, sda: s.sda, scl: s.scl, address });
    if (bus) return; // one bus, two sensors
    this.pin(s, at, "sda", "bus");
    this.pin(s, at, "scl", "bus");
  }
}

/**
 * Checks a hello's `config` as the board does and returns it, with `max_op_ms` cut to the board's own; throws the
 * board's message, which names the field. `serial`: the client is on the USB serial port, whose pins are then in use.
 */
export function readBoardConfig(raw: unknown, o: { serial: boolean }): BoardConfig {
  const r = new Reader(o.serial);
  const root = r.object(raw, "config", ["bounds", "hardware", "pair", "heading"]);
  const bounds = r.object(root.bounds, "bounds", ["max_speed_pct", "max_op_ms"]);
  r.number(bounds, "bounds", "max_speed_pct", 1, 100);
  const max_op_ms = Math.min(MAX_OP_MS, r.integer(bounds, "bounds", "max_op_ms", 1, 3600000));

  const hw = r.object(root.hardware, "hardware", ["motors", "sensors", "battery"]);
  const { motors, sensors } = hw;
  if (!isObj(motors)) return refuse("hardware.motors: expected an object");
  if (!isObj(sensors)) return refuse("hardware.sensors: expected an object");
  if (Object.keys(motors).length > MAX_MOTORS) refuse(`hardware.motors: at most ${MAX_MOTORS}`);
  if (Object.keys(sensors).length > MAX_SENSORS) refuse(`hardware.sensors: at most ${MAX_SENSORS}`);
  for (const [name, m] of Object.entries(motors)) r.motor(name, m);
  for (const [name, s] of Object.entries(sensors)) r.sensor(name, s);
  if (hw.battery !== undefined) {
    const at = "hardware.battery";
    const b = r.object(hw.battery, at, ["pin", "ratio", "low_v"]);
    r.pin(b, at, "pin", "analog");
    r.number(b, at, "ratio", 0.01, 1000);
    r.number(b, at, "low_v", 0, 1000);
  }
  if (root.pair !== undefined) {
    const pair = r.object(root.pair, "pair", ["left", "right"]);
    for (const side of ["left", "right"])
      if (typeof pair[side] !== "string" || !Object.hasOwn(motors, pair[side])) refuse(`pair.${side}: names no motor`);
    if (pair.left === pair.right) refuse("pair.right: the same motor as pair.left");
  }
  if (root.heading !== undefined) {
    const s = typeof root.heading === "string" && Object.hasOwn(sensors, root.heading) ? sensors[root.heading] : null;
    if (!isObj(s) || s.type !== "mpu6050") refuse("heading: names no mpu6050 sensor");
  }
  return { ...(root as unknown as BoardConfig), bounds: { ...(bounds as BoardConfig["bounds"]), max_op_ms } };
}

/** What the board warns of in its hello: pins it can use and that change something else. */
export function pinWarnings(config: BoardConfig): string[] {
  const r = new Reader(false);
  const { motors, sensors, battery } = config.hardware;
  for (const [name, m] of Object.entries(motors)) r.motor(name, m);
  for (const [name, s] of Object.entries(sensors)) r.sensor(name, s);
  if (battery) r.used.add(battery.pin);
  return [...r.used]
    .sort((a, b) => a - b)
    .flatMap((pin) =>
      uart(pin)
        ? [`GPIO ${pin} is the USB serial port: it is off until the board restarts`]
        : strapping(pin)
          ? [`GPIO ${pin} is a strapping pin: its level at power-on changes how the board starts`]
          : [],
    );
}
