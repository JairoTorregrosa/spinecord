// The board's program without its board: connections, commands, control and safety, on a Hal. A port of the firmware's
// C++ core (firmware/esp32/core/core.cpp), state by state and constant by constant; the transcripts of
// firmware/esp32/conformance hold the two together. A change there needs the same change here.
import { createHmac } from "node:crypto";
import { pinWarnings, readBoardConfig, type BoardConfig, type SensorHardware } from "../driver-esp32/src/board-config";
import { Gyro } from "./gyro";
import { MAX_CONNS, MS, SERIAL, type Echo, type Hal, type Provision } from "./hal";
import { Wheel } from "./wheel";

export const PROTO = 1;
export const FIRMWARE = "0.1.0";
export const WATCHDOG_MS = 1000;
export const MAX_LINE_IN = 2048;
const MAX_LINE_OUT = 4096;
const MAX_DEPTH = 16;
const HELLO_US = 5000 * MS;
const WRONG_MACS = 5;
const BLOCKED_US = 10_000 * MS;
const PROBE_US = 900 * MS; // the longest a hello waits for the sensors
const STOP_QUIET_US = 60 * MS; // silence of an encoder that means "stopped"
const STOP_MAX_US = 800 * MS;
const STOPS = 4;
const SETTLE_QUIET_US = 40 * MS;
const SETTLE_MAX_US = 150 * MS;
const REVERSE_MAX_US = 200 * MS;
const TURN_SETTLE_US = 400 * MS;
const TURN_CALM_US = 20 * MS;
const TURN_CALM_RATE = 2; // deg/s
const WRONG_WAY_DEG = 15;
const REACT_S = 0.005; // a turning body goes on this long at its rate before a brake bites
const BRAKE_S = 0.03; // and then this long, times the share of the rated speed it had
const SLOW_DOWN_S = 0.25; // a rotation slows when it is this far from its end
const DECEL_S = 0.4; // a braked move sheds its rated speed in this time
const CREEP = 0.25; // of the rated speed: the slowest a move ends at by itself
const SYNC_GAIN = 3; // deg/s per degree one wheel is ahead of the other
const SYNC_GAIN_WITH_HEADING = 0.1; // the heading leads: it also sees wheels that differ
const HEADING_GAIN = 8; // deg/s per degree off the heading
const PING_EVERY_US = 60 * MS;
const DEBOUNCE_TICKS = 5;
const MAX_READS = 16;
const DEFAULT_NAME = "esp32";

type Obj = Record<string, unknown>;
type Kind = "degrees" | "time" | "pair" | "rotate";
type Reason = "completed" | "timeout" | "stalled" | "preempted" | "sensor_lost" | "wrong_way";
type Bad = { ok: false; code: string; message: string };

interface Conn {
  link: "free" | "await_hello" | "active";
  since_us: number;
  nonce: string;
}
/** Reversing: braked until the wheels no longer turn the other way. Settling: over; its answer waits for the last counts. */
interface Motion {
  phase: "reversing" | "driving" | "settling" | "over";
  kind: Kind;
  reason: Reason;
  conn: number;
  id: number;
  wheels: Wheel[];
  from: number[];
  target: number[]; // counts from there, signed; time: only the sign
  arrived: boolean[];
  speed_pct: number;
  run_ms: number;
  brake: boolean;
  clamped: boolean;
  limited: boolean;
  hold: boolean;
  heading: number;
  turn: number;
  top_rate: number;
  accepted_us: number;
  drive_us: number;
  settle_us: number;
  calm_us: number;
}

const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const sign = (v: number): 1 | -1 => (v < 0 ? -1 : 1);
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const round = (v: number) => Math.sign(v) * Math.round(Math.abs(v));
const num = (v: number) => (Number.isFinite(v) ? round(v * 100) / 100 + 0 : null);
const whole = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;
const depth = (v: unknown): number =>
  typeof v === "object" && v !== null ? 1 + Math.max(0, ...Object.values(v).map(depth)) : 0;
const DEAD_ECHO = "the echo pin does not move: check the sensor's power and wiring";
const BAD_CHANNELS: Bad = {
  ok: false,
  code: "invalid_argument",
  message: "channels: expected names of this device's channels",
};
const NO_DEVICE: Bad = { ok: false, code: "unknown_device", message: "device: no such device" };
const KIND_OF = { "hc-sr04": "ultrasonic", mpu6050: "gyro", digital: "touch", analog: "analog" } as const;
const CHANNELS: Record<string, string[]> = {
  motor: ["position_deg", "speed_deg_s", "stalled", "power_pct"],
  motor_pair: ["left_deg", "right_deg"],
  ultrasonic: ["distance_cm"],
  gyro: ["angle_deg", "rate_deg_s"],
  touch: ["pressed"],
  analog: ["volts"],
  battery: ["voltage_v", "low"],
};

export class Board {
  private now: number;
  private stored: Provision;
  private readonly conns: Conn[] = Array.from({ length: MAX_CONNS }, (_, i) => ({
    link: i === SERIAL ? "await_hello" : "free",
    since_us: 0,
    nonce: "",
  }));
  private active = -1;
  private heard_us = 0;
  private wrong_macs = 0;
  private blocked_until_us = 0;

