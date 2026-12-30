// Shared by the tests: the car of the firmware's README on a table without noise, in emulated time.
import { createServer, type Socket } from "node:net";
import { Esp32Provider } from "../driver-esp32/src/provider";
import { parseEsp32File, type Esp32RobotFile } from "../driver-esp32/src/robot-file";
import { config, EXAMPLES } from "../sim-world/testkit";
import { NO_NOISE, World, type WorldConfig } from "../sim-world/world";
import { SimEsp32 } from "./sim";

export const LIMIT = 60;
export const CAR = {
  driver: "esp32",
  hardware: {
    motors: {
      left: { in1: 25, in2: 26, encoder: { pin: 34, counts_per_rev: 20 }, rated_deg_s: 1200 },
      right: { in1: 27, in2: 33, encoder: { pin: 35, counts_per_rev: 20 }, rated_deg_s: 1200 },
    },
    sensors: {
      front: { type: "hc-sr04", trig: 23, echo: 32 },
      gyro: { type: "mpu6050", sda: 21, scl: 22 },
    },
  },
  pair: { left: "left", right: "right" },
  profile: {
    id: "car",
    roles: { wheels: "esp32.pair", front: "esp32.front", heading: "esp32.gyro" },
    limits: { max_speed_pct: LIMIT, max_command_ms: 15000, max_program_ms: 60000, max_loop_ms: 60000 },
    notes: [],
    drivetrain: {
      type: "differential",
      pair_device: "esp32.pair",
      wheel_diameter_cm: 6.5,
      axle_track_cm: 13.8,
      forward_sign: 1,
      max_drive_cm: 100,
      max_turn_deg: 360,
      heading: { device: "heading", channel: "angle_deg" },
    },
  },
};
/** The car's file, changed by `edit`, parsed. */
export function carFile(edit: (raw: any) => void = () => {}): Esp32RobotFile {
  const raw = structuredClone(CAR);
  edit(raw);
  return parseEsp32File(raw, "car.json");
}
/** An empty floor 20 m square, the robot in its middle, looking along x. */
export const floor = (over: Partial<WorldConfig> = {}): WorldConfig =>
  config(EXAMPLES.lineOval, {
    width: 2000,
    height: 2000,
    start: { x: 1000, y: 1000, th: 0 },
    lines: [],
    boxes: [],
    noise: { ...NO_NOISE },
    ...over,
  });

/** Emulated time: whoever sleeps moves it, one timer per macrotask. A test file ends them all after each test. */
export class TestClock {
  private static readonly going = new Set<TestClock>();
  /** Whoever still sleeps, sleeps for ever: a board nobody closed would go on beside the next tests. */
  static stopAll = (): void => {
    for (const c of TestClock.going) c.stopped = true;
    TestClock.going.clear();
  };
  constructor() {
    TestClock.going.add(this);
  }
  private stopped = false;
  private t = 0;
  private timers: { at: number; wake: () => void }[] = [];
  private running = false;
  now = (): number => this.t;
  sleep = (ms: number): Promise<void> =>
    new Promise((wake) => {
      this.timers.push({ at: this.t + ms, wake });
      this.run();
    });
  private run(): void {
    if (this.running) return;
    this.running = true;
    setImmediate(() => {
      this.running = false;
      if (this.stopped) return;
      this.timers.sort((a, b) => a.at - b.at);
      const next = this.timers.shift();
      if (!next) return;
      this.t = Math.max(this.t, next.at);
      next.wake();
      if (this.timers.length) this.run();
    });
  }
}

export function onSim(o: { file?: Esp32RobotFile; world?: World; dead_duty_pct?: number } = {}) {
  const clock = new TestClock();
  const file = o.file ?? carFile();
  const sim = new SimEsp32({
    world: o.world ?? new World(floor(), 1),
    robot: file,
    dead_duty_pct: o.dead_duty_pct,
    now: clock.now,
    sleep: clock.sleep,
  });
  const connect = (token = sim.token) => {
    const link = sim.link();
    const provider = new Esp32Provider(link, {
      config: sim.config,
      token,
      roles: file.profile.roles,
      now: clock.now,
      sleep: clock.sleep,
    });
    return { link, provider };
  };
  return { clock, file, sim, connect, ...connect() };
}

/** The emulated board on a real TCP port of this computer. `chop`: its lines arrive in pieces of so many bytes. */
export async function serveBoard(sim: SimEsp32, o: { port?: number; chop?: number } = {}) {
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.setNoDelay(true);
    const link = sim.link();
    link.onLine((line) => {
      const bytes = Buffer.from(`${line}\n`);
      const size = o.chop ?? bytes.length;
      for (let i = 0; i < bytes.length; i += size) socket.write(bytes.subarray(i, i + size));
    });
    link.onClose(() => socket.end());
    let rest = "";
    socket.on("data", (d) => {
      const lines = (rest + d.toString()).split("\n");
      rest = lines.pop()!;
      for (const line of lines) if (!socket.writableEnded) link.send(line);
    });
    socket.on("error", () => {});
    socket.on("close", () => {
      sockets.delete(socket);
      void link.close();
    });
    void link.open();
  });
  await new Promise<void>((resolve) => server.listen(o.port ?? 0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  return {
    address: { host: "127.0.0.1", port },
    /** The network goes away: every connection is cut and nobody listens. */
    async cut(): Promise<void> {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
