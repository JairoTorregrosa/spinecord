// Drivetrain moves on wheels that are not ideal (CONTRACT §4, Coarse encoders and Every wheel): motors that lag, coast
// and differ, encoders that show 18 degrees at a time, a wheel that is held, a device that keeps its wheels in step or
// holds the heading.
import { describe, expect, test } from "bun:test";
import type { CommandResult, DeviceSpec, Provider, Reading, RobotTool, Value } from "../protocol/types";
import { FakeClock } from "./clock";
import { createRuntime } from "./runtime";

const COUNT = 18;
const WHEEL = 6.5;
const TRACK = 13.8;
const HEADING_PER_COUNT = (COUNT * WHEEL) / (2 * TRACK); // 4.2 degrees: one count of one wheel
const OP_MS = 3000;
type Two = [number, number];
interface PlantOptions {
  motors?: Two; // share of the commanded speed each motor reaches
  tread?: Two; // way a wheel makes per degree, against its nominal size
  hold?: boolean; // equal targets: the device keeps the heading, and is done when the two wheels together are
  jam?: 0 | 1; // the wheel that does not turn
  mute?: boolean; // the device never says "stalled"
  count?: number;
  link_ms?: number;
  phase?: Two; // where between two edges each wheel stands at the start, 0..1
}
/** A two-wheeled car with its own controller: the operation runs on the device, 2 ms at a time. */
class Plant implements Provider {
  readonly id = "car";
  readonly backend = "sim";
  readonly stop_worst_ms = 900;
  readonly sent: { left_deg: number; right_deg: number }[] = [];
  heading = 0;
  private readonly shaft: Two;
  private readonly zero: Two;
  private readonly speed: Two = [0, 0];
  private readonly count: number;
  constructor(
    private readonly clock: FakeClock,
    readonly o: PlantOptions,
  ) {
    this.count = o.count ?? COUNT;
    this.shaft = (o.phase ?? [0.5, 0.5]).map((p) => p * this.count) as Two;
    this.zero = [this.edges(0), this.edges(1)];
  }
  private edges(i: 0 | 1): number {
    return Math.floor(this.shaft[i] / this.count + 1e-9);
  }
  private shown(i: 0 | 1): number {
    return (this.edges(i) - this.zero[i]) * this.count;
  }
  /** 2 ms of the motors: they follow `want` with a lag of 80 ms, or brake within 60 ms where it is null. */
  private async tick(want: (number | null)[]): Promise<void> {
    await this.clock.sleep(2);
    const way = ([0, 1] as const).map((i) => {
      const w = want[i];
      const v = this.speed[i];
      if (this.o.jam === i) this.speed[i] = 0;
      else if (w === null || w === undefined) this.speed[i] = Math.abs(v) < 40 ? 0 : v - Math.sign(v) * 40;
      else this.speed[i] = v + ((w * (this.o.motors?.[i] ?? 1) - v) * 2) / 80;
      const deg = this.speed[i] * 0.002;
      this.shaft[i] += deg;
      return deg * (this.o.tread?.[i] ?? 1);
    });
    this.heading += ((way[1]! - way[0]!) * WHEEL) / (2 * TRACK);
  }
  async devices(): Promise<DeviceSpec[]> {
    const deg = (name: string) => ({
      name,
      type: "number" as const,
      unit: "deg",
      description: name,
      resolution: this.count,
    });
    const params = (properties: object, required: string[]) =>
      ({ type: "object", properties, required, additionalProperties: false }) as DeviceSpec["commands"][0]["params"];
    const base = { provider: this.id, roles: [] };
    return [
      {
        ...base,
        id: "car.pair",
        kind: "motor_pair",
        description: "Wheels.",
        channels: [deg("left_deg"), deg("right_deg")],
        commands: [
          {
            name: "run_pair",
            description: "Turns both wheels.",
            moves: true,
            bound: { kind: "ms", max: OP_MS },
            params: params(
              { left_deg: { type: "number" }, right_deg: { type: "number" }, speed_pct: { type: "number" } },
              ["left_deg", "right_deg", "speed_pct"],
            ),
          },
          {
            name: "brake",
            description: "Brakes.",
            moves: false,
            bound: { kind: "instant", max: 0 },
            params: params({}, []),
          },
        ],
      },
      {
        ...base,
        id: "car.gyro",
        kind: "gyro",
        description: "Heading.",
        channels: [{ name: "angle_deg", type: "number", unit: "deg", description: "Heading." }],
        commands: [],
      },
    ];
  }
  onDevicesChanged(): () => void {
    return () => {};
  }
  async read(device: string, channels: string[] = []): Promise<Reading[]> {
    await this.clock.sleep((this.o.link_ms ?? 10) / 2);
    const value = { left_deg: this.shown(0), right_deg: this.shown(1), angle_deg: this.heading } as Record<
      string,
      number
    >;
    const got = channels.map((channel) => ({ device, channel, value: value[channel]!, ts: this.clock.now() }));
    await this.clock.sleep((this.o.link_ms ?? 10) / 2);
    return got;
  }
  async command(_: string, name: string, args: Record<string, Value>, signal: AbortSignal): Promise<CommandResult> {
    const link = (this.o.link_ms ?? 10) / 2;
    let aborted = false;
    signal.addEventListener("abort", () => void this.clock.sleep(link).then(() => (aborted = true)));
    await this.clock.sleep(link);
    const start = this.clock.now();
    const result = async (reason: CommandResult["reason"], measured: Record<string, Value>): Promise<CommandResult> => {
      await this.clock.sleep(link);
      return { requested: args, measured, clamped: false, reason, ms: this.clock.now() - start };
    };
    if (name === "brake") return result("completed", {});
    const ask: Two = [Number(args.left_deg), Number(args.right_deg)];
    this.sent.push({ left_deg: ask[0], right_deg: ask[1] });
    const from: Two = [this.shown(0), this.shown(1)];
    const h0 = this.heading;
    const far = Math.max(...ask.map(Math.abs));
    const full = Number(args.speed_pct) * 12;
    const best: Two = [0, 0];
    const since: Two = [start, start];
    const hold = !!this.o.hold && ask[0] === ask[1];
    for (;;) {
      const done = ([0, 1] as const).map((i) => (this.shown(i) - from[i]) * Math.sign(ask[i])) as Two;
      const share = ([0, 1] as const).map((i) => (ask[i] ? done[i] / Math.abs(ask[i]) : 1)) as Two;
      const over = ([0, 1] as const).map((i) =>
        hold ? done[0] + done[1] >= 2 * far : done[i] >= Math.abs(ask[i]),
      ) as [boolean, boolean];
      const now = this.clock.now();
      let reason: CommandResult["reason"] | undefined;
      if (over[0] && over[1]) reason = "completed";
      else if (aborted) reason = "preempted";
      else if (now - start >= OP_MS) reason = "timeout";
      for (const i of [0, 1] as const) {
        if (done[i] > best[i]) [best[i], since[i]] = [done[i], now];
        // three counts are overdue at the slowest it is ever asked to turn, and 300 ms at least
        const due = Math.max(300, (3000 * COUNT * far) / (0.3 * full * Math.max(1, Math.abs(ask[i]))));
        if (!reason && !this.o.mute && !over[i] && now - since[i] > due) reason = "stalled";
      }
      if (reason) {
        for (let t = 0; t < 100; t += 2) await this.tick([null, null]);
        const measured = { left_deg: this.shown(0) - from[0], right_deg: this.shown(1) - from[1] };
        return result(reason, reason === "timeout" ? { ...measured, time_limited: true } : measured);
      }
      await this.tick(
        ([0, 1] as const).map((i) => {
          if (over[i]) return null;
          const v = (full * ask[i]) / far;
          // the wheel that is ahead waits for the other; or the one that turned the robot away does
          const lean = hold
            ? (i ? -1 : 1) * (this.heading - h0) * Math.sign(ask[i]) * 0.1
            : (-(share[i] - Math.min(...share)) * far) / COUNT / 4;
          return v * Math.min(1.3, Math.max(0.3, 1 + lean));
        }),
      );
    }
  }
  async stop(): Promise<{ motors_stopped: boolean }> {
    return { motors_stopped: true };
  }
}
function car(o: PlantOptions = {}, heading = true, max_command_ms = 30000) {
  const clock = new FakeClock();
  const plant = new Plant(clock, o);
  const rt = createRuntime({
    clock,
    providers: [plant],
    profile: {
      id: "car",
      roles: {},
      notes: [],
      limits: { max_speed_pct: 100, max_command_ms, max_program_ms: 60000, max_loop_ms: 30000 },
      drivetrain: {
        type: "differential",
        pair_device: "car.pair",
        wheel_diameter_cm: WHEEL,
        axle_track_cm: TRACK,
        forward_sign: 1,
        max_drive_cm: 300,
        max_turn_deg: 360,
        ...(heading ? { heading: { device: "car.gyro", channel: "angle_deg" } } : {}),
      },
    },
  });
  const call = async (tool: RobotTool, args: Record<string, unknown>) =>
    (await rt.call(tool, args, new AbortController().signal)).data as any;
  return { plant, call };
}
// watched for the whole move, and never met
const NEVER = { device: "car.gyro", channel: "angle_deg", op: "gt", value: 1e6 };
const WATCHED = [{}, { until: NEVER }];
const degrees = (cm: number) => (cm * 360) / (Math.PI * WHEEL);