  private state: "idle" | "stopping" | "probing" | "ready" = "idle";
  private state_us = 0;
  private hello_id = 0;
  private next: BoardConfig | null = null;
  private config: BoardConfig | null = null;
  private wheels: Wheel[] = [];
  private pair: [Wheel, Wheel] | null = null;
  private sensors: [string, SensorHardware][] = [];
  private gyros = new Map<number, Gyro>();
  private heading: Gyro | null = null;
  private sonar: (Echo | null)[] = [];
  private pinging = -1;
  private ping_us = 0;
  private buttons: { level: boolean; differs: number }[] = [];
  private motions: Motion[] = [];
  private stops: { conn: number; id: number; since_us: number }[] = [];
  private storing: { conn: number; id: number; incoming: Provision | null } | null = null;

  constructor(
    private readonly hal: Hal,
    stored: Provision | null,
  ) {
    this.now = hal.now();
    this.stored = stored ?? { ssid: "", password: "", token: "", name: DEFAULT_NAME };
  }
  /** Something is going on that an answer waits for. */
  get busy(): boolean {
    return (
      this.motions.length > 0 ||
      this.stops.length > 0 ||
      this.storing !== null ||
      !["idle", "ready"].includes(this.state)
    );
  }

  // ---- connections -----------------------------------------------------------------------------------------------

  onConnect(conn: number): void {
    this.now = this.hal.now();
    if (!this.stored.token || this.storing || this.now < this.blocked_until_us) return this.hal.close(conn);
    const nonce = Buffer.from(this.hal.random(16)).toString("hex");
    this.conns[conn] = { link: "await_hello", since_us: this.now, nonce };
    this.sayHi(conn);
  }
  onClosed(conn: number): void {
    this.now = this.hal.now();
    if (this.conns[conn]!.link === "free") return; // the board closed it first
    if (conn === this.active) this.endSession(true);
    else this.drop(conn);
  }
  /** Forgets a TCP connection; the serial port goes back to waiting for a hello. */
  private drop(conn: number): void {
    const c = this.conns[conn]!;
    if (conn === SERIAL) c.link = "await_hello";
    else if (c.link !== "free") {
      c.link = "free";
      this.hal.close(conn);
    }
  }
  private sayHi(conn: number): void {
    const serial = conn === SERIAL;
    this.say(conn, {
      ev: "hi",
      proto: PROTO,
      fw: FIRMWARE,
      name: this.stored.name,
      ...(serial ? {} : { nonce: this.conns[conn]!.nonce }),
      auth: !serial,
    });
  }
  /** Ends what the active client was doing: brakes, answers its commands, and leaves nobody active. */
  private endSession(close: boolean, lastEvent?: string): void {
    const conn = this.active;
    if (conn < 0) return;
    this.preemptAll();
    // a stop from the cable, which stays, gets its answer when the wheels are still
    const over = conn === SERIAL ? [] : this.stops.filter((s) => s.conn === conn);
    this.stops = this.stops.filter((s) => !over.includes(s));
    for (const s of over) this.ok(s.conn, s.id, { motors_stopped: this.quiet(STOP_QUIET_US) });
    if (lastEvent) this.say(conn, { ev: lastEvent });
    this.active = -1;
    this.state = "idle";
    if (close) this.drop(conn);
    else if (this.conns[conn]!.link === "active")
      Object.assign(this.conns[conn]!, { link: "await_hello", since_us: this.now });
  }
  /** Brakes, and answers every command at once. */
  private preemptAll(): void {
    for (const w of this.wheels) w.brake();
    for (const m of this.motions.splice(0)) {
      if (m.phase !== "settling") m.reason = "preempted";
      this.finish(m);
    }
  }
  /** Somebody put the robot elsewhere: what ran ends, and positions and angles start at 0. The session goes on. */
  replaced(): void {
    this.now = this.hal.now();
    this.preemptAll();
    for (const w of this.wheels) w.resetPosition();
    this.resetGyros();
  }
  resetGyros(): void {
    for (const g of this.gyros.values()) g.reset();
  }

  // ---- answers ---------------------------------------------------------------------------------------------------

  private say(conn: number, line: Obj): boolean {
    if (this.conns[conn]!.link === "free") return true;
    const text = JSON.stringify(line);
    if (Buffer.byteLength(text) > MAX_LINE_OUT) return false;
    if (this.hal.send(conn, text)) return true;
    // the client does not read: what it misses would leave it waiting for ever
    if (conn === this.active) this.endSession(true);
    else this.drop(conn);
    return true;
  }
  private ok(conn: number, id: number, result: Obj): void {
    if (!this.say(conn, { id, ok: true, result }))
      this.fail(conn, id, "internal", "the answer does not fit in a line; ask for less at once");
  }
  private fail(conn: number, id: number | null, code: string, message: string): void {
    this.say(conn, { id, ok: false, code, message });
  }
  /** What a command that takes no time answers. */
  private instantly(conn: number, id: number): void {
    this.ok(conn, id, { measured: {}, reason: "completed", ms: 0, clamped: false });
  }

  // ---- lines -----------------------------------------------------------------------------------------------------

