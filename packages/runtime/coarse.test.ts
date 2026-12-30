// A drivetrain whose encoders are coarse (CONTRACT §4, Coarse encoders): 20 slots a turn, 18 degrees per count,
// 6.5 cm wheels 13.8 cm apart, a device that bounds its own operations at 3 s.
import { describe, expect, test } from "bun:test";
import type { RobotProfile, RobotTool } from "../protocol/types";
import { FakeClock } from "./clock";
import { MockProvider, type MockOptions } from "./mock";
import { createRuntime, MAX_CHUNK_MS } from "./runtime";

const COUNT = 18;
const WHEEL = 6.5;
const TRACK = 13.8;
const CM_PER_COUNT = (COUNT * Math.PI * WHEEL) / 360; // 1.02 cm
function car(o: Partial<MockOptions> = {}) {
  const clock = new FakeClock();
  const mock = new MockProvider({
    clock,
    resolution_deg: COUNT,
    op_ms: 3000,
    deg_s_per_pct: 12,
    gyro: { heading_per_wheel_deg: WHEEL / TRACK },
    ...o,
  });
  const profile: RobotProfile = {
    id: "car",
    roles: {},
    notes: [],
    limits: { max_speed_pct: 100, max_command_ms: 20000, max_program_ms: 60000, max_loop_ms: 30000 },
    drivetrain: {
      type: "differential",
      pair_device: "mock.pair",
      wheel_diameter_cm: WHEEL,
      axle_track_cm: TRACK,
      forward_sign: 1,
      max_drive_cm: 200,
      max_turn_deg: 360,
      heading: { device: "mock.gyro", channel: "angle_deg" },
    },
  };
  const rt = createRuntime({ profile, providers: [mock], clock });
  const call = async (tool: RobotTool, args: Record<string, unknown>, signal = new AbortController().signal) =>
    (await rt.call(tool, args, signal)).data as any;
  const ops = (command = "run_pair") => mock.log.filter((x) => x.command === command);
  return { clock, mock, rt, call, ops };
}
// never met, so every operation is watched and cut at 250 ms
const NEVER = { device: "mock.color", channel: "reflected_pct", op: "lt", value: 1 };