describe("wheels that differ, 18 degrees per count", () => {
  test("a motor a fifth slower: the wheels make the same way and the robot goes straight, watched or not", async () => {
    for (const motors of [
      [1, 0.8],
      [0.8, 1],
    ] as Two[])
      for (const watch of WATCHED) {
        const s = car({ motors });
        const d = await s.call("drive", { distance_cm: 30, speed_pct: 10, ...watch });
        expect(d.reason).toBe("completed");
        expect(d.problem).toBeUndefined();
        expect(Math.abs(d.measured.left_deg - d.measured.right_deg)).toBeLessThanOrEqual(COUNT);
        expect(Math.abs(d.measured.left_deg - degrees(30))).toBeLessThanOrEqual(1.5 * COUNT);
        expect(Math.abs(s.plant.heading)).toBeLessThanOrEqual(3 * HEADING_PER_COUNT);
      }
  });

  test("a held wheel ends the move stalled at once and the problem names it, on either side, watched or not", async () => {
    for (const jam of [0, 1] as const)
      for (const watch of WATCHED)
        for (const heading of [true, false])
          for (const [tool, args] of [
            ["drive", { distance_cm: 60 }],
            ["drive", { distance_cm: -60 }],
            ["turn", { angle_deg: 180 }],
            ["arc", { radius_cm: 25, angle_deg: 90 }],
          ] as const) {
            const s = car({ jam }, heading);
            const d = await s.call(tool, { ...args, speed_pct: 30, ...watch });
            expect([tool, jam, d.reason]).toEqual([tool, jam, "stalled"]);
            expect(d.problem).toContain(`${jam ? "right_deg" : "left_deg"} turned 0 of the`);
            expect(d.ms).toBeLessThan(2000);
          }
  });

  test("a held wheel that the time runs out on is named too: by a move, by run_pair and by a program", async () => {
    const pair = { device: "car.pair", command: "run_pair", args: { left_deg: 3600, right_deg: 3600, speed_pct: 30 } };
    for (const jam of [0, 1] as const)
      for (const count of [COUNT, 1])
        for (const [tool, args, ms] of [
          ["drive", { distance_cm: 150, speed_pct: 30 }, 400],
          ["command_device", pair, 3000],
        ] as const) {
          const s = car({ jam, mute: true, count }, true, ms);
          const why = `${jam ? "right_deg" : "left_deg"} counted nothing`;
          const d = await s.call(tool, args);
          expect(d.reason).toBe("timeout");
          expect(d.problem).toContain(why);
          expect(d.problem).not.toContain(jam ? "left_deg" : "right_deg");
          const p = await s.call("run_program", { body: { call: { tool, args } } });
          expect(p.steps[0]).toMatchObject({ reason: "timeout", problem: d.problem });
        }
    // a move that is only too long has no problem
    const free = await car({}, true, 1000).call("drive", { distance_cm: 150, speed_pct: 30 });
    expect(free.reason).toBe("timeout");
    expect(free.problem).toBeUndefined();
  });

  test("a held wheel on a device that says nothing: stalled after one operation, whether it holds the heading or not", async () => {
    for (const jam of [0, 1] as const)
      for (const hold of [false, true])
        for (const watch of WATCHED) {
          const s = car({ jam, hold, mute: true });
          const d = await s.call("drive", { distance_cm: 150, speed_pct: 30, ...watch });
          expect(d).toMatchObject({ reason: "stalled", chunks: 1 });
          expect(d.problem).toContain(`${jam ? "right_deg" : "left_deg"} turned 0 of the`);
        }
    // held near its end, the free wheel of a device that holds the heading makes the way of both: not the move
    const s = car({ jam: 1, hold: true, mute: true });
    const d = await s.call("drive", { distance_cm: 10, speed_pct: 60 });
    expect(d.measured.left_deg).toBeGreaterThan(1.5 * degrees(10));
    expect(d.reason).toBe("stalled");
    expect(d.problem).toMatch(/right_deg turned 0 of the .* degrees asked, and the heading changed by -\d/);
  });

  test("a drive longer than one operation: each wheel is sent what it still misses, in counts", async () => {
    for (const watch of WATCHED) {
      const s = car({ motors: [1, 0.8] }, false);
      const d = await s.call("drive", { distance_cm: 100, speed_pct: 15, ...watch });
      expect(d.reason).toBe("completed");
      expect(d.chunks).toBeGreaterThan(2);
      expect(d.chunks).toBe(s.plant.sent.length);
      const target = Math.round(degrees(100) / COUNT) * COUNT;
      expect(s.plant.sent[0]).toEqual({ left_deg: target, right_deg: target });
      for (const { left_deg, right_deg } of s.plant.sent)
        for (const x of [left_deg, right_deg]) expect(x % COUNT).toBe(0);
      for (const k of ["left_deg", "right_deg"]) expect(Math.abs(d.measured[k] - target)).toBeLessThanOrEqual(COUNT);
    }
    // a shaft pushed on by two counts between two operations is not sent them again; with a heading sensor, the robot
    // turned by them, or did not (the wheel slipped): then evening the counts out would turn it
    for (const [heading, turns, apart] of [
      [false, 0, 2],
      [true, 1, 2],
      [true, 0, 0],
    ] as const) {
      const s = car({}, heading);
      const command = s.plant.command.bind(s.plant);
      s.plant.command = async (...a) => {
        const r = await command(...a);
        if (s.plant.sent.length === 1) {
          s.plant["shaft"][0] += 2 * COUNT;
          s.plant.heading -= turns * 2 * HEADING_PER_COUNT;
        }
        return r;
      };
      await s.call("drive", { distance_cm: 60, speed_pct: 15 });
      expect(s.plant.sent[1]!.right_deg - s.plant.sent[1]!.left_deg).toBe(apart * COUNT);
    }
  });

  test("arcs: both wheels end within a count of their own way", async () => {
    for (const [radius_cm, angle_deg] of [
      [15, 90],
      [15, -90],
      [30, 90],
      [4, 180],
    ] as Two[])
      for (const watch of WATCHED) {
        const s = car({ motors: [0.9, 1] });
        const d = await s.call("arc", { radius_cm, angle_deg, speed_pct: 20, ...watch });
        expect(d.reason).toBe("completed");
        const way = (side: number) => degrees((Math.abs(angle_deg) * Math.PI * (radius_cm + (side * TRACK) / 2)) / 180);
        const outer = angle_deg > 0 ? "right_deg" : "left_deg";
        const inner = angle_deg > 0 ? "left_deg" : "right_deg";
        expect(Math.abs(d.measured[outer] - way(1))).toBeLessThanOrEqual(1.5 * COUNT);
        expect(Math.abs(d.measured[inner] - way(-1))).toBeLessThanOrEqual(1.5 * COUNT);
      }
  });

  test("any speed, link, motors and phase: straight within what the encoders can show", async () => {
    let seed = 1;
    const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
    // the two wheels show one count of difference at most, and each stands somewhere inside its last one
    const most = 3 * HEADING_PER_COUNT;
    let crooked = 0;
    for (let i = 0; i < 80; i++) {
      const o: PlantOptions = {
        motors: [0.8 + 0.2 * random(), 0.8 + 0.2 * random()],
        phase: [random(), random()],
        link_ms: 4 + 100 * random(),
        hold: i % 4 === 3,
      };
      const args = { distance_cm: 5 + 45 * random(), speed_pct: 8 + 50 * random(), ...WATCHED[i % 2] };
      const s = car(o);
      const d = await s.call("drive", args);
      const where = JSON.stringify([o, args, d]);
      // nor is it done when the heading is off by more than one count on each wheel, and it says so
      const straight = Math.abs(s.plant.heading) <= 2 * HEADING_PER_COUNT;
      expect([where, d.reason]).toEqual([where, straight ? "completed" : "stalled"]);
      expect(d.problem === undefined).toBe(straight);
      if (!straight) crooked++;
      expect([where, Math.abs(s.plant.heading) <= most]).toEqual([where, true]);
      expect([where, Math.abs(d.measured.distance_cm - args.distance_cm) <= 1.6]).toEqual([where, true]);
    }
    expect(crooked).toBeLessThanOrEqual(4);
  });
});