  onLine(conn: number, line: string): void {
    this.now = this.hal.now();
    if (this.conns[conn]!.link === "free") return;
    if (conn === this.active) this.heard_us = this.now;
    let root: unknown;
    try {
      root = Buffer.byteLength(line) <= MAX_LINE_IN ? JSON.parse(line) : undefined;
    } catch {
      root = undefined;
    }
    if (isObj(root) && depth(root) <= MAX_DEPTH) this.request(conn, root);
    else if (conn !== SERIAL && conn !== this.active) this.refuse(conn, null, "the first line must be a hello");
    else this.say(conn, { ev: "bad_line" });
  }
  private request(conn: number, r: Obj): void {
    const id = whole(r.id) ? r.id : null;
    const serial = conn === SERIAL,
      active = conn === this.active;
    if (r.op === "hello") return this.hello(conn, r, id);
    if (!serial && !active) return this.refuse(conn, id, "the first line must be a hello");
    if (r.op === "hb") return void this.say(conn, { ev: "hb" });
    if (r.op === "hi" && serial) return this.sayHi(conn);
    if (r.op === "abort") {
      for (const m of this.motions)
        if ((m.phase === "reversing" || m.phase === "driving") && m.conn === conn && m.id === r.target)
          this.settle(m, "preempted", true);
      return;
    }
    if (id === null) return this.fail(conn, null, "invalid_argument", "id: expected a whole number, 0 or more");
    if (r.op === "stop") return this.stop(conn, id);
    if (["provision", "forget", "status", "hi"].some((op) => op === r.op)) {
      if (!serial) return this.fail(conn, id, "unsupported", "this request is served on the serial port only");
      if (r.op === "status") return this.status(conn, id);
      return this.provision(conn, id, r.op === "provision" ? r : null);
    }
    if (r.op !== "read" && r.op !== "read_many" && r.op !== "command")
      return this.fail(
        conn,
        id,
        "unsupported",
        "op: expected hello, read, read_many, command, abort, stop or hb; on serial also hi, provision, forget or status",
      );
    if (!active) return this.fail(conn, id, "unauthorized", "say hello first");
    if (this.state !== "ready") return this.fail(conn, id, "busy", "the hello is not answered yet");
    if (r.op === "command") return this.command(conn, r, id);
    if (r.op === "read") {
      const got = this.readings(r);
      return got.ok ? this.ok(conn, id, got.result) : this.fail(conn, id, got.code, got.message);
    }
    if (!Array.isArray(r.reads) || r.reads.length > MAX_READS)
      return this.fail(conn, id, "invalid_argument", "reads: expected a list of at most 16 {device, channels}");
    this.ok(conn, id, { results: r.reads.map((x) => this.readings(isObj(x) ? x : {})) });
  }
  private refuse(conn: number, id: number | null, why: string): void {
    this.fail(conn, id, "unauthorized", why);
    if (conn === this.active) this.endSession(true);
    else this.drop(conn);
  }
  private hello(conn: number, r: Obj, id: number | null): void {
    if (conn !== SERIAL) {
      const mac = createHmac("sha256", this.stored.token).update(this.conns[conn]!.nonce, "ascii").digest("hex");
      if (r.mac !== mac) {
        if (++this.wrong_macs >= WRONG_MACS) {
          this.wrong_macs = 0;
          this.blocked_until_us = this.now + BLOCKED_US;
        }
        return this.refuse(conn, id, "mac: not the HMAC-SHA256 of this connection's nonce with the board's token");
      }
      this.wrong_macs = 0;
    }
    if (id === null) return this.fail(conn, null, "invalid_argument", "id: expected a whole number, 0 or more");
    if (this.storing) return this.fail(conn, id, "busy", "the provisioning is being stored");
    if (conn === this.active && this.state !== "ready" && this.state !== "idle")
      return this.fail(conn, id, "busy", "the hello before this one is not answered yet");

    if (r.polite !== undefined && typeof r.polite !== "boolean")
      return this.fail(conn, id, "invalid_argument", "polite: expected true or false");
    const another = this.active >= 0 && this.active !== conn;
    if (another && r.polite === true) {
      this.fail(conn, id, "busy", "another client drives this robot");
      return this.drop(conn);
    }

    this.endSession(another, another ? "taken_over" : undefined);
    const c = this.conns[conn]!;
    if (c.link === "free") return; // it stopped reading while its commands were answered
    c.since_us = this.now;
    try {
      this.next = readBoardConfig(r.config, { serial: conn === SERIAL });
    } catch (e) {
      return this.fail(conn, id, "misconfigured", (e as Error).message);
    }
    this.active = conn;
    c.link = "active";
    this.heard_us = this.now;
    this.hello_id = id;
    this.state = "stopping";
    this.state_us = this.now;
  }
  /** From an accepted hello to its answer. */
  private advanceState(): void {
    const { now } = this;
    if (this.state === "stopping" && (this.quiet(STOP_QUIET_US) || now - this.state_us >= STOP_MAX_US)) {
      this.hal.end();
      this.attach(this.next!);
      this.state = "probing";
      this.state_us = now;
      return; // the sensors' first answers come from the next tick on
    }
    if (this.state === "probing" && (this.sensorsReady() || now - this.state_us >= PROBE_US)) {
      this.state = "ready";
      this.heard_us = now;
      this.sayReady();
    }
  }
  private attach(config: BoardConfig): void {
    const { now, hal } = this;
    this.config = config;
    hal.begin(config);
    this.wheels = Object.entries(config.hardware.motors).map(
      ([name, m], i) => new Wheel(name, m, config.bounds.max_speed_pct, i, hal, now),
    );
    for (const w of this.wheels) w.coast();
    const wheel = (name: string) => this.wheels.find((w) => w.name === name)!;
    this.pair = config.pair ? [wheel(config.pair.left), wheel(config.pair.right)] : null;
    this.sensors = Object.entries(config.hardware.sensors);
    this.gyros = new Map();
    this.sensors.forEach(([, s], i) => {
      if (s.type === "mpu6050") this.gyros.set(i, new Gyro(i, s.up === "-z", hal, now));
    });
    this.heading = this.gyros.get(this.sensors.findIndex(([name]) => name === config.heading)) ?? null;
    this.sonar = this.sensors.map(() => null);
    this.buttons = this.sensors.map(() => ({ level: false, differs: 0 }));
    this.pinging = -1;
  }
  private sensorsReady(): boolean {
    return this.sensors.every(
      ([, s], i) =>
        (s.type !== "hc-sr04" || this.sonar[i] !== null) &&
        (s.type !== "mpu6050" || this.gyros.get(i)!.state !== "calibrating"),
    );
  }
  private sayReady(): void {
    const config = this.config!;
    const devices: Obj[] = this.wheels.map((w) => ({
      name: w.name,
      kind: "motor",
      resolution_deg: num(w.resolution),
      signed: w.signed,
    }));
    if (this.pair)
      devices.push({
        name: "pair",
        kind: "motor_pair",
        resolution_deg: num(Math.max(...this.pair.map((w) => w.resolution))),
        signed: this.pair.every((w) => w.signed),
        ...(this.heading && this.heading.state !== "absent" ? { rotate: true } : {}),
      });
    this.sensors.forEach(([name, s], i) => {
      const dead = s.type === "hc-sr04" && (this.sonar[i]?.kind ?? "dead") === "dead";
      const absent = s.type === "mpu6050" && this.gyros.get(i)!.state === "absent";
      const address = s.type === "mpu6050" ? (s.address ?? 0x68).toString(16) : "";
      devices.push({
        name,
        kind: KIND_OF[s.type],
        ...(dead ? { error: DEAD_ECHO } : {}),
        ...(absent ? { error: `no MPU6050 answers at address 0x${address}` } : {}),
      });
    });
    if (config.hardware.battery) devices.push({ name: "battery", kind: "battery" });
    const warnings = pinWarnings(config);
    if ([...this.gyros.values()].some((g) => g.state === "calibrating"))
      warnings.push("the gyro has not found its bias: keep the robot still");
    this.ok(this.active, this.hello_id, {
      proto: PROTO,
      fw: FIRMWARE,
      name: this.stored.name,
      watchdog_ms: WATCHDOG_MS,
      max_op_ms: config.bounds.max_op_ms,
      devices,
      warnings,
    });
  }

