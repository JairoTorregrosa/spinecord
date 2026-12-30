// SimEsp32: an emulated ESP32 robot in a world, on the caller's clock, behind the same LineTransport a real board's
// socket is. The board runs the firmware's own logic (board.ts) once a millisecond; the robot around it is what the
// robot file says is wired, rolling in the 2D world's physics.
import { randomBytes } from "node:crypto";
import type { BoardConfig, MotorHardware } from "../driver-esp32/src/board-config";
import { DEFAULT_MIN_DUTY_PCT } from "../driver-esp32/src/board-config";
import { boardConfig, type Esp32RobotFile } from "../driver-esp32/src/robot-file";
import type { LineTransport } from "../driver-esp32/src/provider";
import { BoardToken } from "../driver-esp32/src/token";
import type { PhysicalDrive } from "../sim-world/physical-drive";
import { DEFAULT_PUSH_N, Rng, type World } from "../sim-world/world";
import type { WorldHost } from "../sim-world/world-provider";
import { Board } from "./board";
import { MAX_CONNS, MS, SERIAL, type Hal } from "./hal";
import { GYRO_EVERY_US, Robot, type Body, type MotorNature } from "./robot";

/**
 * How the small brushed gear motors of these robots answer, ms: the firmware's own plant (firmware/esp32/PROTOCOL.md).
 * Not measured on a robot; docs/hardware-log.md has the row to run.
 */
const GEAR_MOTOR = { tau_ms: 80, coast_ms: 600, brake_ms: 60 };
/** Noise of an MPU6050's rate behind its 44 Hz filter (0.005 deg/s per root Hz in its datasheet), deg/s. */
const GYRO_NOISE_DEG_S = 0.05;
/** How fast a hand turns the robot it picked up, deg/s: World.carry puts it down at once, and a gyro cannot. */
const HAND_DEG_S = 720;
/** How far an HC-SR04 hears, cm; nearer than the second it says that. */
export const ECHO_CM = { max: 400, min: 2 };
/** How often the board catches up with the clock: while an answer is pending, and else. */
const FAST_MS = 5;
const IDLE_MS = 100;
/** A clock that jumps further than this did so because the computer stood still: the robot stood still with it. */
const MAX_GAP_MS = 500;

export interface SimEsp32Options {
  world: World;
  /** What is wired to the board, and the limits its hello will carry. */
  robot: Pick<Esp32RobotFile, "hardware" | "pair" | "profile">;
  /** What the drivetrain physically is, where the profile believes something else. */
  drive?: Pick<PhysicalDrive, "wheel_diameter_cm" | "axle_track_cm" | "turn_scrub">;
  /** The power under which its motors really do not turn, percent. Default: each one's min_duty_pct. */
  dead_duty_pct?: number;
  /** What the board was provisioned with. Default: one made here, so that a twin never asks anybody for a token. */
  token?: string;
  now(): number;
  sleep(ms: number): Promise<void>;
}

/** Throws when a robot with this hardware cannot live in this world: the messages name what to change. */
export function checkTwinnable(hardware: Esp32RobotFile["hardware"], world: { terrain?: readonly unknown[] }): void {
  const of = (type: string) => Object.entries(hardware.sensors).filter(([, s]) => s.type === type);
  const why = (what: string) => new Error(`${what}: the twin of an ESP32 robot has no model of that`);
  const [analog] = of("analog");
  if (analog) throw why(`hardware.sensors.${analog[0]} is an analog sensor`);
  for (const [type, what] of [
    ["hc-sr04", "distance sensor (the world's body has the place of one)"],
    ["digital", "digital input (the world's body has one bumper, in front)"],
  ] as const) {
    const second = of(type)[1];
    if (second) throw why(`hardware.sensors.${second[0]} is a second ${what}`);
  }
  if (world.terrain?.length) throw why("the world has terrain (heights and slopes)");
}

/** What a robot's devices do and measure now, by their names in the robot file (SimEsp32.peek). */
export interface Esp32Peek {
  /** The shafts as they really turn, forward positive: `deg` since the twin started, `held` when something stops it. */
  motors: Record<string, { deg: number; speed_deg_s: number; held: boolean; coasting: boolean }>;
  /** By channel, without the world's noise; null: no echo came back; {}: it says nothing now. */
  sensors: Record<string, Record<string, number | null>>;
  battery_v: number | null;
}