describe("coarse encoders", () => {
  test("describe_device shows the resolution; the smallest drive, turn and arc are one count, and the note says so", async () => {
    const s = car();
    const pair = await s.call("describe_device", { device: "mock.pair" });
    expect(pair.channels.map((c: any) => c.resolution)).toEqual([18, 18]);
    const d = await s.call("drive", { distance_cm: 0.5 });
    expect(d).toMatchObject({
      requested: { distance_cm: 0.5 },
      applied: { distance_cm: 0 },
      measured: { distance_cm: 0 },
      reason: "completed",
      clamped: false,
      chunks: 0,
    });
    expect(d.note).toContain("distance_cm 0.5 is below the smallest move of this drivetrain, 1.03 cm (18 degrees of");
    expect((await s.call("turn", { angle_deg: 8 })).note).toContain("8.48 deg (18 degrees of wheel rotation");
    expect((await s.call("arc", { radius_cm: 20, angle_deg: 2 })).note).toContain("2.18 deg (18 degrees of");
    expect(s.mock.log).toEqual([]);
    expect((await s.call("drive", { distance_cm: 1.03 })).note).toBeUndefined(); // the minimum it names moves
    expect(s.mock.left).toBeCloseTo(COUNT, 3);
  });

  test("drive 5 cm ends within one count, forward and back, on a fast and on a slow link, watched or not", async () => {
    for (const latency_ms of [0, 30, 600])
      for (const until of [undefined, NEVER])
        for (const distance_cm of [5, -5, 5.6, 12]) {
          const s = car({ latency_ms });
          s.mock.left = s.mock.right = 7; // the wheel stands anywhere between two edges
          const d = await s.call("drive", { distance_cm, speed_pct: 30, ...(until ? { until } : {}) });
          const where = `${distance_cm} cm, link ${latency_ms} ms, ${until ? "watched" : "free"}`;
          expect([where, d.reason]).toEqual([where, "completed"]);
          expect(d.problem).toBeUndefined();
          expect(Math.abs(d.measured.distance_cm - distance_cm)).toBeLessThanOrEqual(CM_PER_COUNT / 2 + 0.06);
          expect(Math.abs((s.mock.left - 7) * (CM_PER_COUNT / COUNT) - distance_cm)).toBeLessThan(CM_PER_COUNT * 1.5);
          // whole counts, never one the device has to round
          for (const op of s.ops()) expect(Math.abs(Number(op.args.left_deg)) % COUNT).toBeCloseTo(0, 6);
          expect(s.ops().at(-1)!.args.brake).toBe(true);
        }
  });

  test("without until the device gets the whole remainder in one braked operation", async () => {
    const s = car();
    s.mock.coastDeg = 40;
    expect(await s.call("drive", { distance_cm: 40, speed_pct: 30 })).toMatchObject({ reason: "completed", chunks: 1 });
    expect(s.ops()[0]!.args.brake).toBe(true);
    // watched, an operation that leaves less than half a count is the last one: it brakes
    const w = car();
    w.mock.coastDeg = 40;
    expect(await w.call("drive", { distance_cm: 1.4, until: NEVER })).toMatchObject({ reason: "completed", chunks: 1 });
    expect(w.ops()[0]!.args).toMatchObject({ left_deg: COUNT, brake: true });
    // six slots a turn: an operation never asks for less than one count, which the device would round to nothing
    const six = car({ resolution_deg: 60 });
    const d = await six.call("drive", { distance_cm: 20, speed_pct: 10, until: NEVER });
    expect(d.reason).toBe("completed");
    expect(Math.abs(d.measured.distance_cm - 20)).toBeLessThan(1.8);
  });

  test("a slow watched wheel shows no count for many 250 ms operations and is not stalled", async () => {
    const s = car({ deg_s_per_pct: 10 }); // speed 1: 10 deg/s, a count every 1.8 s
    const d = await s.call("drive", { distance_cm: 3, speed_pct: 1, until: NEVER });
    const none = s.ops().filter((x) => x.reason === "preempted").length;
    expect(none).toBeGreaterThan(10);
    expect(d.reason).toBe("completed");
    expect(Math.abs(d.measured.distance_cm - 3)).toBeLessThanOrEqual(CM_PER_COUNT / 2 + 0.06);
    for (const op of s.ops()) expect(op.ms).toBeLessThanOrEqual(MAX_CHUNK_MS);
    // a command on the pair itself follows the same rule, without the readings of a drivetrain move
    const c = car({ deg_s_per_pct: 10, op_ms: undefined });
    const e = await c.call("command_device", {
      device: "mock.pair",
      command: "run_pair",
      args: { left_deg: 54, right_deg: 54, speed_pct: 1 },
      until: NEVER,
    });
    expect(e.reason).toBe("completed");
    expect(e.measured.left_deg).toBe(54);
  });

  test("a wheel that is really blocked ends stalled in bounded time, whatever the device says it did", async () => {
    for (const echo of [false, true]) {
      const s = car();
      s.mock.jammed = true; // turns nothing and does not say "stalled"
      s.mock.echo = echo;
      for (const distance_cm of [30, 1.5]) {
        const d = await s.call("drive", { distance_cm, speed_pct: 1, until: NEVER });
        expect([distance_cm, echo, d.reason]).toEqual([distance_cm, echo, "stalled"]);
        expect(d.measured.distance_cm).toBe(0);
        expect(d.ms).toBeLessThanOrEqual(3000 + 2 * MAX_CHUNK_MS); // one count at 6 deg/s
      }
      const free = car();
      free.mock.jammed = true;
      free.mock.echo = echo;
      expect(await free.call("drive", { distance_cm: 30, speed_pct: 30 })).toMatchObject({ reason: "stalled" });
      expect(free.ops().length).toBe(3);
    }
    const quick = car(); // operations that end at once as done, with nothing turned
    quick.mock.slip = 0;
    expect(await quick.call("drive", { distance_cm: 30, until: NEVER })).toMatchObject({
      reason: "stalled",
      chunks: 3,
    });
    // a move that has shown its speed is judged by it: 3 counts were due long before 3 s
    const s = car();
    const t0 = s.clock.now();
    let hit = 0;
    s.mock.values.set("mock.color.reflected_pct", () => {
      if (!hit && s.clock.now() - t0 > 1000) {
        hit = s.clock.now();
        s.mock.jammed = true;
      }
      return 50;
    });
    const d = await s.call("drive", { distance_cm: 150, speed_pct: 30, until: NEVER });
    expect(d.reason).toBe("stalled");
    expect(s.clock.now() - hit).toBeLessThanOrEqual(5 * MAX_CHUNK_MS);
    // and a device that says "stalled" is believed at once
    const own = car();
    own.mock.stalled = true;
    expect(await own.call("drive", { distance_cm: 30, until: NEVER })).toMatchObject({ reason: "stalled", chunks: 1 });
  });

  test("one count backwards is an edge of the encoder, two are a reversal", async () => {
    const jitter = car();
    // the wheels are pushed back over an edge between two operations
    let nudged = false;
    const left = jitter.mock.values.get("mock.pair.left_deg") as () => number;
    jitter.mock.values.set("mock.pair.left_deg", () => {
      if (!nudged && jitter.ops().at(-1)?.reason === "preempted") {
        nudged = true;
        jitter.mock.left -= COUNT;
        jitter.mock.right -= COUNT;
      }
      return left();
    });
    const d = await jitter.call("drive", { distance_cm: 10, speed_pct: 2, until: NEVER });
    expect(nudged).toBe(true);
    expect(d.problem).toBeUndefined();
    expect(d.reason).toBe("completed");
    const back = car({ latency_ms: 600 });
    back.mock.reverseFromOp = 1;
    const r = await back.call("drive", { distance_cm: 10, speed_pct: 30 });
    expect(r).toMatchObject({ reason: "stalled", chunks: 1 });
    expect(r.problem).toContain("reversed");
  });

  test("on an arc the slower wheel gets the counts that rounding left out", async () => {
    // the inner wheel makes a sixth of the outer one's way: under half a count in most watched operations
    const s = car();
    const radius_cm = (TRACK / 2) * 1.4;
    const d = await s.call("arc", { radius_cm, angle_deg: 180, speed_pct: 10, until: NEVER });
    expect(d.reason).toBe("completed");
    expect(s.ops().length).toBeGreaterThan(5);
    const inner = (Math.PI * (radius_cm - TRACK / 2) * 360) / (Math.PI * WHEEL);
    expect(inner).toBeGreaterThan(4 * COUNT);
    expect(Math.abs(d.measured.left_deg - inner)).toBeLessThanOrEqual(1.5 * COUNT);
    // clockwise it is the right wheel's
    const r = await car().call("arc", { radius_cm, angle_deg: -180, speed_pct: 10, until: NEVER });
    expect(Math.abs(r.measured.right_deg - inner)).toBeLessThanOrEqual(1.5 * COUNT);
  });

  test("a slower wheel that is held, or runs ahead, is never sent backwards nor farther than the leading one", async () => {
    for (const [moves, speed_pct] of [
      [0, 30],
      [90, 10],
    ] as const) {
      const s = car();
      const command = s.mock.command.bind(s.mock);
      s.mock.command = async (...a) => {
        const l0 = s.mock.left;
        const r = await command(...a);
        s.mock.left = l0 + moves;
        return "left_deg" in r.measured ? { ...r, measured: { ...r.measured, left_deg: moves } } : r;
      };
      await s.call("arc", { radius_cm: TRACK, angle_deg: 180, speed_pct, until: NEVER });
      const sent = s.ops().map((x) => [Number(x.args.left_deg), Number(x.args.right_deg)] as const);
      expect(sent.length).toBeGreaterThan(5);
      for (const [l, r] of sent) {
        expect(l).toBeGreaterThanOrEqual(0);
        expect(l).toBeLessThanOrEqual(r);
        // held or not, it is asked for its share and at most a count more (and one for the rounding)
        expect(l).toBeLessThanOrEqual(r / 3 + 1.5 * COUNT);
      }
    }
  });

  test("wheels that coast a few counts between watched operations still end within a count", async () => {
    const s = car();
    s.mock.coastDeg = 2 * COUNT;
    const d = await s.call("drive", { distance_cm: 40, speed_pct: 30, until: NEVER });
    expect(d.reason).toBe("completed");
    expect(Math.abs(d.measured.distance_cm - 40)).toBeLessThanOrEqual(CM_PER_COUNT * 1.1);
  });

  test("a command under half a count is sent once as asked, and measured says what the device did", async () => {
    const s = car({ op_ms: undefined });
    const d = await s.call("command_device", {
      device: "mock.pair",
      command: "run_pair",
      args: { left_deg: 5, right_deg: 5, speed_pct: 30 },
    });
    expect(d).toMatchObject({ reason: "completed", measured: { left_deg: 0, right_deg: 0 } });
    expect(s.ops().map((x) => x.args.left_deg)).toEqual([5]);
  });
});