  // ---- reads -----------------------------------------------------------------------------------------------------

  /** What the gyro of sensor `i` says now; null while it says nothing (calibrating, silent, no hello yet). */
  gyro(i: number): { angle_deg: number; rate_deg_s: number } | null {
    const g = this.gyros.get(i);
    return g?.usable(this.now) ? { angle_deg: g.angle(), rate_deg_s: g.rate } : null;
  }
  private kindOf(device: unknown): { kind: string; index: number } | null {
    const motor = this.wheels.findIndex((w) => w.name === device);
    if (motor >= 0) return { kind: "motor", index: motor };
    const sensor = this.sensors.findIndex(([name]) => name === device);
    if (sensor >= 0) return { kind: KIND_OF[this.sensors[sensor]![1].type], index: sensor };
    if (this.pair && device === "pair") return { kind: "motor_pair", index: 0 };
    if (this.config?.hardware.battery && device === "battery") return { kind: "battery", index: 0 };
    return null;
  }
  private readings(r: Obj): { ok: true; result: Obj } | Bad {
    const d = this.kindOf(r.device);
    if (!d) return NO_DEVICE;
    const names = CHANNELS[d.kind]!;
    const wanted = r.channels ?? names;
    if (r.channels === null || !Array.isArray(wanted) || wanted.length < 1 || wanted.length > 4) return BAD_CHANNELS;
    if (!wanted.every((c) => names.includes(c as string))) return BAD_CHANNELS;
    const readings = wanted.map((channel: string) => ({ channel, ...this.value(d.kind, d.index, channel) }));
    return { ok: true, result: { readings, t_ms: Math.floor(this.now / MS) } };
  }
  private value(kind: string, i: number, channel: string): Obj {
    const none = (error: string) => ({ value: null, error });
    switch (kind) {
      case "motor": {
        const w = this.wheels[i]!;
        if (channel === "stalled") return { value: w.stalled };
        return {
          value: num(channel === "position_deg" ? w.position() : channel === "speed_deg_s" ? w.speed : w.power()),
        };
      }
      case "motor_pair":
        return { value: num(this.pair![channel === "left_deg" ? 0 : 1].position()) };
      case "ultrasonic": {
        const echo = this.sonar[i];
        if (!echo || echo.kind === "dead") return none(DEAD_ECHO);
        const cm = echo.kind === "pulse" ? echo.width_us / 58 : Infinity;
        return cm > 400 ? { ...none("no echo from 400 cm or nearer"), absent: true } : { value: num(Math.max(2, cm)) };
      }
      case "gyro": {
        const g = this.gyros.get(i)!;
        if (g.state === "absent") return none("the gyro does not answer");
        if (g.silent(this.now)) return none("the gyro stopped answering");
        if (g.state === "calibrating") return none("calibrating: keep the robot still");
        return { value: num(channel === "angle_deg" ? g.angle() : g.rate) };
      }
      case "touch":
        return { value: this.buttons[i]!.level };
      case "analog":
        return { value: num(this.hal.volts(i)) };
      default: {
        const b = this.config!.hardware.battery!;
        const v = this.hal.batteryVolts() * b.ratio;
        return { value: channel === "low" ? v < b.low_v : num(v) };
      }
    }
  }