class WorldBody implements Body {
  private felt: number;
  private hand = { t_ms: NaN, deg_s: 0 };
  constructor(
    readonly world: World,
    private readonly cm_per_deg: number | null,
    private readonly rng: Rng,
  ) {
    this.felt = world.carried_deg;
  }
  roll(left: number, right: number): [number, number] {
    if (this.cm_per_deg === null || (left === 0 && right === 0)) {
      this.world.wait(1);
      return [1, 1];
    }
    const blocked = this.world.stepWheels(left * this.cm_per_deg, right * this.cm_per_deg, 1);
    const share = blocked ? this.world.last_step_fraction : 1;
    return [share, share];
  }
  rate = () => this.world.gyroRateDegS() + this.byHand() + GYRO_NOISE_DEG_S * this.rng.gauss();
  /** Whatever hand turned it before now is not felt any more: the robot was put somewhere else. */
  placed(): void {
    this.felt = this.world.carried_deg;
  }
  /** The turn of a hand the gyro has yet to feel, sample by sample, deg/s. */
  private byHand(): number {
    const { t_ms, carried_deg } = this.world;
    if (this.hand.t_ms !== t_ms) {
      const sample_s = GYRO_EVERY_US / MS / 1000;
      const most = HAND_DEG_S * sample_s;
      const turn = Math.min(most, Math.max(-most, carried_deg - this.felt));
      this.felt += turn;
      this.hand = { t_ms, deg_s: turn / sample_s };
    }
    return this.hand.deg_s;
  }
  distance(): number {
    const d = this.world.coneDistance();
    return Number.isFinite(d) ? Math.max(0, d + this.world.cfg.noise.ultrasonic_cm * this.rng.gauss()) : d;
  }
  pressed = () => this.world.senseTouch() === 1;
}

/** One client's side of a TCP connection to the board. */
interface Socket {
  line(text: string): void;
  closed(reason: string): void;
}

export class SimEsp32 implements WorldHost {
  /** What a client answers the board's nonce with. */
  readonly token: BoardToken;
  private readonly robot: Robot;
  private readonly board: Board;
  private readonly sockets: (Socket | null)[] = Array.from({ length: MAX_CONNS }, () => null);
  private body: WorldBody;
  private last: number;
  private teleports: number;
  private pumping = false;
  private wake: (() => void) | null = null;

  constructor(private readonly o: SimEsp32Options) {
    checkTwinnable(o.robot.hardware, o.world.cfg);
    this.body = this.bodyIn(o.world);
    const token = o.token ?? randomBytes(24).toString("hex");
    this.token = new BoardToken(token, "the emulated board");
    const nature = (m: MotorHardware): MotorNature => ({
      ...GEAR_MOTOR,
      rated_deg_s: m.rated_deg_s,
      dead_pct: o.dead_duty_pct ?? m.min_duty_pct ?? DEFAULT_MIN_DUTY_PCT,
    });
    this.robot = new Robot(this.body, nature, true);
    const { battery } = o.robot.hardware;
    if (battery) this.robot.battery_v = (1.2 * battery.low_v) / battery.ratio; // charged: a twin's battery never empties
    const hal: Hal = Object.assign(this.robot, {
      random: (n: number) => randomBytes(n),
      send: (conn: number, line: string) => {
        const socket = this.sockets[conn];
        queueMicrotask(() => socket?.line(line));
        return true;
      },
      close: (conn: number) => {
        const socket = this.sockets[conn];
        this.sockets[conn] = null;
        queueMicrotask(() => socket?.closed("the board closed the connection"));
      },
    });
    this.board = new Board(hal, { ssid: "twin", password: "", token, name: "twin" });
    this.last = o.now();
    this.teleports = o.world.teleports;
  }