describe("the heading confirms a move whose wheels differ", () => {
  test("on an arc and a turn too: by the change that was asked, not by none", async () => {
    for (const [tool, args, change] of [
      ["arc", { radius_cm: 25, angle_deg: 90 }, 90],
      ["arc", { radius_cm: 25, angle_deg: -90 }, -90],
      ["turn", { angle_deg: 90 }, 90],
    ] as const)
      for (const seen of [change, 0, -change]) {
        const s = car();
        const read = s.plant.read.bind(s.plant);
        const command = s.plant.command.bind(s.plant);
        let over = 0;
        s.plant.command = (...a) => command(...a).finally(() => (over = 1));
        // the right wheel shows two counts less than it was sent, the left one two more
        s.plant.read = async (...a) =>
          (await read(...a)).map((r) => {
            if (r.channel === "angle_deg") return { ...r, value: over * seen };
            const way = Math.sign(s.plant.sent[0]?.[r.channel as "left_deg"] ?? 0);
            return { ...r, value: Number(r.value) + (r.channel === "left_deg" ? 2 : -2) * over * way * COUNT };
          });
        const d = await s.call(tool, { ...args, speed_pct: 40 });
        expect([tool, change, seen, d.reason]).toEqual([tool, change, seen, seen === change ? "completed" : "stalled"]);
      }
  });
});