  // ---- commands --------------------------------------------------------------------------------------------------

  private command(conn: number, r: Obj, id: number): void {
    const bad = (code: string, message: string) => this.fail(conn, id, code, message);
    if (r.args !== undefined && !isObj(r.args)) return bad("invalid_argument", "args: expected an object");
    const args = (r.args ?? {}) as Obj;
    const d = this.kindOf(r.device);
    if (!d) return bad(NO_DEVICE.code, NO_DEVICE.message);
    const own = (names: string) => names.split(" ").find((n) => n === r.command) ?? null;
    if (d.kind === "motor") {
      const command = own("run_degrees run_time brake reset_position");
      if (!command) return bad("unsupported", "command: a motor has run_degrees, run_time, brake and reset_position");
      return this.motorCommand(conn, id, this.wheels[d.index]!, command, args);
    }
    if (d.kind === "motor_pair") {
      const command = own(this.config!.heading === undefined ? "run_pair brake" : "run_pair rotate brake");
      if (!command)
        return bad(
          "unsupported",
          this.config!.heading === undefined
            ? "command: the pair has run_pair and brake; rotate needs a heading sensor"
            : "command: the pair has run_pair, rotate and brake",
        );
      return this.pairCommand(conn, id, command, args);
    }
    if (d.kind !== "gyro" || r.command !== "reset")
      return bad("unsupported", "command: this device has no such command");
    if (!this.arguments(conn, id, args, [], false)) return;
    this.gyros.get(d.index)!.reset();
    this.instantly(conn, id);
  }
  /** The numbers of `names` (all required) and `brake`; answers and returns null when one is missing or unknown. */
  private arguments(conn: number, id: number, args: Obj, names: string[], brake: boolean): number[] | null {
    const bad = (message: string) => {
      this.fail(conn, id, "invalid_argument", message);
      return null;
    };
    const known = brake ? [...names, "brake"] : names;
    for (const k of Object.keys(args))
      if (!known.includes(k)) return bad(`args: unknown argument "${k}"; expected ${known.join(", ") || "none"}`);
    for (const n of names)
      if (typeof args[n] !== "number" || !(Math.abs(args[n]) <= 1e6)) return bad(`args.${n}: expected a number`);
    if (args.brake !== undefined && typeof args.brake !== "boolean") return bad("args.brake: expected true or false");
    return names.map((n) => args[n] as number);
  }
  /** The speed to run at, cut to the limit; answers and returns null when it is not one. */
  private speed(conn: number, id: number, value: number, signed: boolean): { pct: number; clamped: boolean } | null {
    if (value === 0 || (value < 0 && !signed)) {
      this.fail(conn, id, "invalid_argument", `args.speed_pct: expected a number ${signed ? "other than" : "above"} 0`);
      return null;
    }
    const most = this.config!.bounds.max_speed_pct;
    return { pct: Math.min(most, Math.abs(value)), clamped: Math.abs(value) > most };
  }
  /** Answers `busy` and returns true while another command owns one of these wheels, or a stop is pending. */
  private taken(conn: number, id: number, wheels: Wheel[], what: string): boolean {
    const running = this.motions.some((m) => m.wheels.some((w) => wheels.includes(w)));
    if (running) this.fail(conn, id, "busy", `another command is using ${what}`);
    else if (this.stops.length) this.fail(conn, id, "busy", "a stop is not answered yet");
    return running || this.stops.length > 0;
  }
  private motorCommand(conn: number, id: number, w: Wheel, command: string, args: Obj): void {
    const turn = command === "run_degrees",
      moves = turn || command === "run_time";
    const v = this.arguments(conn, id, args, moves ? [turn ? "degrees" : "ms", "speed_pct"] : [], moves);
    if (!v) return;
    const speed = moves ? this.speed(conn, id, v[1]!, !turn) : null;
    if (moves && !speed) return;
    if (command === "run_time" && v[0]! < 1)
      return this.fail(conn, id, "invalid_argument", "args.ms: expected 1 or more");
    if (this.taken(conn, id, [w], "this motor")) return;
    if (!speed) {
      if (command === "brake") w.brake();
      else w.resetPosition();
      return this.instantly(conn, id);
    }
    const target = turn ? round(v[0]! / w.resolution) : sign(v[1]!);
    const m = this.accept(conn, id, turn ? "degrees" : "time", [w], [target], speed, args.brake !== false);
    m.run_ms = Math.trunc(v[0]!);
    this.start(m);
  }
  private pairCommand(conn: number, id: number, command: string, args: Obj): void {
    const pair = this.pair!;
    const run = command === "run_pair",
      moves = command !== "brake";
    const names = run ? ["left_deg", "right_deg", "speed_pct"] : moves ? ["angle_deg", "speed_pct"] : [];
    const v = this.arguments(conn, id, args, names, run);
    if (!v) return;
    const speed = moves ? this.speed(conn, id, v.at(-1)!, false) : null;
    if (moves && !speed) return;
    if (this.taken(conn, id, pair, "a motor of the pair")) return;
    if (!speed) {
      for (const w of pair) w.brake();
      return this.instantly(conn, id);
    }
    const g = this.heading;
    const heads = g?.usable(this.now) ?? false;
    if (!run && !heads)
      return this.fail(
        conn,
        id,
        "sensor_lost",
        g?.state === "calibrating"
          ? "the heading sensor has not found its bias: keep the robot still. Nothing moved"
          : "the heading sensor does not answer. Nothing moved",
      );
    const turn = run ? 0 : v[0]!;
    const target = run
      ? pair.map((w, i) => round(v[i]! / w.resolution))
      : turn === 0
        ? [0, 0]
        : [-sign(turn), sign(turn)];
    const m = this.accept(conn, id, run ? "pair" : "rotate", pair, target, speed, args.brake !== false);
    m.turn = turn;
    m.hold = run && heads && v[0] === v[1];
    if (heads) m.heading = g!.heading(this.now);
    this.start(m);
  }
  private accept(
    conn: number,
    id: number,
    kind: Kind,
    wheels: Wheel[],
    target: number[],
    speed: { pct: number; clamped: boolean },
    brake: boolean,
  ): Motion {
    const m: Motion = {
      phase: "driving",
      kind,
      reason: "completed",
      conn,
      id,
      wheels,
      from: wheels.map((w) => w.count),
      target,
      arrived: target.map((t) => t === 0),
      speed_pct: speed.pct,
      run_ms: 0,
      brake,
      clamped: speed.clamped,
      limited: false,
      hold: false,
      heading: 0,
      turn: 0,
      top_rate: 0,
      accepted_us: this.now,
      drive_us: this.now,
      settle_us: 0,
      calm_us: 0,
    };
    for (const w of wheels) w.stalled = false;
    this.motions.push(m);
    return m;
  }
  /** An accepted motion takes its wheels: at once, or after a brake when one still turns the other way. */
  private start(m: Motion): void {
    const against = m.wheels.some(
      (w, i) => !m.arrived[i] && w.direction !== sign(m.target[i]!) && w.quietUs(this.now) < SETTLE_QUIET_US,
    );
    if (!against) return this.drive(m);
    m.phase = "reversing";
    for (const w of m.wheels) w.brake();
  }
  private drive(m: Motion): void {
    m.phase = "driving";
    m.drive_us = this.now;
    m.wheels.forEach((w, i) => (m.arrived[i] ? w.brake() : w.start(sign(m.target[i]!), this.now)));
    this.advance(m);
  }