  get world(): World {
    return this.body.world;
  }
  /** What the robot file wires, as the hello says it. */
  get config(): BoardConfig {
    return boardConfig(this.o.robot, this.o.robot.profile);
  }
  setWorld(world: World): void {
    checkTwinnable(this.o.robot.hardware, world.cfg); // before anything changes
    this.tick();
    this.robot.body = this.body = this.bodyIn(world);
    this.teleports = world.teleports;
    this.robot.halt();
    this.board.replaced();
  }
  /** The gyro stops answering (a loose wire), or answers again. */
  silenceGyro(on: boolean): void {
    this.tick();
    this.robot.gyro = on ? "silent" : "ok";
  }
  /**
   * Runs the physics up to the clock and says what every device does, as a viewer shows it. Spends no noise: watching
   * changes nothing.
   */
  peek(): Esp32Peek {
    this.tick();
    const { motors, sensors, battery } = this.o.robot.hardware;
    const still = { deg: 0, speed_deg_s: 0, held: false, coasting: false };
    const measured = (type: string, i: number): Record<string, number | null> => {
      if (type === "mpu6050") return { ...this.board.gyro(i) };
      if (type === "digital") return { pressed: this.world.senseTouch() };
      const cm = this.world.coneDistance();
      return { distance_cm: cm <= ECHO_CM.max ? Math.max(ECHO_CM.min, cm) : null };
    };
    return {
      motors: Object.fromEntries(Object.keys(motors).map((name, i) => [name, this.robot.shaft(i) ?? still])),
      sensors: Object.fromEntries(Object.entries(sensors).map(([name, s], i) => [name, measured(s.type, i)])),
      battery_v: battery ? this.robot.battery_v * battery.ratio : null,
    };
  }
  private bodyIn(world: World): WorldBody {
    const d = this.o.robot.profile.drivetrain,
      real = this.o.drive ?? {};
    if (d)
      world.drive = {
        axle_track_cm: real.axle_track_cm ?? d.axle_track_cm,
        turn_scrub: real.turn_scrub ?? 0,
        push_n: DEFAULT_PUSH_N,
      };
    world.watch_echo = Object.values(this.o.robot.hardware.sensors).some((s) => s.type === "hc-sr04");
    const cm = d ? (Math.PI * (real.wheel_diameter_cm ?? d.wheel_diameter_cm)) / 360 : null;
    return new WorldBody(world, cm, new Rng(world.seed + 1));
  }

  /**
   * Runs the board and the physics up to the clock, a millisecond at a time. A robot that was put somewhere else starts
   * its gyro over, as the world's own does, and keeps the counts of its wheels: nobody turned them.
   */
  tick(): void {
    if (this.teleports !== this.world.teleports) {
      this.teleports = this.world.teleports;
      this.body.placed();
      this.board.resetGyros();
    }
    const t = this.o.now();
    if (t - this.last > MAX_GAP_MS) this.last = t - MAX_GAP_MS;
    for (; t - this.last >= 1; this.last++) {
      this.robot.step();
      this.board.tick();
    }
  }
  /** Keeps the board's time going while somebody is connected or a wheel turns: a brake and a watchdog wait for no caller. */
  private async pump(): Promise<void> {
    if (this.pumping) return;
    this.pumping = true;
    while (this.sockets.some(Boolean) || this.robot.rolling) {
      const nap = this.o.sleep(this.board.busy ? FAST_MS : IDLE_MS);
      await Promise.race([nap, new Promise<void>((resolve) => (this.wake = resolve))]);
      this.tick();
    }
    this.pumping = false;
  }

  /** A new line to the board, as a TCP connection is one: closed until it is opened. */
  link(): LineTransport {
    let conn = SERIAL;
    let onLine: (line: string) => void = () => {};
    let onClose: (reason: string) => void = () => {};
    const isOpen = () => conn !== SERIAL;
    const gone = (reason: string) => {
      if (!isOpen()) return;
      conn = SERIAL;
      onClose(reason);
    };
    return {
      open: async () => {
        if (isOpen()) throw new Error("the link is open already");
        this.tick();
        const free = this.sockets.findIndex((s, i) => i !== SERIAL && s === null);
        if (free < 0) throw new Error("the board takes no more connections");
        conn = free;
        this.sockets[free] = { line: (text) => conn === free && onLine(text), closed: gone };
        this.board.onConnect(free);
        void this.pump();
      },
      send: (line) => {
        if (!isOpen()) throw new Error("the link is closed");
        this.tick();
        this.board.onLine(conn, line);
        if (this.board.busy) this.wake?.();
      },
      onLine: (cb) => void (onLine = cb),
      onClose: (cb) => void (onClose = cb),
      close: async () => {
        if (!isOpen()) return;
        const mine = conn;
        this.tick();
        this.sockets[mine] = null;
        this.board.onClosed(mine);
        gone("closed here");
      },
    };
  }
}
