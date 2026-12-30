// A drivetrain whose encoders are coarse (CONTRACT §4, Coarse encoders): 20 slots a turn, 18 degrees per count,
// 6.5 cm wheels 13.8 cm apart, a device that bounds its own operations at 3 s.
import { describe, expect, test } from "bun:test";
import { RuntimeError } from "../protocol/types";
import type { RobotProfile, RobotTool } from "../protocol/types";
import { FakeClock } from "./clock";
import { MockProvider, type MockOptions } from "./mock";
import { createRuntime, MAX_CHUNK_MS, type RuntimeOptions } from "./runtime";

const COUNT = 18;
const WHEEL = 6.5;
const TRACK = 13.8;
const CM_PER_COUNT = (COUNT * Math.PI * WHEEL) / 360; // 1.02 cm
function car(
  o: Partial<MockOptions> & {
    max_command_ms?: number;
    max_speed_pct?: number;
    forward_sign?: 1 | -1;
    heading?: { device: string; channel: string };
    more?: (clock: FakeClock) => RuntimeOptions["providers"][number];
  } = {},
) {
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
    limits: {
      max_speed_pct: o.max_speed_pct ?? 100,
      max_command_ms: o.max_command_ms ?? 20000,
      max_program_ms: 60000,
      max_loop_ms: 30000,
    },
    drivetrain: {
      type: "differential",
      pair_device: "mock.pair",
      wheel_diameter_cm: WHEEL,
      axle_track_cm: TRACK,
      forward_sign: o.forward_sign ?? 1,
      max_drive_cm: 200,
      max_turn_deg: 360,
      heading: o.heading ?? { device: "mock.gyro", channel: "angle_deg" },
    },
  };
  const rt = createRuntime({ profile, providers: [mock, ...(o.more ? [o.more(clock)] : [])], clock });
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