  // ---- motions ---------------------------------------------------------------------------------------------------

  private settle(m: Motion, reason: Reason, brake: boolean): void {
    for (const w of m.wheels) {
      if (reason === "stalled") w.stalledNow(this.now);
      if (brake) w.brake();
      else w.coast();
    }
    m.reason = reason;
    m.phase = "settling";
    m.settle_us = m.calm_us = this.now;
    // a wheel left to coast is still turning when the command is over: there is nothing to wait for
    if (reason === "completed" && !brake) this.finish(m);
  }
  private advance(m: Motion): void {
    const { now } = this;
    const quiet = m.wheels.every((w) => w.quietUs(now) >= SETTLE_QUIET_US);
    if (m.phase === "reversing") {
      if (quiet || now - m.accepted_us >= REVERSE_MAX_US) this.drive(m);
      return;
    }
    if (m.phase === "driving") return this.control(m);
    if (m.phase !== "settling") return;
    const age = now - m.settle_us;
    let over = quiet || age >= SETTLE_MAX_US;
    // a stop wants the wheels still, not the heading
    if (m.kind === "rotate" && !this.stops.length) {
      const g = this.heading!;
      if (g.silent(now)) m.reason = "sensor_lost";
      if (Math.abs(g.rate) >= TURN_CALM_RATE) m.calm_us = now;
      over &&= m.reason === "sensor_lost" || now - m.calm_us >= TURN_CALM_US || age >= TURN_SETTLE_US;
    }
    if (over) this.finish(m);
  }
  /** One step of a motion that drives: is it over, and if not, how fast each wheel should turn. */
  private control(m: Motion): void {
    const { now } = this;
    const want = m.wheels.map(() => 0);
    const ahead = m.wheels.map(() => 0); // degrees done, on the scale of the wheel that travels farther
    const g = this.heading;
    const hold = m.hold && g!.usable(now);
    let done = false;

    if (m.kind === "time") {
      done = now - m.drive_us >= m.run_ms * MS;
      want[0] = (m.speed_pct / 100) * m.wheels[0]!.rated;
    } else if (m.kind === "rotate") {
      if (g!.silent(now)) return this.settle(m, "sensor_lost", true);
      const way = sign(m.turn);
      const turned = (g!.heading(now) - m.heading) * way,
        left = Math.abs(m.turn) - turned,
        rate = g!.rate * way;
      if (turned < -WRONG_WAY_DEG) return this.settle(m, "wrong_way", true);
      m.top_rate = Math.max(m.top_rate, rate);
      const slow = m.top_rate > 0 ? left / (m.top_rate * SLOW_DOWN_S) : 1;
      let fastest = 0; // share of the rated speed
      m.wheels.forEach((w, i) => {
        const cruise = (m.speed_pct / 100) * w.rated;
        const creep = Math.min(cruise, (Math.max(CREEP * 100, w.min_duty + 5) / 100) * w.rated);
        want[i] = Math.max(creep, Math.min(cruise, cruise * slow));
        ahead[i] = w.angleOf((w.count - m.from[i]!) * w.direction);
        fastest = Math.max(fastest, want[i]! / w.rated);
      });
      done = m.turn === 0 || left <= Math.max(0, rate * (REACT_S + BRAKE_S * fastest));
    } else {
      const progress = (i: number) => (m.wheels[i]!.count - m.from[i]!) * sign(m.target[i]!);
      const targets = m.wheels.map((w, i) => Math.abs(w.angleOf(m.target[i]!)));
      const most = Math.max(...targets);
      // Wheels of different size keep the heading only with different counts: then the pair arrives as one, at its mean.
      const missing = m.wheels.reduce((sum, w, i) => sum + targets[i]! - w.angleOf(progress(i)), -1e-6);
      const share = targets.map((t) => (most > 0 ? t / most : 0)); // the wheel that travels farther has the share 1
      m.wheels.forEach((w, i) => {
        if (!m.arrived[i] && (hold ? missing <= 0 : progress(i) >= Math.abs(m.target[i]!))) {
          m.arrived[i] = true;
          if (m.brake) w.brake();
          else w.coast();
        }
        if (m.target[i] !== 0) ahead[i] = w.angleOf(progress(i)) / share[i]!;
      });
      done = m.arrived.every(Boolean);
      // one speed for the pair, so that slowing down does not turn the robot
      const front = hold ? (ahead[0]! + ahead[1]!) / 2 : Math.max(...ahead);
      const remaining = Math.max(0, most - front);
      m.wheels.forEach((w, i) => {
        const cruise = (m.speed_pct / 100) * w.rated;
        const slow = Math.max(Math.min(cruise, CREEP * w.rated), Math.sqrt(((2 * w.rated) / DECEL_S) * remaining));
        want[i] = (m.brake ? Math.min(cruise, slow) : cruise) * share[i]!;
      });
    }

    if (done) return this.settle(m, "completed", m.brake);
    if (now - m.accepted_us >= this.config!.bounds.max_op_ms * MS) {
      m.limited = true;
      return this.settle(m, "timeout", true);
    }
    if (m.wheels.length === 2 && m.target[0] !== 0 && m.target[1] !== 0) {
      // the wheel that is ahead slows down and the other speeds up
      let lean = (hold ? SYNC_GAIN_WITH_HEADING : SYNC_GAIN) * (ahead[0]! - ahead[1]!);
      if (hold) lean -= HEADING_GAIN * (g!.heading(now) - m.heading) * sign(m.target[0]!);
      for (const i of [0, 1]) {
        const most = want[i]! * 0.3;
        want[i]! += clamp(i === 0 ? -lean : lean, -most, most);
      }
    }
    if (m.wheels.some((w, i) => !m.arrived[i] && w.blocked(now))) return this.settle(m, "stalled", false);
    m.wheels.forEach((w, i) => {
      if (!m.arrived[i]) w.run(want[i]!, now);
    });
  }
  private finish(m: Motion): void {
    m.phase = "over";
    this.motions = this.motions.filter((x) => x !== m);
    const moved = m.wheels.map((w, i) => num(w.angleOf(w.count - m.from[i]!)));
    const measured: Obj = {
      ...(m.kind === "rotate" ? { angle_deg: num(this.heading!.heading(this.now) - m.heading) } : {}),
      ...(m.wheels.length === 2 ? { left_deg: moved[0], right_deg: moved[1] } : { degrees: moved[0] }),
      ...(m.limited ? { time_limited: true } : {}),
    };
    const error =
      m.reason === "sensor_lost"
        ? { code: "sensor_lost", message: "the heading sensor stopped answering; the robot braked" }
        : m.reason === "wrong_way"
          ? {
              code: "misconfigured",
              message:
                "the heading turned against the wheels; the robot braked. Check the motors' invert, pair and the gyro's up",
            }
          : null;
    if (error) return void this.say(m.conn, { id: m.id, ok: false, ...error, measured });
    const ms = Math.floor((this.now - m.accepted_us) / MS);
    this.ok(m.conn, m.id, { measured, reason: m.reason, ms, clamped: m.clamped });
  }
  private stop(conn: number, id: number): void {
    for (const w of this.wheels) w.brake();
    for (const m of [...this.motions])
      if (m.phase === "reversing" || m.phase === "driving") this.settle(m, "preempted", true);
    if (this.stops.length === STOPS)
      return this.fail(conn, id, "busy", "too many stops are waiting for their answer; the motors are braked");
    this.stops.push({ conn, id, since_us: this.now });
  }