describe("a device that holds the heading", () => {
  const tread: Two = [1, 0.8]; // the right wheel is worn: straight ahead it turns a quarter more than the left one
  test("wheels that end with different counts while the robot went straight are a move done", async () => {
    for (const watch of WATCHED) {
      const s = car({ tread, hold: true });
      const d = await s.call("drive", { distance_cm: 40, speed_pct: 40, ...watch });
      expect(d.measured.right_deg - d.measured.left_deg).toBeGreaterThan(4 * COUNT);
      expect(d.reason).toBe("completed");
      expect(d.problem).toBeUndefined();
      expect(Math.abs(s.plant.heading)).toBeLessThanOrEqual(HEADING_PER_COUNT);
    }
  });

  test("the same wheels without a declared heading are judged by their counts", async () => {
    const s = car({ tread, hold: true }, false);
    const d = await s.call("drive", { distance_cm: 40, speed_pct: 40 });
    expect(d.reason).toBe("stalled");
    expect(d.problem).toContain("left_deg turned");
    // and a device that keeps them in step does the counts, whatever way the robot went
    const step = car({ tread }, false);
    const e = await step.call("drive", { distance_cm: 40, speed_pct: 40 });
    expect(e.reason).toBe("completed");
    expect(Math.abs(step.plant.heading)).toBeGreaterThan(2 * HEADING_PER_COUNT);
  });

  test("a held drive over two operations: the second neither turns the robot back nor drives it farther", async () => {
    for (const watch of WATCHED) {
      const s = car({ tread, hold: true });
      const d = await s.call("drive", { distance_cm: 100, speed_pct: 30, ...watch });
      expect(d.reason).toBe("completed");
      expect(s.plant.sent.length).toBe(2);
      expect(s.plant.sent[1]!.left_deg).toBe(s.plant.sent[1]!.right_deg);
      expect(d.measured.right_deg - d.measured.left_deg).toBeGreaterThan(8 * COUNT);
      expect(Math.abs(d.measured.distance_cm - 100)).toBeLessThanOrEqual(1.6);
      expect(Math.abs(s.plant.heading)).toBeLessThanOrEqual(HEADING_PER_COUNT);
    }
  });

  test("its wheel that is held is a stall: the heading is far off", async () => {
    for (const jam of [0, 1] as const) {
      const d = await car({ jam, hold: true }).call("drive", { distance_cm: 60, speed_pct: 30, until: NEVER });
      expect(d.reason).toBe("stalled");
      expect(d.problem).toContain(jam ? "right_deg" : "left_deg");
    }
  });
});