describe("turn by the heading (rotate)", () => {
  const ROTATE = { rotate_ms: 3000 };
  const heading = (s: ReturnType<typeof car>) => (s.mock.values.get("mock.gyro.angle_deg") as () => number)();
  async function fails(p: Promise<unknown>, code: string): Promise<RuntimeError> {
    const e = await p.then(
      () => undefined,
      (x) => x,
    );
    expect(e).toBeInstanceOf(RuntimeError);
    expect(e.code).toBe(code);
    return e;
  }

  test("turn is one rotate for the whole angle, counter-clockwise-positive, whatever forward_sign and the scrub are", async () => {
    for (const forward_sign of [1, -1] as const)
      for (const angle_deg of [90, -90, 5]) {
        const s = car({ ...ROTATE, forward_sign });
        s.mock.scrub = 0.7; // the wheels turn more than the body: only a heading sensor sees it
        const d = await s.call("turn", { angle_deg, speed_pct: 30 });
        expect(s.ops("rotate").map((x) => x.args)).toEqual([{ angle_deg, speed_pct: 30 }]);
        expect(s.ops()).toEqual([]);
        expect(heading(s)).toBeCloseTo(angle_deg, 5);
        expect(d).toMatchObject({
          requested: { angle_deg, speed_pct: 30 },
          applied: { angle_deg, speed_pct: 30 },
          measured: { heading_change_deg: angle_deg, source: "gyro" },
          reason: "completed",
          clamped: false,
          chunks: 1,
        });
        expect(Object.keys(d.measured)).toEqual([
          "distance_cm",
          "heading_change_deg",
          "source",
          "left_deg",
          "right_deg",
        ]);
        if (Math.abs(angle_deg) === 90) expect(Math.sign(d.measured.right_deg)).toBe(Math.sign(angle_deg));
      }
  });

  test("drive and arc stay on the wheels, and so does turn without rotate or without a usable heading", async () => {
    const s = car(ROTATE);
    await s.call("drive", { distance_cm: 10 });
    await s.call("arc", { radius_cm: 20, angle_deg: 45 });
    expect(s.ops("rotate")).toEqual([]);
    const plain = car();
    expect((await plain.call("turn", { angle_deg: 90 })).measured.source).toBe("gyro");
    expect(plain.ops().length).toBeGreaterThan(0);
    // the named device is not there
    const none = car({ ...ROTATE, heading: { device: "mock.nose", channel: "angle_deg" } });
    const d = await none.call("turn", { angle_deg: 90 });
    expect(d.measured).toMatchObject({ source: "encoders" });
    expect(d.measured.heading_error).toContain("not attached");
    expect(none.ops("rotate")).toEqual([]);
    // the heading is another provider's: the pair cannot turn by it
    const other = car({
      ...ROTATE,
      heading: { device: "far.gyro", channel: "angle_deg" },
      more: (clock) => new MockProvider({ clock, id: "far", gyro: { heading_per_wheel_deg: 1 } }),
    });
    await other.call("turn", { angle_deg: 90 });
    expect(other.ops("rotate")).toEqual([]);
    expect(other.ops().length).toBeGreaterThan(0);
    // the channel gives no number before the turn: nothing was sent yet, so the wheels make it and say why
    const silent = car(ROTATE);
    silent.mock.readErrors.set("mock.gyro.angle_deg", "no reply");
    const e = await silent.call("turn", { angle_deg: 90 });
    expect(e.reason).toBe("completed");
    expect(e.measured.source).toBe("encoders");
    expect(e.measured.heading_error).toContain("no reply");
    expect(silent.ops("rotate")).toEqual([]);
  });

  test("the smallest turn is the heading's, not the encoder's; the angle and the speed are clamped", async () => {
    const s = car(ROTATE);
    const d = await s.call("turn", { angle_deg: 0.4 });
    expect(d).toMatchObject({ reason: "completed", applied: { angle_deg: 0 }, chunks: 0 });
    expect(d.note).toContain("angle_deg 0.4 is below the smallest move of this drivetrain, 0.48 deg");
    expect(d.note).toContain("nothing was sent and nothing moved");
    expect(await s.call("turn", { angle_deg: 0 })).not.toHaveProperty("note");
    expect(s.mock.log).toEqual([]);
    expect((await s.call("turn", { angle_deg: -0.5 })).chunks).toBe(1);
    // a heading channel coarser than that decides
    const c = car(ROTATE);
    const gyro = (await c.mock.devices()).find((x) => x.id === "mock.gyro")!;
    c.mock.plug({ ...gyro, channels: [{ ...gyro.channels[0]!, resolution: 2 }] });
    await c.clock.sleep(0);
    expect((await c.call("turn", { angle_deg: 1.5 })).note).toContain("2 deg (the step of its heading channel");
    const far = await car(ROTATE).call("turn", { angle_deg: 500, speed_pct: 50 });
    expect(far).toMatchObject({ applied: { angle_deg: 360 }, clamped: true, reason: "clamped" });
    expect(far.measured.heading_change_deg).toBeCloseTo(360, 1);
    // the profile's speed limit reaches the wire, and a cut speed is not a cut target
    const slow = car({ ...ROTATE, max_speed_pct: 30 });
    const cut = await slow.call("turn", { angle_deg: 90, speed_pct: 80 });
    expect(cut).toMatchObject({ reason: "completed", clamped: true, applied: { angle_deg: 90, speed_pct: 30 } });
    expect(cut.clamps).toEqual([{ arg: "speed_pct", requested: 80, applied: 30, target: false }]);
    expect(slow.ops("rotate").map((x) => x.args.speed_pct)).toEqual([30]);
  });

  test("the device's time bound partway: the rest is what the heading says is missing", async () => {
    const s = car({ rotate_ms: 500 });
    s.mock.scrub = 0.9;
    // each time the pair has stopped, the body creeps on by 2 degrees that no operation reports
    let ops = 0;
    let creep = 0;
    const raw = s.mock.values.get("mock.gyro.angle_deg") as () => number;
    s.mock.values.set("mock.gyro.angle_deg", () => {
      if (s.ops("rotate").length > ops) {
        ops = s.ops("rotate").length;
        creep += 2;
      }
      return raw() + creep;
    });
    const d = await s.call("turn", { angle_deg: 180, speed_pct: 20 });
    const sent = s.ops("rotate");
    expect(d.reason).toBe("completed");
    expect(sent.length).toBeGreaterThan(3);
    expect(sent.slice(0, -1).every((x) => x.reason === "timeout")).toBe(true);
    expect(d.chunks).toBe(sent.length);
    expect(Math.abs(d.measured.heading_change_deg - 180)).toBeLessThanOrEqual(2.1);
    expect(s.ops()).toEqual([]);
    // less than the smallest turn left over is nothing left over
    const n = car({ rotate_ms: 500 }); // 28.26 degrees in one operation
    expect(await n.call("turn", { angle_deg: 28.5, speed_pct: 10 })).toMatchObject({ reason: "completed", chunks: 1 });
    // command_device on rotate chains its operations too
    const c = car({ rotate_ms: 500 });
    const e = await c.call("command_device", {
      device: "mock.pair",
      command: "rotate",
      args: { angle_deg: -120, speed_pct: 20 },
    });
    expect(e.reason).toBe("completed");
    expect(e.measured.angle_deg).toBeCloseTo(-120, 1);
  });

  test("until ends the turn where it is met, with the measured heading; it is not cut into chunks", async () => {
    const s = car(ROTATE);
    const until = { device: "mock.gyro", channel: "angle_deg", op: "gte", value: 60 };
    const d = await s.call("turn", { angle_deg: 180, speed_pct: 10, until });
    expect(d.reason).toBe("condition_met");
    expect(d.chunks).toBe(1);
    expect(d.ms).toBeGreaterThan(MAX_CHUNK_MS);
    expect(d.measured.source).toBe("gyro");
    expect(d.measured.heading_change_deg).toBeGreaterThanOrEqual(60);
    expect(d.measured.heading_change_deg).toBeLessThan(62); // one 10 ms poll
    expect(d.readings[0]).toMatchObject({ device: "mock.gyro", channel: "angle_deg" });
    // already true: nothing is sent
    expect(await s.call("turn", { angle_deg: 180, until })).toMatchObject({ reason: "condition_met", chunks: 0 });
    // met while the pair stood still between two operations: the second is never sent
    const r = car({ rotate_ms: 500 });
    r.mock.values.set("mock.color.reflected_pct", () => (r.ops("rotate").length ? 0 : 50));
    expect(await r.call("turn", { angle_deg: 180, speed_pct: 10, until: NEVER })).toMatchObject({
      reason: "condition_met",
      chunks: 1,
    });
    // a condition that cannot be read ends the turn, with what it had done
    const b = car(ROTATE);
    let polls = 0;
    b.mock.values.set("mock.color.reflected_pct", () => (++polls > 20 ? null : 50));
    const e = await fails(b.call("turn", { angle_deg: 180, speed_pct: 10, until: NEVER }), "condition_unreadable");
    expect(e.measured).toMatchObject({ source: "gyro" });
    expect(e.measured!.heading_change_deg).toBeCloseTo(heading(b), 0);
    expect(b.mock.log.length).toBe(1);
  });

  test("an abort and stop end it preempted with the measured heading; max_command_ms ends it with timeout", async () => {
    for (const end of ["abort", "stop"] as const) {
      const s = car(ROTATE);
      const ctl = new AbortController();
      const p = s.call("turn", { angle_deg: 180, speed_pct: 10 }, ctl.signal);
      await s.clock.sleep(600);
      if (end === "abort") ctl.abort();
      else expect(await s.rt.stop()).toEqual({ motors_stopped: true });
      const d = await p;
      expect([end, d.reason]).toEqual([end, "preempted"]);
      expect(d.measured.heading_change_deg).toBeCloseTo(0.6 * 120 * (WHEEL / TRACK), 0);
      const at = heading(s);
      await s.clock.sleep(1000);
      expect(heading(s)).toBe(at);
    }
    const s = car({ ...ROTATE, max_command_ms: 1000 });
    const d = await s.call("turn", { angle_deg: 360, speed_pct: 10 });
    expect(d).toMatchObject({ reason: "timeout", chunks: 1, ms: 1000 });
    expect(d.measured.heading_change_deg).toBeCloseTo(120 * (WHEEL / TRACK), 0);
    // the first reading alone took longer than the call may last: nothing is sent
    const slow = car({ ...ROTATE, latency_ms: 600, max_command_ms: 500 });
    expect(await slow.call("turn", { angle_deg: 90 })).toMatchObject({ reason: "timeout", chunks: 0 });
  });

  test("the heading sensor falls silent mid-turn: braked, a typed error with what was measured, never the wheels", async () => {
    // the device notices
    const s = car(ROTATE);
    s.mock.loseHeadingAfterMs = 400;
    const sig = new AbortController().signal;
    const e = await fails(s.rt.call("turn", { angle_deg: 180, speed_pct: 10 }, sig), "device_offline");
    expect(e.message).toContain("mock.gyro stopped answering");
    expect(e.message).toContain("the device braked");
    expect(e.moved).toBe(true);
    expect(e.measured).toMatchObject({ source: "encoders", right_deg: 36, left_deg: -54 });
    expect(e.measured!.heading_error).toContain("does not answer");
    expect(s.mock.log.map((x) => x.command)).toEqual(["brake"]);
    expect(s.ops()).toEqual([]);
    // the device ended at its time bound, and then the channel gives no number
    const t = car({ rotate_ms: 500 });
    const raw = t.mock.values.get("mock.gyro.angle_deg") as () => number;
    t.mock.values.set("mock.gyro.angle_deg", () => (t.ops("rotate").length ? null : raw()));
    const f = await fails(t.call("turn", { angle_deg: 180, speed_pct: 10 }), "device_offline");
    expect(f.message).toContain("mock.gyro.angle_deg");
    expect(t.mock.log.map((x) => x.command)).toEqual(["rotate", "brake"]);
    // a link that closes keeps its own error
    const c = car(ROTATE);
    const p = c.call("turn", { angle_deg: 180, speed_pct: 10 });
    const seen = fails(p, "robot_offline");
    await c.clock.sleep(300);
    c.mock.closeLink();
    expect((await seen).message).toContain("could not be braked");
  });

  test("stalled: the device's word, three operations that turned nothing, or a heading that goes the other way", async () => {
    const s = car(ROTATE);
    s.mock.stalled = true;
    expect(await s.call("turn", { angle_deg: 90 })).toMatchObject({ reason: "stalled", chunks: 1 });
    const j = car(ROTATE);
    j.mock.jammed = true;
    expect(await j.call("turn", { angle_deg: 90 })).toMatchObject({
      reason: "stalled",
      chunks: 3,
      measured: { heading_change_deg: 0 },
    });
    const r = car({ rotate_ms: 500 });
    const raw = r.mock.values.get("mock.gyro.angle_deg") as () => number;
    r.mock.values.set("mock.gyro.angle_deg", () => -raw()); // the channel counts clockwise, against its contract
    const d = await r.call("turn", { angle_deg: 90, speed_pct: 10 });
    expect(d).toMatchObject({ reason: "stalled", chunks: 1 });
    expect(d.problem).toContain("reversed");
  });

  test("a rotate whose bound is not time alone is refused at registration", async () => {
    const s = car(ROTATE);
    const pair = (await s.mock.devices()).find((x) => x.id === "mock.pair")!;
    for (const bound of [
      { kind: "degrees" as const, params: ["angle_deg"], max: 360 },
      { kind: "ms" as const, params: ["ms"], max: 3000 },
    ]) {
      const mock = new MockProvider({ clock: s.clock, id: "x" });
      mock.plug({
        ...pair,
        id: "x.pair",
        commands: pair.commands.map((c) => (c.name === "rotate" ? { ...c, bound } : c)),
      });
      const rt = createRuntime({ profile: s.rt.profile(), providers: [mock], clock: s.clock });
      expect((await fails(rt.ready(), "misconfigured")).message).toContain("rotate{}");
    }
  });
});