  // ---- provisioning ----------------------------------------------------------------------------------------------

  private provision(conn: number, id: number, r: Obj | null): void {
    if (this.storing) return this.fail(conn, id, "busy", "the provisioning is being stored");
    if (this.motions.length) return this.fail(conn, id, "busy", "a motor is running");
    const text = (k: string, ok: (s: string) => boolean) => typeof r![k] === "string" && ok(r![k] as string);
    const wrong =
      r === null
        ? null
        : !text("ssid", (s) => s.length >= 1 && Buffer.byteLength(s) <= 32)
          ? "ssid: expected 1 to 32 bytes"
          : !text("password", (s) => s === "" || (s.length >= 8 && Buffer.byteLength(s) <= 63))
            ? 'password: expected 8 to 63 characters, or "" for an open network'
            : !text("token", (s) => s.length >= 16 && Buffer.byteLength(s) <= 128)
              ? "token: expected 16 to 128 characters"
              : !text("name", (s) => /^[a-z][a-z0-9-]{0,30}$/.test(s))
                ? 'name: expected a-z, then up to 30 of a-z, 0-9 and "-"'
                : null;
    if (wrong) return this.fail(conn, id, "invalid_argument", wrong);
    const incoming = r && { ssid: r.ssid, password: r.password, token: r.token, name: r.name };
    this.storing = { conn, id, incoming: incoming as Provision | null };
    // whoever holds the old token is out
    if (this.active > SERIAL) this.endSession(true);
    for (let i = 1; i < MAX_CONNS; i++) this.drop(i);
    this.hal.store(this.storing.incoming);
  }
  private status(conn: number, id: number): void {
    const { state, ip } = this.hal.wifi();
    const { name, token } = this.stored;
    this.ok(conn, id, { wifi: state, ...(ip === undefined ? {} : { ip }), name, provisioned: token !== "" });
  }