describe("wheels with a fine encoder", () => {
  test("a resolution of a degree is no coarse encoder: watched, operations are cut at 250 ms", async () => {
    const s = car({ count: 1 });
    const d = await s.call("drive", { distance_cm: 40, speed_pct: 20, until: NEVER });
    expect(d.reason).toBe("completed");
    expect(d.chunks).toBeGreaterThan(5);
  });

  test("the wheel that is held ends a watched move, also when it is not the one that leads", async () => {
    for (const jam of [0, 1] as const)
      for (const args of [{ distance_cm: 60 }, { distance_cm: -60 }]) {
        const s = car({ jam, count: 1, mute: true });
        const d = await s.call("drive", { ...args, speed_pct: 30, until: NEVER });
        expect(d.reason).toBe("stalled");
        expect(d.ms).toBeLessThan(2000);
        if (jam) expect(d.problem).toContain("right_deg stood still in 3 operations in a row while left_deg went on");
      }
  });

  test("a heading that contradicts the move does not excuse a wheel that stayed behind, however long the way", async () => {
    for (const [share, tool, args, turned] of [
      [0.82, "drive", { distance_cm: 100 }, -76],
      [0.88, "drive", { distance_cm: 100 }, -50],
      [0.8, "arc", { radius_cm: 60, angle_deg: -60 }, -104],
    ] as const) {
      const s = car({ count: 1 });
      const command = s.plant.command.bind(s.plant);
      s.plant.command = async (d, c, a, signal) => {
        const r = await command(
          d,
          c,
          { ...a, ...(c === "run_pair" ? { right_deg: +a.right_deg! * share } : {}) },
          signal,
        );
        return c === "run_pair" ? { ...r, measured: { ...r.measured, right_deg: a.right_deg! } } : r;
      };
      const d = await s.call(tool, { ...args, speed_pct: 40 });
      expect(Math.abs(d.measured.heading_change_deg - turned)).toBeLessThan(6);
      expect([share, d.reason]).toEqual([share, "stalled"]);
      expect(d.problem).toMatch(/right_deg turned .* degrees asked, and the heading changed by/);
    }
  });

  test("a wheel that stayed behind is a stall although the device says completed", async () => {
    const s = car({ jam: 1, count: 1, mute: true });
    const command = s.plant.command.bind(s.plant);
    s.plant.command = async (d, c, a, signal) => {
      const r = await command(d, c, { ...a, ...(c === "run_pair" ? { right_deg: 0 } : {}) }, signal);
      return c === "run_pair" ? { ...r, measured: { left_deg: r.measured.left_deg!, right_deg: a.right_deg! } } : r;
    };
    const d = await s.call("drive", { distance_cm: 30, speed_pct: 40 });
    expect(d.reason).toBe("stalled");
    expect(d.problem).toMatch(/right_deg turned 0 of the 528.9 degrees asked, and the heading changed by -\d/);
  });
});