  // ---- time ------------------------------------------------------------------------------------------------------

  private quiet(us: number): boolean {
    return this.wheels.every((w) => w.quietUs(this.now) >= us);
  }
  private sense(): void {
    const { now, hal } = this;
    for (const w of this.wheels) w.sense(now);
    const still = this.quiet(STOP_QUIET_US);
    for (const g of this.gyros.values()) g.sense(still);
    this.sensors.forEach(([, s], i) => {
      if (s.type !== "digital") return;
      const b = this.buttons[i]!;
      const pressed = hal.level(i) !== ((s.active ?? (s.pull === "down" ? "high" : "low")) === "low");
      b.differs = pressed === b.level ? 0 : b.differs + 1;
      if (b.differs >= DEBOUNCE_TICKS) this.buttons[i] = { level: pressed, differs: 0 };
    });
    // one ping at a time: two sensors would hear each other
    if (this.pinging >= 0) this.sonar[this.pinging] = hal.echo(this.pinging) ?? this.sonar[this.pinging]!;
    if (now < this.ping_us) return;
    this.ping_us = now + PING_EVERY_US;
    const n = this.sensors.length;
    for (let k = 1; k <= n; k++) {
      const i = (Math.max(this.pinging, -1) + k + n) % n;
      if (this.sensors[i]![1].type !== "hc-sr04") continue;
      hal.ping(i);
      this.pinging = i;
      break;
    }
  }
  /** One millisecond of the board's control task. */
  tick(): void {
    this.now = this.hal.now();
    const { now } = this;
    if (this.config) this.sense();
    for (const m of [...this.motions]) this.advance(m);
    // the commands a stop ended are answered before it
    for (const s of this.motions.length ? [] : [...this.stops]) {
      if (!this.stops.includes(s)) continue; // answered when the session ended
      const quiet = this.quiet(STOP_QUIET_US);
      if (!quiet && now - s.since_us < STOP_MAX_US) continue;
      this.stops = this.stops.filter((x) => x !== s);
      this.ok(s.conn, s.id, { motors_stopped: quiet });
    }
    this.advanceState();
    if (this.active >= 0 && this.state === "ready" && now - this.heard_us >= WATCHDOG_MS * MS)
      this.endSession(true, "watchdog");
    for (let i = 1; i < MAX_CONNS; i++) {
      const c = this.conns[i]!;
      if (c.link === "await_hello" && now - c.since_us >= HELLO_US) this.refuse(i, null, "no hello in 5 s");
    }
    if (!this.storing || !this.hal.stored()) return;
    const { conn, id, incoming } = this.storing;
    this.storing = null;
    this.stored = incoming ?? { ssid: "", password: "", token: "", name: DEFAULT_NAME };
    this.ok(conn, id, { name: this.stored.name, provisioned: incoming !== null });
  }
}
