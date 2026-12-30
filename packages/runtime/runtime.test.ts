import { describe, expect, test } from "bun:test";
import { RuntimeError } from "../protocol/types";
import type { DeviceSpec, Limits, Provider, RobotProfile, RobotTool, RuntimeResult } from "../protocol/types";
import { FakeClock } from "./clock";
import { UNDECIDED_POLLS, UNREADABLE_POLLS } from "./conditions";
import { MockProvider } from "./mock";
import {
  createRuntime,
  LINK_FRESH_MS,
  LINK_MIN_SAMPLES,
  LINK_WINDOW,
  MAX_CHUNK_MS,
  SCAN_RETRY_MAX_MS,
  SCAN_RETRY_MS,
  UNTIL_POLL_MS,
} from "./runtime";

const LIMITS = {
  max_speed_pct: 80,
  max_command_ms: 10000,
  max_program_ms: 20000,
  max_loop_ms: 30000,
};
function setup(
  o: {
    latency_ms?: number;
    op_ms?: number;
    deg_s_per_pct?: number;
    drivetrain?: boolean;
    forward_sign?: 1 | -1;
    gyro?: boolean; // a gyro device, which the drivetrain names as its heading unless `heading` says otherwise
    gyro_sign?: 1 | -1;
    heading?: { device: string; channel: string } | false; // false: the gyro is attached and the profile names no heading
    roles?: Record<string, string>;
    max_turn_deg?: number;
    limits?: Partial<typeof LIMITS>;
    extra?: DeviceSpec[];
  } = {},
) {
  const clock = new FakeClock();
  const mock = new MockProvider({
    clock,
    max_speed_pct: o.limits?.max_speed_pct ?? LIMITS.max_speed_pct,
    extra: o.extra,
    latency_ms: o.latency_ms,
    op_ms: o.op_ms,
    deg_s_per_pct: o.deg_s_per_pct,
    ...(o.gyro ? { gyro: { heading_per_wheel_deg: 5.6 / 12, sign: o.gyro_sign } } : {}),
  });
  const profile: RobotProfile = {
    id: "r1",
    roles: { floor_color: "mock.color", horn: "mock.speaker", ...o.roles },
    notes: ["test robot"],
    limits: { ...LIMITS, ...o.limits },
    ...(o.drivetrain === false
      ? {}
      : {
          drivetrain: {
            type: "differential",
            pair_device: "mock.pair",
            wheel_diameter_cm: 5.6,
            axle_track_cm: 12,
            forward_sign: o.forward_sign ?? 1,
            max_drive_cm: 100,
            max_turn_deg: o.max_turn_deg ?? 360,
            ...(o.heading === false
              ? {}
              : o.heading
                ? { heading: o.heading }
                : o.gyro
                  ? { heading: { device: "mock.gyro", channel: "angle_deg" } }
                  : {}),
          },
        }),
  };
  const rt = createRuntime({ profile, providers: [mock], clock });
  const call = async (
    tool: RobotTool,
    args: Record<string, unknown> = {},
    signal = new AbortController().signal,
  ): Promise<any> => (await rt.call(tool, args, signal)).data;
  return { clock, mock, rt, call, profile };
}
async function fails(p: Promise<unknown>, code: string): Promise<RuntimeError> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(RuntimeError);
    expect((e as RuntimeError).code).toBe(code as never);
    return e as RuntimeError;
  }
  throw new Error(`expected ${code}, but the call succeeded`);
}
const pairLog = (m: MockProvider) => m.log.filter((x) => x.command === "run_pair");
const DEG_PER_CM = 360 / (Math.PI * 5.6);

describe("discovery", () => {
  test("describe_robot lists devices, roles, drivetrain, limits, notes", async () => {
    const { call } = setup();
    const d = await call("describe_robot", { robot_id: "r1" });
    expect(d.devices.map((x: any) => x.id)).toEqual([
      "mock.pair",
      "mock.arm",
      "mock.color",
      "mock.speaker",
      "mock.camera",
      "mock.gas",
    ]);
    expect(d.devices.find((x: any) => x.id === "mock.color")).toMatchObject({
      kind: "color",
      roles: ["floor_color"],
      channels: ["reflected_pct", "ambient_pct", "color", "rgb"],
      commands: [],
    });
    expect(d.roles).toEqual({ floor_color: "mock.color", horn: "mock.speaker" });
    expect(d.drivetrain).toEqual({
      type: "differential",
      pair_device: "mock.pair",
      wheel_diameter_cm: 5.6,
      axle_track_cm: 12,
      forward_sign: 1,
      max_drive_cm: 100,
      max_turn_deg: 360,
    });
    expect(d.limits).toEqual(LIMITS);
    expect(d.notes).toEqual(["test robot"]);
    expect((await setup({ drivetrain: false }).call("describe_robot")).drivetrain).toBeNull();
  });
  test("describe_device by role returns the full spec", async () => {
    const d = await setup().call("describe_device", { device: "horn" });
    expect(d.id).toBe("mock.speaker");
    expect(d.commands[0]).toMatchObject({
      name: "tone",
      bound: { kind: "ms", params: ["duration_ms"], max: 2000 },
      moves: false,
    });
  });
  test("unknown device lists valid ids and roles", async () => {
    const e = await fails(setup().call("describe_device", { device: "ev3.S9" }), "unknown_device");
    expect(e.message).toContain("mock.pair, mock.arm, mock.color, mock.speaker, mock.camera, mock.gas");
    expect(e.message).toContain("floor_color");
    expect(e.retryable).toBe(false);
  });
  test("unknown tool and bad args are invalid_argument naming the rule", async () => {
    const s = setup();
    expect((await fails(s.call("fly" as RobotTool), "invalid_argument")).message).toContain("describe_robot");
    expect((await fails(s.call("drive", { distance_cm: "far" }), "invalid_argument")).message).toContain(
      "args.distance_cm must be of type number",
    );
    expect((await fails(s.call("drive", { distance_cm: 5, speed_pct: 500 }), "invalid_argument")).message).toContain(
      "<= 100",
    );
    expect((await fails(s.call("drive", { distance_cm: 5, sped: 1 }), "invalid_argument")).message).toContain(
      "args.sped unknown field",
    );
  });
});

describe("hot-plug", () => {
  const TOF = {
    id: "mock.tof",
    provider: "mock",
    kind: "distance",
    roles: [],
    description: "Distance.",
    commands: [],
    channels: [{ name: "distance_cm", type: "number" as const, unit: "cm", description: "Distance." }],
  };
  test("a provider's device change updates the registry", async () => {
    const s = setup();
    await s.rt.ready();
    s.mock.values.set("mock.tof.distance_cm", 33);
    s.mock.plug(TOF);
    await s.clock.sleep(0);
    expect((await s.call("read_device", { device: "mock.tof" })).readings[0]).toMatchObject({ value: 33, unit: "cm" });
    s.mock.unplug("mock.color");
    await s.clock.sleep(0);
    expect((await fails(s.call("read_device", { device: "floor_color" }), "unknown_device")).message).toContain(
      'Role "floor_color" points to mock.color, which is not attached',
    );
    s.mock.unplug("mock.tof");
    await s.clock.sleep(0);
    expect(s.rt.devices().map((d) => d.id)).not.toContain("mock.tof");
    expect(s.mock.subscribers).toBe(1);
    s.rt.dispose();
    expect(s.mock.subscribers).toBe(0);
  });
  test("unplugging the drivetrain pair makes drive unsupported", async () => {
    const s = setup();
    await s.rt.ready();
    s.mock.unplug("mock.pair");
    await s.clock.sleep(0);
    expect((await fails(s.call("drive", { distance_cm: 5 }), "unsupported")).message).toContain(
      '"mock.pair" is not attached',
    );
  });
});

describe("reads have no side effects", () => {
  test("default reads cover active channels only; a mode switch needs the channel named, while idle", async () => {
    const s = setup();
    expect((await s.call("read_device", { device: "mock.color" })).readings.map((r: any) => r.channel)).toEqual([
      "reflected_pct",
      "color",
      "rgb",
    ]);
    expect((await s.call("read_all")).readings.map((r: any) => r.channel)).not.toContain("ambient_pct");
    expect(s.mock.switchReads).toBe(0);
    expect(
      (await s.call("read_device", { device: "mock.color", channels: ["ambient_pct"] })).readings[0],
    ).toMatchObject({
      channel: "ambient_pct",
      value: 12,
    });
    expect(s.mock.modeSwitches).toBe(1);
    await s.call("read_device", { device: "mock.color", channels: ["reflected_pct"] }); // an active channel never asks for a switch
    expect(s.mock.switchReads).toBe(1);
  });
  test("a mode-switching read is refused with busy while the robot is not idle", async () => {
    const s = setup();
    const driving = s.call("drive", { distance_cm: 40 });
    await s.clock.sleep(300);
    const e = await fails(s.call("read_device", { device: "mock.color", channels: ["ambient_pct"] }), "busy");
    expect(e.retryable).toBe(true);
    expect(e.message).toContain("mock.color.ambient_pct");
    expect((await s.call("read_device", { device: "mock.color" })).readings.length).toBe(3); // active channels still readable
    await driving;
    await fails(
      s.rt.call("read_device", { device: "mock.color", channels: ["ambient_pct"] }, new AbortController().signal, {
        activity: "running_program",
      }),
      "busy",
    );
    expect(s.mock.modeSwitches).toBe(0);
    await s.rt.call("read_device", { device: "mock.color", channels: ["ambient_pct"] }, new AbortController().signal, {
      activity: "idle",
    });
    expect(s.mock.modeSwitches).toBe(1);
  });
  test("conditions and sampling never switch a mode: an inactive channel is an error that says what to do", async () => {
    const s = setup();
    const cond = { device: "mock.color", channel: "ambient_pct", op: "lt", value: 5 };
    expect(
      (await fails(s.call("wait_until", { condition: cond, timeout_ms: 100 }), "invalid_argument")).message,
    ).toContain("read_device");
    await fails(s.call("drive", { distance_cm: 10, until: cond }), "invalid_argument");
    await fails(
      s.call("sample_device", { device: "mock.color", channel: "ambient_pct", duration_ms: 100 }),
      "invalid_argument",
    );
    expect(s.mock.log.length).toBe(0);
    expect(s.mock.switchReads).toBe(0);
  });
});

describe("sensing", () => {
  test("read_device: all non-image channels, role resolves to the canonical id", async () => {
    const { readings: r } = await setup().call("read_device", { device: "floor_color" });
    expect(r.map((x: any) => [x.device, x.channel, x.value, x.unit])).toEqual([
      ["mock.color", "reflected_pct", 50, "pct"],
      ["mock.color", "color", 6, undefined],
      ["mock.color", "rgb", [10, 20, 30], undefined],
    ]);
    expect(typeof r[0].ts).toBe("number");
  });
  test("a device of an unknown kind is readable with no code for it", async () => {
    expect(await setup().call("read_device", { device: "mock.gas", channels: ["ppm"] })).toEqual({
      readings: [expect.objectContaining({ device: "mock.gas", channel: "ppm", value: 412, unit: "ppm" })],
    });
  });
  test("unknown channel lists valid channels", async () => {
    expect(
      (await fails(setup().call("read_device", { device: "mock.color", channels: ["hue"] }), "unknown_channel"))
        .message,
    ).toContain("reflected_pct (number), ambient_pct (number), color (number), rgb (vector)");
  });
  test("a missing value is null with an error string", async () => {
    const s = setup();
    s.mock.values.set("mock.gas.ppm", null);
    expect((await s.call("read_device", { device: "mock.gas" })).readings[0]).toMatchObject({
      value: null,
      error: "no value",
    });
  });
  test("image channel returns an ImagePayload with age_ms", async () => {
    const s = setup();
    await s.rt.ready();
    await s.clock.sleep(400);
    const r: RuntimeResult = await s.rt.call(
      "read_device",
      { device: "mock.camera", channels: ["frame", "fps"] },
      new AbortController().signal,
    );
    expect(r.image).toEqual({ mime: "image/jpeg", b64: "/9j/AAAA", age_ms: 400 });
    expect(r.data).toMatchObject({
      readings: [
        { channel: "frame", image: true, age_ms: 400 },
        { channel: "fps", value: 15 },
      ],
    });
    // without channels, the image is not read
    expect(
      (await s.rt.call("read_device", { device: "mock.camera" }, new AbortController().signal)).image,
    ).toBeUndefined();
  });
  test("a frame older than 1500 ms fails with stale_image", async () => {
    const s = setup();
    await s.clock.sleep(1501);
    const e = await fails(s.call("read_device", { device: "mock.camera", channels: ["frame"] }), "stale_image");
    expect(e.retryable).toBe(true);
    expect(e.message).toContain("1501 ms old");
    s.mock.frameTs = s.clock.now() - 1500;
    expect(
      (await s.rt.call("read_device", { device: "mock.camera", channels: ["frame"] }, new AbortController().signal))
        .image?.age_ms,
    ).toBe(1500);
  });
  test("read_all reads every non-image channel; a failing device becomes null + error", async () => {
    const s = setup();
    s.mock.failRead = "mock.gas";
    const d = await s.call("read_all");
    expect(d.readings.map((r: any) => `${r.device}.${r.channel}`)).toEqual([
      "mock.pair.left_deg",
      "mock.pair.right_deg",
      "mock.arm.position_deg",
      "mock.color.reflected_pct",
      "mock.color.color",
      "mock.color.rgb",
      "mock.camera.fps",
      "mock.gas.ppm",
    ]);
    expect(d.readings.at(-1)).toMatchObject({ value: null, error: "read failed: mock: mock.gas unplugged" });
    expect(typeof d.ms).toBe("number");
  });
  test("sample_device caps the rate at the channel's max_rate_hz and at 50 Hz", async () => {
    const s = setup();
    s.mock.values.set("mock.color.reflected_pct", () => (s.clock.now() % 1000) / 10);
    const d = await s.call("sample_device", {
      device: "floor_color",
      channel: "reflected_pct",
      rate_hz: 50,
      duration_ms: 1000,
    });
    expect(d.rate_hz).toBe(20);
    expect(d.samples.length).toBe(21);
    expect(d.samples[1][0]).toBe(50);
    expect(d.min).toBe(Math.min(...d.samples.map((x: number[]) => x[1])));
    expect(d.last).toBe(d.samples.at(-1)[1]);
    expect(d.mean).toBeGreaterThan(d.min);
    const g = await s.call("sample_device", { device: "mock.gas", channel: "ppm", rate_hz: 50, duration_ms: 100 });
    expect(g.rate_hz).toBe(50);
    expect(g.samples.length).toBe(6);
    await fails(
      s.call("sample_device", { device: "mock.color", channel: "rgb", duration_ms: 100 }),
      "invalid_argument",
    );
    await fails(s.call("sample_device", { device: "mock.gas", channel: "ppm", duration_ms: 9000 }), "invalid_argument");
  });
});

describe("device re-scan", () => {
  const TOUCH: DeviceSpec = {
    id: "mock.touch",
    provider: "mock",
    kind: "touch",
    roles: [],
    channels: [{ name: "pressed", type: "boolean", description: "Pressed." }],
    commands: [],
    description: "A touch sensor plugged in later.",
  };
  test("a re-scan that fails keeps the last good registry, is reported by describe_robot, and is retried", async () => {
    const s = setup();
    await s.rt.ready();
    const t0 = s.clock.now();
    s.mock.failScans = 1;
    s.mock.values.set("mock.touch.pressed", true);
    s.mock.plug(TOUCH); // tells the runtime to scan again; that scan fails
    const value = async (device: string) =>
      (await s.call("read_all")).readings.find((r: any) => r.device === device)?.value;
    // every kind of call keeps working on the registry of the last scan that succeeded
    const d = await s.call("describe_robot");
    expect(d.devices.map((x: any) => x.id)).not.toContain("mock.touch");
    expect(d.scan_error).toContain("the brick did not answer the device scan");
    expect(await value("mock.gas")).toBe(412);
    expect((await s.call("drive", { distance_cm: 5 })).reason).toBe("completed");
    // the retry comes by itself, SCAN_RETRY_MS after the failure
    await s.clock.sleep(SCAN_RETRY_MS + 1);
    const after = await s.call("describe_robot");
    expect(after.scan_error).toBeNull();
    expect(after.devices.map((x: any) => x.id)).toContain("mock.touch");
    expect(await value("mock.touch")).toBe(true);
    expect(s.mock.scans).toBe(3); // the first scan, the one that failed, one retry
    expect(s.clock.now() - t0).toBeGreaterThanOrEqual(SCAN_RETRY_MS);
    s.rt.dispose();
  });
  test("scans that keep failing are retried with a growing wait, and refresh() rejects with the failure", async () => {
    const s = setup();
    await s.rt.ready();
    s.mock.failScans = 4;
    const t0 = s.clock.now();
    await expect(s.rt.refresh()).rejects.toThrow("did not answer");
    const seen: number[] = [];
    while (s.mock.failScans > 0) {
      const n = s.mock.scans;
      await s.clock.sleep(10);
      if (s.mock.scans > n) seen.push(Math.round((s.clock.now() - t0) / 10) * 10);
      expect((await s.call("read_all")).readings.find((r: any) => r.device === "mock.gas").value).toBe(412);
    }
    // waits of 250, 500 and 1000 ms after the first failure
    expect(seen).toEqual([SCAN_RETRY_MS, 3 * SCAN_RETRY_MS, 7 * SCAN_RETRY_MS]);
    expect((await s.call("describe_robot")).scan_error).toContain("4 in a row");
    await s.clock.sleep(8 * SCAN_RETRY_MS + 10);
    expect((await s.call("describe_robot")).scan_error).toBeNull();
    const scans = s.mock.scans;
    await s.clock.sleep(2 * SCAN_RETRY_MAX_MS);
    expect(s.mock.scans).toBe(scans); // a scan that succeeded ends the retries
  });
  test("dispose() ends the retries; a first scan that fails still fails ready() and every call", async () => {
    const s = setup();
    await s.rt.ready();
    s.mock.failScans = 100;
    await s.rt.refresh().catch(() => {});
    s.rt.dispose();
    const scans = s.mock.scans;
    await s.clock.sleep(4 * SCAN_RETRY_MAX_MS);
    expect(s.mock.scans).toBe(scans);

    const clock = new FakeClock();
    const mock = new MockProvider({ clock });
    mock.failScans = 1;
    const rt = createRuntime({ profile: s.profile, providers: [mock], clock });
    await expect(rt.ready()).rejects.toThrow("did not answer");
    await fails(rt.call("read_all", {}, new AbortController().signal), "internal");
    rt.dispose();
  });
});

describe("conditions and wait_until", () => {
  test("wait_until returns met with the deciding readings, or met:false at the timeout", async () => {
    const s = setup();
    const t0 = s.clock.now();
    s.mock.values.set("mock.gas.ppm", () => (s.clock.now() - t0 >= 300 ? 900 : 400));
    const a = await s.call("wait_until", {
      condition: { device: "mock.gas", channel: "ppm", op: "gt", value: 800 },
      timeout_ms: 2000,
    });
    expect(a.met).toBe(true);
    expect(a).toMatchObject({ reason: "condition_met", ms: 300 });
    expect(a.readings[0]).toMatchObject({ device: "mock.gas", channel: "ppm", value: 900 });
    const b = await s.call("wait_until", {
      condition: { device: "mock.gas", channel: "ppm", op: "lt", value: 100 },
      timeout_ms: 500,
    });
    expect(b).toMatchObject({ met: false, reason: "timeout", ms: 500 });
  });
  test("every operator, any/all/not, roles", async () => {
    const s = setup();
    const met = async (condition: unknown) => (await s.call("wait_until", { condition, timeout_ms: 50 })).met;
    const leaf = (op: string, value?: unknown, channel = "reflected_pct") => ({
      device: "floor_color",
      channel,
      op,
      ...(value === undefined ? {} : { value }),
    });
    expect(await met(leaf("lt", 51))).toBe(true);
    expect(await met(leaf("lt", 50))).toBe(false);
    expect(await met(leaf("lte", 50))).toBe(true);
    expect(await met(leaf("gt", 49))).toBe(true);
    expect(await met(leaf("gte", 51))).toBe(false);
    expect(await met(leaf("eq", 6, "color"))).toBe(true);
    expect(await met(leaf("neq", 6, "color"))).toBe(false);
    expect(await met({ any: [leaf("lt", 1), leaf("eq", 6, "color")] })).toBe(true);
    expect(await met({ all: [leaf("lt", 1), leaf("eq", 6, "color")] })).toBe(false);
    expect(await met({ not: leaf("lt", 1) })).toBe(true);
    expect(await met(leaf("changed"))).toBe(false);
    const t0 = s.clock.now();
    s.mock.values.set("mock.color.rgb", () => (s.clock.now() - t0 >= 100 ? [1, 2, 3] : [10, 20, 30]));
    expect(
      await s.call("wait_until", { condition: leaf("changed", undefined, "rgb"), timeout_ms: 1000 }),
    ).toMatchObject({ met: true, ms: 100 });
  });
  test("contains: a vector channel includes the value", async () => {
    const buttons: DeviceSpec = {
      id: "mock.buttons",
      provider: "mock",
      kind: "buttons",
      roles: [],
      description: "Buttons.",
      commands: [],
      channels: [{ name: "pressed", type: "vector", description: "Names of the buttons held down." }],
    };
    const s = setup({ extra: [buttons] });
    const t0 = s.clock.now();
    s.mock.values.set("mock.buttons.pressed", () => (s.clock.now() - t0 >= 200 ? ["up", "enter"] : ["up"]));
    const cond = (value: unknown) => ({ device: "mock.buttons", channel: "pressed", op: "contains", value });
    expect(await s.call("wait_until", { condition: cond("enter"), timeout_ms: 1000 })).toMatchObject({
      met: true,
      ms: 200,
    });
    expect((await s.call("wait_until", { condition: { not: cond("back") }, timeout_ms: 50 })).met).toBe(true);
    expect(
      (
        await s.call("wait_until", { condition: cond(2), timeout_ms: 50 }).then(
          (r) => r,
          (e) => e,
        )
      ).met,
    ).toBe(false);
    s.mock.values.set("mock.color.rgb", [10, 20, 30]);
    expect(
      (
        await s.call("wait_until", {
          condition: { device: "mock.color", channel: "rgb", op: "contains", value: 20 },
          timeout_ms: 50,
        })
      ).met,
    ).toBe(true);
    await fails(
      s.call("wait_until", {
        condition: { device: "mock.gas", channel: "ppm", op: "contains", value: 4 },
        timeout_ms: 50,
      }),
      "invalid_argument",
    );
    await fails(
      s.call("wait_until", {
        condition: { device: "mock.color", channel: "rgb", op: "eq", value: 20 },
        timeout_ms: 50,
      }),
      "invalid_argument",
    );
  });
  test("a channel that stays without a value ends wait_until with condition_unreadable, under any combinator", async () => {
    const s = setup();
    s.mock.values.set("mock.gas.ppm", null);
    const leaf = { device: "mock.gas", channel: "ppm", op: "gt", value: 1 };
    const color = { device: "floor_color", channel: "color", op: "eq", value: 6 }; // true
    for (const condition of [leaf, { not: leaf }, { any: [color, leaf] }, { all: [{ not: color }, leaf] }]) {
      const t0 = s.clock.now();
      const e = await fails(s.call("wait_until", { condition, timeout_ms: 5000 }), "condition_unreadable");
      expect(e.message).toContain("mock.gas.ppm");
      expect(e.message).toContain(`${UNREADABLE_POLLS} polls in a row`);
      expect(e.retryable).toBe(false);
      expect(s.clock.now() - t0).toBe((UNREADABLE_POLLS - 1) * UNTIL_POLL_MS); // asked again at once, not at the timeout
    }
    // a sensor that fails while the wait runs ends it there, not at the timeout
    const t = setup();
    const t0 = t.clock.now();
    t.mock.values.set("mock.gas.ppm", () => (t.clock.now() - t0 >= 120 ? null : 400));
    await fails(
      t.call("wait_until", { condition: { ...leaf, value: 500 }, timeout_ms: 5000, poll_hz: 20 }),
      "condition_unreadable",
    );
    expect(t.clock.now() - t0).toBeLessThan(250);
  });
  test("polls without a value that do not repeat end nothing: the condition is not met for that poll", async () => {
    // every other read of the sensor fails (a lost exchange with the brick), never UNREADABLE_POLLS in a row
    const s = setup();
    let reads = 0;
    s.mock.values.set("mock.gas.ppm", () => (++reads % 2 === 0 ? null : s.mock.left >= 300 ? 900 : 400));
    const until = { device: "mock.gas", channel: "ppm", op: "gt", value: 500 };
    const d = await s.call("drive", { distance_cm: 60, until });
    expect(d.reason).toBe("condition_met");
    expect(s.mock.left).toBeGreaterThanOrEqual(300);
    expect(reads).toBeGreaterThan(10);
    // two in a row, then a value: still nothing ends
    const w = setup();
    let n = 0;
    w.mock.values.set("mock.gas.ppm", () => (++n % 3 === 0 ? 400 : null));
    const waited = await w.call("wait_until", { condition: until, timeout_ms: 200 });
    expect(waited).toMatchObject({ met: false });
    expect(waited.ms).toBeGreaterThanOrEqual(200);
    // two channels that fail in turn: no comparison fails three times in a row, and timeout_ms still ends the wait
    const alt = setup();
    let turn = 0;
    alt.mock.values.set("mock.gas.ppm", () => (turn % 2 === 0 ? null : 400));
    alt.mock.values.set("mock.color.reflected_pct", () => (turn++ % 2 === 0 ? 50 : null));
    const a0 = alt.clock.now();
    const both = await alt.call("wait_until", {
      condition: { any: [until, { device: "floor_color", channel: "reflected_pct", op: "lt", value: 20 }] },
      timeout_ms: 50,
    });
    expect(both).toMatchObject({ met: false });
    expect(both.reason).toBe("timeout");
    expect(alt.clock.now() - a0).toBe(50);
    // the same two channels under a move's `until`: the watch gives up after UNDECIDED_POLLS polls without an answer,
    // and a call aborted while it waits for one ends at once
    const mv = setup();
    let t2 = 0;
    mv.mock.values.set("mock.gas.ppm", () => (t2 % 2 === 0 ? null : 400));
    mv.mock.values.set("mock.color.reflected_pct", () => (t2++ % 2 === 0 ? 50 : null));
    const either = { any: [until, { device: "floor_color", channel: "reflected_pct", op: "lt", value: 20 }] };
    const mv0 = mv.clock.now();
    const gaveUp = await fails(mv.call("drive", { distance_cm: 60, until: either }), "condition_unreadable");
    expect(gaveUp.message).toContain(`${UNDECIDED_POLLS} polls in a row`);
    expect(mv.clock.now() - mv0).toBe((UNDECIDED_POLLS - 1) * UNTIL_POLL_MS);
    expect(mv.mock.log.length).toBe(0); // no answer, no motion
    const ab = setup({ latency_ms: 600 });
    let t3 = 0;
    ab.mock.values.set("mock.gas.ppm", () => (t3 % 2 === 0 ? null : 400));
    ab.mock.values.set("mock.color.reflected_pct", () => (t3++ % 2 === 0 ? 50 : null));
    const ctl = new AbortController();
    const ab0 = ab.clock.now();
    void ab.clock.sleep(900).then(() => ctl.abort());
    const cut = await ab.call("drive", { distance_cm: 60, until: either }, ctl.signal);
    expect(cut.reason).toBe("preempted");
    expect(ab.clock.now() - ab0).toBeLessThanOrEqual(900 + 600); // the abort, then one reading of the wheels
    // under `not`, a poll without a value is still "not met": it never makes a condition true
    const x = setup();
    let k = 0;
    x.mock.values.set("mock.gas.ppm", () => (++k === 1 ? null : 900));
    const neg = await x.call("wait_until", { condition: { not: until }, timeout_ms: 100 });
    expect(neg.met).toBe(false);
    // a program's condition asks again the same way
    const p = setup();
    let j = 0;
    p.mock.values.set("mock.gas.ppm", () => (++j <= 2 ? null : 900));
    const r = await p.call("run_program", {
      body: { if: { cond: until, then: { succeed: "read at the third poll" }, else: { fail: "taken as not met" } } },
    });
    expect(r).toMatchObject({ outcome: "succeeded", reason: "read at the third poll" });
    // a program whose budget runs out while a condition is asked again ends as timeout, whatever the next poll says
    const late = setup({ limits: { max_program_ms: 15 } });
    let q = 0;
    late.mock.values.set("mock.gas.ppm", () => (++q <= 2 ? null : 900));
    const over = await late.call("run_program", { body: { wait_ms: 1 }, success: until });
    expect(over.outcome).toBe("timeout");
  });
  test("a channel whose null means nothing in view is not met while null, and can be waited on", async () => {
    const BEACON: DeviceSpec = {
      id: "mock.ir",
      provider: "mock",
      kind: "infrared",
      roles: [],
      channels: [
        { name: "beacon_distance_pct", type: "number", null_when_absent: true, description: "Beacon closeness." },
      ],
      commands: [],
      description: "An infrared sensor.",
    };
    const s = setup({ extra: [BEACON] });
    const seen = { device: "mock.ir", channel: "beacon_distance_pct", op: "lt", value: 100 };
    s.mock.values.set("mock.ir.beacon_distance_pct", null);
    expect(await s.call("wait_until", { condition: seen, timeout_ms: 200 })).toMatchObject({ met: false });
    expect((await s.call("wait_until", { condition: { not: seen }, timeout_ms: 200 })).met).toBe(true);
    // the beacon comes into view while the robot turns
    s.mock.values.set("mock.ir.beacon_distance_pct", () => (s.mock.right >= 100 ? 40 : null));
    const t = await s.call("turn", { angle_deg: 180, until: seen });
    expect(t.reason).toBe("condition_met");
    expect(t.measured.heading_change_deg).toBeGreaterThan(0);
    // the reading that met the condition comes with the move
    expect(t.readings).toMatchObject([{ device: "mock.ir", channel: "beacon_distance_pct", value: 40 }]);
    expect(t.measured.heading_change_deg).toBeLessThan(180);
    // a read of that channel that fails is a failed read: it never passes for "nothing in view"
    const b = setup({ extra: [BEACON] });
    b.mock.readErrors.set("mock.ir.beacon_distance_pct", "sensor on input port 4 returned no value (unplugged?)");
    for (const condition of [seen, { not: seen }]) {
      const e = await fails(b.call("wait_until", { condition, timeout_ms: 5000 }), "condition_unreadable");
      expect(e.message).toContain("unplugged?");
    }
    await fails(b.call("turn", { angle_deg: 180, until: { not: seen } }), "condition_unreadable");
    expect(b.mock.log.length).toBe(0);
    // `changed` sees it appear
    const c = setup({ extra: [BEACON] });
    const c0 = c.clock.now();
    c.mock.values.set("mock.ir.beacon_distance_pct", () => (c.clock.now() - c0 >= 100 ? 40 : null));
    const appeared = await c.call("wait_until", {
      condition: { device: "mock.ir", channel: "beacon_distance_pct", op: "changed" },
      timeout_ms: 1000,
    });
    expect(appeared.met).toBe(true);
    expect((await c.call("describe_device", { device: "mock.ir" })).channels[0].null_when_absent).toBe(true);
  });
  test("bad conditions fail before waiting", async () => {
    const s = setup();
    const w = (condition: unknown) => s.call("wait_until", { condition, timeout_ms: 50 });
    await fails(w({ device: "nope", channel: "x", op: "lt", value: 1 }), "unknown_device");
    await fails(w({ device: "mock.gas", channel: "x", op: "lt", value: 1 }), "unknown_channel");
    expect(
      (await fails(w({ device: "mock.gas", channel: "ppm", op: "near", value: 1 }), "invalid_argument")).message,
    ).toContain("lt, lte, gt, gte, eq, neq, changed, contains");
    await fails(w({ device: "mock.gas", channel: "ppm", op: "lt" }), "invalid_argument");
    await fails(w({ device: "mock.gas", channel: "ppm", op: "lt", value: "high" }), "invalid_argument");
    await fails(w({ device: "mock.camera", channel: "frame", op: "changed" }), "invalid_argument");
    await fails(w({ any: [] }), "invalid_argument");
  });
});

describe("drivetrain", () => {
  test("drive: measured distance from encoders, chunks of at most 250 ms", async () => {
    const s = setup();
    const d = await s.call("drive", { distance_cm: 20, request_id: "a" });
    expect(d.requested).toEqual({ distance_cm: 20, speed_pct: 30 });
    expect(d.measured.distance_cm).toBeCloseTo(20, 0);
    expect(d.measured.heading_change_deg).toBe(0);
    expect(d.measured.source).toBe("encoders");
    expect(d).toMatchObject({ clamped: false, reason: "completed" });
    expect(s.mock.left).toBeCloseTo(20 * DEG_PER_CM, 0);
    const log = pairLog(s.mock);
    expect(log.length).toBeGreaterThan(3);
    expect(d.chunks).toBe(log.length);
    for (const c of log) expect(c.ms).toBeLessThanOrEqual(MAX_CHUNK_MS);
    expect(Math.abs(d.ms - log.reduce((a, c) => a + c.ms, 0))).toBeLessThan(log.length);
  });
  test("drive backwards, and forward_sign -1 flips the motors but not the report", async () => {
    const a = setup();
    expect((await a.call("drive", { distance_cm: -10 })).measured.distance_cm).toBeCloseTo(-10, 0);
    expect(a.mock.left).toBeLessThan(0);
    const b = setup({ forward_sign: -1 });
    expect((await b.call("drive", { distance_cm: 10 })).measured.distance_cm).toBeCloseTo(10, 0);
    expect(b.mock.left).toBeCloseTo(-10 * DEG_PER_CM, 0);
    const t = await b.call("turn", { angle_deg: 90 });
    expect(t.measured.heading_change_deg).toBeCloseTo(90, 0);
  });
  test("measured values are not the request when wheels slip", async () => {
    const s = setup();
    s.mock.slip = 0;
    const d = await s.call("drive", { distance_cm: 10 });
    expect(d.reason).toBe("stalled");
    expect(d.measured.distance_cm).toBe(0);
    expect(pairLog(s.mock).length).toBe(3);
    expect(s.mock.brakes).toEqual(["mock.pair"]); // the last chunk coasted, so the runtime braked the pair
    expect(s.mock.stops).toBe(0);
  });
  test("until stops the drive early, overrunning at most one chunk", async () => {
    const s = setup();
    s.mock.values.set("mock.color.reflected_pct", () => (s.mock.left >= 300 ? 8 : 50));
    const d = await s.call("drive", {
      distance_cm: 60,
      until: { device: "floor_color", channel: "reflected_pct", op: "lt", value: 20 },
    });
    expect(d.reason).toBe("condition_met");
    expect(d.measured.distance_cm).toBeLessThan(60);
    const biggest = Math.max(...pairLog(s.mock).map((c) => Number(c.args.left_deg)));
    expect(s.mock.left).toBeGreaterThanOrEqual(300);
    expect(s.mock.left - 300).toBeLessThan(biggest);
  });
  test("until is watched while an operation runs: the move ends within one poll of the condition, not at the chunk's end", async () => {
    const s = setup();
    const t0 = s.clock.now();
    const AT = 137; // inside the second operation (the 20 degree probe ends at 67 ms)
    s.mock.values.set("mock.color.reflected_pct", () => (s.clock.now() - t0 >= AT ? 8 : 50));
    const d = await s.call("drive", {
      distance_cm: 60,
      until: { device: "floor_color", channel: "reflected_pct", op: "lt", value: 20 },
    });
    expect(d.reason).toBe("condition_met");
    expect(d.chunks).toBe(2);
    expect(d.ms).toBeGreaterThanOrEqual(AT);
    expect(d.ms).toBeLessThanOrEqual(AT + UNTIL_POLL_MS);
    const last = pairLog(s.mock).at(-1)!;
    expect(last.reason).toBe("preempted"); // the operation in flight was aborted, which ends its motion
    expect(last.ms).toBeLessThan(100); // it was asked about 200 ms of motion
    expect(s.mock.left).toBeLessThan((300 * (AT + UNTIL_POLL_MS)) / 1000 + 0.01); // 300 deg/s: nothing rolled past the abort
    expect(s.mock.log.at(-1)).toMatchObject({ device: "mock.pair", command: "brake" }); // it was coasting
    expect(s.mock.stops).toBe(0); // the end of a move, not a stop of the robot
    // a single operation is watched the same way
    const m = setup();
    const m0 = m.clock.now();
    m.mock.values.set("mock.gas.ppm", () => (m.clock.now() - m0 >= 33 ? 900 : 400));
    const e = await m.call("command_device", {
      device: "mock.arm",
      command: "run_to_position",
      args: { position_deg: 400, speed_pct: 20 },
      until: { device: "mock.gas", channel: "ppm", op: "gt", value: 500 },
    });
    expect(e.reason).toBe("condition_met");
    expect(e.ms).toBeLessThanOrEqual(33 + UNTIL_POLL_MS);
  });
  test("on a slow link the watch reads as often as one read takes, and the abort still cuts the operation", async () => {
    const s = setup({ latency_ms: 100, limits: { max_command_ms: 20000 } });
    const t0 = s.clock.now();
    const AT = 620;
    s.mock.values.set("mock.color.reflected_pct", () => (s.clock.now() - t0 >= AT ? 8 : 50));
    const d = await s.call("drive", {
      distance_cm: 60,
      speed_pct: 10,
      until: { device: "floor_color", channel: "reflected_pct", op: "lt", value: 20 },
    });
    expect(d.reason).toBe("condition_met");
    // seen by a read that reaches the sensor at most one read later, known one half round trip after that
    expect(d.ms).toBeLessThanOrEqual(AT + 100 + 50 + 100 + 100); // + the abort's way there and the final reading
    const polls = s.mock.reads.filter((r) => r === "mock.color").length;
    expect(polls).toBeLessThanOrEqual(Math.ceil(d.ms / 100) + 1); // back to back, never piled up
    expect(pairLog(s.mock).every((c) => c.args.brake === true)).toBe(true); // 100 ms is too slow to coast
  });
  test("until on a sensor that stops answering mid-move ends the move with condition_unreadable, braked, with measured", async () => {
    const s = setup();
    const t0 = s.clock.now();
    const AT = 137; // inside the second operation
    s.mock.values.set("mock.gas.ppm", () => (s.clock.now() - t0 >= AT ? null : 400));
    const until = { device: "mock.gas", channel: "ppm", op: "gt", value: 500 };
    const e = await fails(s.call("drive", { distance_cm: 60, until }), "condition_unreadable");
    expect(e.message).toContain("mock.gas.ppm");
    expect(e.retryable).toBe(false);
    expect(e.message).toContain(`${UNREADABLE_POLLS} polls in a row`);
    expect(s.clock.now() - t0).toBeGreaterThanOrEqual(AT + (UNREADABLE_POLLS - 1) * UNTIL_POLL_MS);
    expect(s.clock.now() - t0).toBeLessThanOrEqual(AT + UNREADABLE_POLLS * UNTIL_POLL_MS);
    expect(pairLog(s.mock).at(-1)!.reason).toBe("preempted"); // the operation in flight was aborted
    expect(s.mock.log.at(-1)).toMatchObject({ device: "mock.pair", command: "brake" }); // it was coasting
    const at = s.mock.left;
    expect(at).toBeGreaterThan(0);
    expect(at).toBeLessThan(60 * DEG_PER_CM * 0.1);
    expect(e.measured).toMatchObject({ left_deg: at, right_deg: at, source: "encoders" });
    expect(e.measured!.distance_cm as number).toBeCloseTo(at / DEG_PER_CM, 1);
    expect(e.message).toContain(JSON.stringify(e.measured));

    // unreadable before anything moves: nothing is sent
    const n = setup();
    n.mock.values.set("mock.gas.ppm", null);
    const none = await fails(n.call("drive", { distance_cm: 60, until }), "condition_unreadable");
    expect(n.mock.log.length).toBe(0);
    expect(none.measured).toMatchObject({ distance_cm: 0 });

    // a single device command is ended the same way
    const m = setup();
    const m0 = m.clock.now();
    m.mock.values.set("mock.gas.ppm", () => (m.clock.now() - m0 >= 33 ? null : 400));
    const arm = { device: "mock.arm", command: "run_to_position", args: { position_deg: 400, speed_pct: 20 }, until };
    const c = await fails(m.call("command_device", arm), "condition_unreadable");
    expect(m.clock.now() - m0).toBeLessThanOrEqual(33 + UNREADABLE_POLLS * UNTIL_POLL_MS);
    expect(c.measured).toBeDefined();
    expect(m.mock.arm).toBeLessThan(400);

    // inside a program the step fails with the same code and the program ends
    const p = setup();
    const p0 = p.clock.now();
    p.mock.values.set("mock.gas.ppm", () => (p.clock.now() - p0 >= AT ? null : 400));
    const r = await p.call("run_program", {
      body: { seq: [{ call: { tool: "drive", args: { distance_cm: 60, until } } }, { fail: "not reached" }] },
    });
    expect(r.outcome).toBe("failed");
    expect(r.steps[0].error.code).toBe("condition_unreadable");
    expect(p.mock.left).toBeLessThan(60 * DEG_PER_CM * 0.1);
    // and so does a program's own condition
    const w = setup();
    w.mock.values.set("mock.gas.ppm", null);
    const loop = await w.call("run_program", {
      body: { while: { cond: until, max_iterations: 3, body: { wait_ms: 10 } } },
    });
    expect(loop).toMatchObject({ outcome: "failed" });
    expect(loop.reason).toContain("condition_unreadable");
  });
  test("until that is already true moves nothing", async () => {
    const s = setup();
    const d = await s.call("drive", {
      distance_cm: 30,
      until: { device: "floor_color", channel: "color", op: "eq", value: 6 },
    });
    expect(d).toMatchObject({ reason: "condition_met", chunks: 0 });
    expect(s.mock.log.length).toBe(0);
  });
  test("distance and speed are clamped to the profile and reported", async () => {
    const s = setup();
    const d = await s.call("drive", { distance_cm: 500, speed_pct: 100 });
    expect(d).toMatchObject({
      requested: { distance_cm: 500, speed_pct: 100 },
      applied: { distance_cm: 100, speed_pct: 80 },
      clamped: true,
      reason: "clamped",
    });
    expect(d.measured.distance_cm).toBeCloseTo(100, 0);
    expect(new Set(pairLog(s.mock).map((c) => c.args.speed_pct))).toEqual(new Set([80]));
  });
  test("turn: positive is counter-clockwise, measured from encoders or the gyro", async () => {
    const s = setup();
    const d = await s.call("turn", { angle_deg: 90 });
    expect(d.requested.angle_deg).toBe(90);
    expect(d.measured).toMatchObject({ source: "encoders" });
    expect(d.measured.heading_change_deg).toBeCloseTo(90, 0);
    expect(Object.keys(d.measured)).toEqual(Object.keys((await setup().call("drive", { distance_cm: 5 })).measured));
    expect(s.mock.left).toBeLessThan(0);
    expect(s.mock.right).toBeCloseTo((90 * 12) / 5.6, 0);
    const g = setup({ gyro: true });
    const dg = await g.call("turn", { angle_deg: -45 });
    expect(dg.measured.source).toBe("gyro");
    expect(dg.measured.heading_change_deg).toBeCloseTo(-45, 0);
    const odd = setup({ gyro: true, gyro_sign: -1 }); // the gyro is trusted as reported: providers normalize the sign
    expect((await odd.call("turn", { angle_deg: 90 })).measured.heading_change_deg).toBeCloseTo(-90, 0);
    const big = await setup({ max_turn_deg: 180 }).call("turn", { angle_deg: 720 });
    expect(big).toMatchObject({ clamped: true, reason: "clamped", applied: { angle_deg: 180 } });
  });
  test("the heading of a move is the channel the drivetrain names, never a device found by kind or by role", async () => {
    // a gyro is attached and carries the role `gyro`: without `heading` it is no heading source
    const unnamed = setup({ gyro: true, heading: false, roles: { gyro: "mock.gyro" } });
    const u = await unnamed.call("turn", { angle_deg: 90 });
    expect(u.measured.source).toBe("encoders");
    expect(u.measured.heading_change_deg).toBeCloseTo(90, 0);
    expect(unnamed.mock.reads).not.toContain("mock.gyro");
    // named by device id, and named by role
    for (const heading of [
      { device: "mock.gyro", channel: "angle_deg" },
      { device: "yaw", channel: "angle_deg" },
    ]) {
      const s = setup({ gyro: true, gyro_sign: -1, heading, roles: { yaw: "mock.gyro" } });
      const d = await s.call("turn", { angle_deg: 90 });
      expect(d.measured.source).toBe("gyro");
      expect(d.measured.heading_change_deg).toBeCloseTo(-90, 0); // the channel's own value, not the wheels'
      expect("heading_error" in d.measured).toBe(false);
      expect(await s.call("describe_robot")).toMatchObject({ drivetrain: { heading }, heading_error: null });
    }
    // no heading named: the wheels measure, and nothing was skipped
    expect("heading_error" in u.measured).toBe(false);
    expect((await unnamed.call("describe_robot")).heading_error).toBeNull();
    const clock = new FakeClock();
    const bad = { ...setup().profile.drivetrain!, heading: { device: "mock.gyro" } as never };
    expect(() =>
      createRuntime({
        profile: { ...setup().profile, drivetrain: bad },
        providers: [new MockProvider({ clock })],
        clock,
      }),
    ).toThrow(/drivetrain\.heading must be \{device, channel\}/);
  });
  test("a declared heading that cannot measure a move is never skipped in silence", async () => {
    const yaw: DeviceSpec = {
      id: "mock.yaw",
      provider: "mock",
      kind: "gyro",
      roles: [],
      description: "A gyro in its rate mode.",
      channels: [
        { name: "angle_deg", type: "number", unit: "deg", description: "Angle.", active: false },
        { name: "label", type: "string", description: "Not a number." },
      ],
      commands: [],
    };
    // as the devices stand: describe_robot says it, and so does every move
    for (const [heading, gyro, why] of [
      [{ device: "mock.gyr0", channel: "angle_deg" }, true, 'the heading device "mock.gyr0" is not attached'],
      [{ device: "mock.gyro", channel: "angle_deg" }, false, 'the heading device "mock.gyro" is not attached'],
      [
        { device: "mock.gyro", channel: "angle" },
        true,
        'has no numeric channel "angle" (its numeric channels: angle_deg)',
      ],
      [{ device: "mock.yaw", channel: "label" }, true, 'has no numeric channel "label"'],
      [{ device: "mock.yaw", channel: "angle_deg" }, true, "mock.yaw.angle_deg is not active"],
    ] as const) {
      const s = setup({ gyro, heading, extra: [yaw] });
      const described = await s.call("describe_robot");
      expect(described.drivetrain.heading).toEqual(heading);
      expect(described.heading_error).toContain(why);
      expect(described.heading_error).toContain("wheel encoders");
      for (const [tool, args] of [
        ["turn", { angle_deg: 90 }],
        ["drive", { distance_cm: 5 }],
        ["arc", { radius_cm: 10, angle_deg: 30 }],
      ] as const) {
        const m = (await s.call(tool, args)).measured;
        expect(m.source).toBe("encoders");
        expect(m.heading_error).toContain(why);
      }
      expect(s.mock.modeSwitches + s.mock.switchReads).toBe(0);
    }
    // the channel is there and a read of it fails: the registry has nothing to say, the move does
    const lost = setup({ gyro: true });
    lost.mock.readErrors.set("mock.gyro.angle_deg", "sensor timeout");
    expect((await lost.call("describe_robot")).heading_error).toBeNull();
    const l = (await lost.call("turn", { angle_deg: 90 })).measured;
    expect(l.source).toBe("encoders");
    expect(l.heading_change_deg).toBeCloseTo(90, 0);
    expect(l.heading_error).toContain("mock.gyro.angle_deg gave no number: sensor timeout (at the start of the move)");
    const thrown = setup({ gyro: true });
    thrown.mock.failRead = "mock.gyro";
    const t = (await thrown.call("turn", { angle_deg: 90 })).measured;
    expect(t.source).toBe("encoders");
    expect(t.heading_error).toContain("mock.gyro.angle_deg could not be read");
    // read at the start, lost at the end
    const late = setup({ gyro: true });
    const turning = late.call("turn", { angle_deg: 90 });
    while (!late.mock.reads.includes("mock.gyro")) await new Promise((r) => setImmediate(r));
    late.mock.readErrors.set("mock.gyro.angle_deg", "unplugged");
    const e = (await turning).measured;
    expect(e.source).toBe("encoders");
    expect(e.heading_error).toContain("unplugged (at the end of the move)");
    // and the next move with the channel back measures with it
    late.mock.readErrors.clear();
    const back = (await late.call("turn", { angle_deg: 45 })).measured;
    expect(back.source).toBe("gyro");
    expect("heading_error" in back).toBe(false);
  });
  test("arc: radius to the center, angle sign = heading change, direction = which way it travels", async () => {
    const run = async (angle_deg: number, direction?: "forward" | "backward") => {
      const s = setup();
      const d = await s.call("arc", { radius_cm: 20, angle_deg, ...(direction ? { direction } : {}) });
      expect(d.reason).toBe("completed");
      return { d, left: s.mock.left, right: s.mock.right };
    };
    const quarter = (20 * Math.PI) / 2;
    const fl = await run(90); // forward, curving left: both wheels forward, right is the outer one
    expect(fl.d.measured.distance_cm).toBeCloseTo(quarter, 0);
    expect(fl.d.measured.heading_change_deg).toBeCloseTo(90, 0);
    expect(fl.left).toBeGreaterThan(0);
    expect(fl.right).toBeGreaterThan(fl.left);
    expect(fl.left / fl.right).toBeCloseTo(14 / 26, 1);
    const fr = await run(-90, "forward"); // forward, curving right: left is the outer one
    expect(fr.d.measured.distance_cm).toBeCloseTo(quarter, 0);
    expect(fr.d.measured.heading_change_deg).toBeCloseTo(-90, 0);
    expect(fr.right).toBeGreaterThan(0);
    expect(fr.left).toBeGreaterThan(fr.right);
    const bl = await run(90, "backward"); // backward, heading still turns left: both wheels backward, left travels farther
    expect(bl.d.measured.distance_cm).toBeCloseTo(-quarter, 0);
    expect(bl.d.measured.heading_change_deg).toBeCloseTo(90, 0);
    expect(bl.right).toBeLessThan(0);
    expect(bl.left).toBeLessThan(bl.right);
    const br = await run(-90, "backward"); // backward, heading turns right
    expect(br.d.measured.distance_cm).toBeCloseTo(-quarter, 0);
    expect(br.d.measured.heading_change_deg).toBeCloseTo(-90, 0);
    expect(br.left).toBeLessThan(0);
    expect(br.right).toBeLessThan(br.left);
    expect(br.d.requested).toMatchObject({ radius_cm: 20, angle_deg: -90, direction: "backward" });
  });
  test("arc: radius must be positive; a long arc is capped at max_drive_cm", async () => {
    expect((await fails(setup().call("arc", { radius_cm: -20, angle_deg: 90 }), "invalid_argument")).message).toContain(
      "args.radius_cm must be > 0",
    );
    await fails(setup().call("arc", { radius_cm: 20, angle_deg: 90, direction: "sideways" }), "invalid_argument");
    const long = await setup().call("arc", { radius_cm: 200, angle_deg: 90 }); // 314 cm of path
    expect(long.clamped).toBe(true);
    expect(long.measured.distance_cm).toBeCloseTo(100, 0);
  });
  test("the runtime is the only chunker: intermediate chunks coast, the last one brakes", async () => {
    const s = setup();
    await s.call("drive", { distance_cm: 30 });
    const brakes = pairLog(s.mock).map((c) => c.args.brake);
    expect(brakes.length).toBeGreaterThan(3);
    expect(brakes.slice(0, -1).every((b) => b === false)).toBe(true);
    expect(brakes.at(-1)).toBe(true);
    expect(s.mock.brakes).toEqual([]);
    expect(s.mock.stops).toBe(0);
    for (const c of pairLog(s.mock)) expect(c.ms).toBeLessThanOrEqual(MAX_CHUNK_MS);
    // an early end after a coasting chunk brakes the pair with its own brake{}, never provider.stop()
    const u = setup();
    u.mock.values.set("mock.color.reflected_pct", () => (u.mock.left >= 300 ? 8 : 50));
    await u.call("drive", {
      distance_cm: 60,
      until: { device: "floor_color", channel: "reflected_pct", op: "lt", value: 20 },
    });
    expect(pairLog(u.mock).at(-1)!.args.brake).toBe(false);
    expect(u.mock.brakes).toEqual(["mock.pair"]);
    expect(u.mock.log.at(-1)).toMatchObject({ device: "mock.pair", command: "brake" });
    expect(u.mock.stops).toBe(0);
    // a single motor ends the same way, with its own brake{}
    const m = setup();
    m.mock.values.set("mock.gas.ppm", () => (m.mock.arm >= 100 ? 900 : 400));
    await m.call("command_device", {
      device: "mock.arm",
      command: "run_degrees",
      args: { degrees: 600, speed_pct: 20 },
      until: { device: "mock.gas", channel: "ppm", op: "gt", value: 500 },
    });
    expect(m.mock.brakes).toEqual(["mock.arm"]);
    expect(m.mock.stops).toBe(0);
  });
  test("a motor_pair without brake{} is refused at registration", async () => {
    const clock = new FakeClock();
    const rt = createRuntime({
      profile: setup().profile,
      clock,
      providers: [new MockProvider({ clock, pair_brake: false })],
    });
    const e = await rt.ready().then(
      () => undefined,
      (err) => err,
    );
    expect(e).toBeInstanceOf(RuntimeError);
    expect(e.code).toBe("misconfigured");
    expect(e.message).toContain("motor_pair mock.pair has no brake{} command");
    await fails(rt.call("read_all", {}, new AbortController().signal), "misconfigured");
  });
  // Regression tests from the first hardware run: a driver with a ~600 ms round trip per operation,
  // drive {distance_cm: 5, speed_pct: 25} on 5.6 cm wheels (about 102 wheel degrees).
  describe("slow transport (first hardware trace)", () => {
    test("a long declared time bound on a slow link: drive 15 cm is one braking operation, no reversal", async () => {
      const s = setup({ latency_ms: 600, op_ms: 2000, limits: { max_command_ms: 8000 } });
      s.mock.coastDeg = 16; // would roll on if the runtime coasted; it must not on this link
      const d = await s.call("drive", { distance_cm: 15, speed_pct: 25 });
      const ops = pairLog(s.mock);
      expect(ops.length).toBe(1);
      expect(Number(ops[0]!.args.left_deg)).toBeCloseTo(15 * DEG_PER_CM, 1);
      expect(ops[0]!.args.brake).toBe(true);
      expect(d).toMatchObject({ reason: "completed", chunks: 1 });
      expect(d.problem).toBeUndefined();
      expect(d.measured.distance_cm).toBeCloseTo(15, 0);
      expect(s.mock.brakes).toEqual([]);
      expect(d.ms).toBeLessThan(600 * 3 + 1300 + 50); // one read, one operation (1228 ms of motion), one read
    });
    test("a slow link never coasts: every operation brakes and asks for all that is left", async () => {
      const s = setup({ latency_ms: 600, limits: { max_command_ms: 20000 } }); // the device cuts each operation at 250 ms
      const d = await s.call("drive", { distance_cm: 15, speed_pct: 25 });
      const ops = pairLog(s.mock);
      expect(ops.length).toBeGreaterThan(2);
      expect(ops.every((c) => c.args.brake === true)).toBe(true);
      expect(d.reason).toBe("completed");
      expect(d.measured.distance_cm).toBeCloseTo(15, 0);
      expect(s.mock.brakes).toEqual([]);
    });
    test("with `until`, chunks are short even under a long declared bound", async () => {
      const s = setup({ op_ms: 2000 });
      s.mock.values.set("mock.color.reflected_pct", () => (s.mock.left >= 150 ? 8 : 50));
      const until = { device: "floor_color", channel: "reflected_pct", op: "lt", value: 20 };
      const d = await s.call("drive", { distance_cm: 30, speed_pct: 25, until });
      expect(d.reason).toBe("condition_met");
      for (const c of pairLog(s.mock)) expect(c.ms).toBeLessThanOrEqual(MAX_CHUNK_MS);
      expect(s.mock.left).toBeLessThan(150 + 60);
      const free = setup({ op_ms: 2000 }); // same robot without until: operations grow toward the declared bound
      const e = await free.call("drive", { distance_cm: 30, speed_pct: 25 });
      expect(e.reason).toBe("completed");
      expect(Math.max(...pairLog(free.mock).map((c) => c.ms))).toBeGreaterThan(1000);
    });
    // Review finding: under `until` only the degree target was small. At speed_pct 1 the 20 degree probe is
    // 2000 ms of motion, and a device with a long declared bound runs all of it before the condition is read.
    test("with `until`, every operation has a time deadline: a slow probe is cut, not run to its degrees", async () => {
      const s = setup({ op_ms: 3000 });
      const t0 = s.clock.now();
      s.mock.values.set("mock.color.reflected_pct", () => (s.clock.now() - t0 >= 100 ? 8 : 50));
      const until = { device: "floor_color", channel: "reflected_pct", op: "lt", value: 20 };
      const d = await s.call("drive", { distance_cm: 30, speed_pct: 1, until });
      expect(d.reason).toBe("condition_met");
      expect(d.chunks).toBe(1); // true at 100 ms: the move ends with the chunk that was running
      expect(pairLog(s.mock)[0]!.ms).toBeLessThanOrEqual(MAX_CHUNK_MS);
      expect(d.ms).toBeLessThanOrEqual(MAX_CHUNK_MS + 10);
      expect(s.mock.left).toBeLessThanOrEqual(2.5); // 10 deg/s for one chunk, not the 20 degrees asked
      expect(s.mock.stops).toBe(0); // a chunk end, not a stop of the robot
    });
    test("with `until`, deadline cuts are chunk ends: a slow move goes on in short operations to its target", async () => {
      const s = setup({ op_ms: 3000, limits: { max_command_ms: 60000 } });
      const until = { device: "floor_color", channel: "reflected_pct", op: "lt", value: 20 }; // never true
      s.mock.values.set("mock.color.reflected_pct", 50);
      const d = await s.call("drive", { distance_cm: 1, speed_pct: 1, until }); // 20.5 degrees at 10 deg/s
      expect(d.reason).toBe("completed");
      expect(d.measured.distance_cm).toBeCloseTo(1, 1);
      expect(pairLog(s.mock).length).toBeGreaterThan(5);
      for (const c of pairLog(s.mock)) expect(c.ms).toBeLessThanOrEqual(MAX_CHUNK_MS);
      // a motor that gains less than the stall tolerance per cut operation is slow, not stalled
      const crawl = setup({ op_ms: 3000, deg_s_per_pct: 1, limits: { max_command_ms: 60000 } });
      crawl.mock.values.set("mock.color.reflected_pct", 50);
      const c = await crawl.call("drive", { distance_cm: 0.2, speed_pct: 1, until }); // 4 degrees at 1 deg/s
      expect(c.reason).toBe("completed");
      expect(crawl.mock.left).toBeCloseTo(0.2 * DEG_PER_CM, 0);
      // on a slow link the abort arrives as late as the request did: each operation still moves for one chunk
      const slow = setup({ op_ms: 3000, latency_ms: 600, limits: { max_command_ms: 60000 } });
      slow.mock.values.set("mock.color.reflected_pct", () => (slow.mock.left >= 10 ? 8 : 50));
      const e = await slow.call("drive", { distance_cm: 30, speed_pct: 1, until });
      expect(e.reason).toBe("condition_met");
      expect(slow.mock.left).toBeLessThan(10 + 3);
      expect(pairLog(slow.mock).length).toBeGreaterThanOrEqual(4); // 2.5 degrees of motion each, never the 5.5 of a late cut
      for (const c of pairLog(slow.mock)) expect(c.ms).toBeLessThanOrEqual(600 + MAX_CHUNK_MS);
    });
    test("no provider call is made only to measure: readings travel with the operations", async () => {
      const s = setup({ latency_ms: 600, gyro: true, limits: { max_command_ms: 20000 } });
      await s.call("drive", { distance_cm: 2, speed_pct: 25 }); // the first move of a session times the link
      s.mock.log.length = 0;
      s.mock.reads.length = 0;
      const d = await s.call("drive", { distance_cm: 15, speed_pct: 25 });
      const ops = pairLog(s.mock);
      expect(d.reason).toBe("completed");
      expect(d.measured.distance_cm).toBeCloseTo(15, 0);
      expect(d.measured.source).toBe("gyro");
      // one reading of the wheels per operation, one of the gyro before, and one of each at the end
      expect(s.mock.reads.filter((r) => r === "mock.pair").length).toBe(ops.length + 1);
      expect(s.mock.reads.filter((r) => r === "mock.gyro").length).toBe(2);
      // and none of them is waited for by itself except the last: one round trip per operation plus one
      const motion = ops.reduce((a, c) => a + c.ms - 600, 0);
      expect(d.ms).toBeLessThanOrEqual((ops.length + 1) * 600 + motion + 5);
      expect(s.mock.reads[0]).toBe("mock.pair"); // made before the first operation was sent, not after
    });
    test("a link that got slower since the last move is found out before anything coasts", async () => {
      const s = setup({ limits: { max_command_ms: 20000 } });
      await s.call("drive", { distance_cm: 10, speed_pct: 25 });
      expect(pairLog(s.mock).some((c) => c.args.brake === false)).toBe(true); // fast link: chunks coast
      s.mock.log.length = 0;
      s.mock.latency = 600;
      s.mock.coastDeg = 16; // would roll on if the runtime coasted on what it measured during the last move
      await s.clock.sleep(LINK_FRESH_MS + 1);
      const d = await s.call("drive", { distance_cm: 10, speed_pct: 25 });
      expect(d.reason).toBe("completed");
      expect(pairLog(s.mock).every((c) => c.args.brake === true)).toBe(true);
      expect(s.mock.brakes).toEqual([]);
      expect(d.measured.distance_cm).toBeCloseTo(10, 0);
      // a move sent right behind another trusts what that one just measured: if the link changed in between,
      // one 20 degree probe coasts before the reading that travels with it says so, and no more
      const q = setup({ limits: { max_command_ms: 20000 } });
      await q.call("drive", { distance_cm: 10, speed_pct: 25 });
      q.mock.log.length = 0;
      q.mock.latency = 600;
      const e = await q.call("drive", { distance_cm: 10, speed_pct: 25 });
      const sent = pairLog(q.mock);
      expect(e.reason).toBe("completed");
      expect(sent[0]!.args).toMatchObject({ brake: false, left_deg: 20 });
      expect(sent.slice(1).every((c) => c.args.brake === true)).toBe(true);
      // and back: the readings that travel with the braking operations show the link is fast again, and
      // coasting returns once the slow round trips are the rare ones among the recent readings
      s.mock.log.length = 0;
      s.mock.latency = 0;
      s.mock.coastDeg = 0;
      const pairReads = () => s.mock.reads.filter((r) => r === "mock.pair").length;
      const reads0 = pairReads();
      let drives = 0;
      while (!pairLog(s.mock).some((c) => c.args.brake === false) && drives < 6) {
        await s.call("drive", { distance_cm: 20, speed_pct: 25 });
        drives++;
      }
      const brakes = pairLog(s.mock).map((c) => c.args.brake);
      expect(brakes[0]).toBe(true); // last seen slow: the first operation brakes
      expect(brakes.indexOf(false)).toBeGreaterThanOrEqual(LINK_WINDOW - 2); // not at the first fast answer
      expect(brakes.includes(false)).toBe(true);
      expect(pairReads() - reads0).toBeGreaterThanOrEqual(LINK_WINDOW - 1);
    });
    test("the first move on a link does not coast on one fast answer: fewer than LINK_MIN_SAMPLES round trips prove nothing", async () => {
      const s = setup({ limits: { max_command_ms: 60000 } });
      // the first answer of this link comes back at once, every later one takes 600 ms
      Object.defineProperty(s.mock, "latency", { get: () => (s.mock.reads.length <= 1 ? 0 : 600) });
      s.mock.coastDeg = 16;
      const d = await s.call("drive", { distance_cm: 10, speed_pct: 25 });
      expect(d.reason).toBe("completed");
      expect(pairLog(s.mock).every((c) => c.args.brake === true)).toBe(true);
      expect(s.mock.brakes).toEqual([]);
      expect(s.mock.reads.slice(0, 2)).toEqual(["mock.pair", "mock.pair"]); // timed again with nothing moving
      // a link that answers fast LINK_MIN_SAMPLES times coasts from its first chunk
      const f = setup();
      await f.call("drive", { distance_cm: 10, speed_pct: 25 });
      expect(pairLog(f.mock)[0]!.args.brake).toBe(false);
      expect(f.mock.reads.slice(0, LINK_MIN_SAMPLES).every((r) => r === "mock.pair")).toBe(true);
    });
    test("one fast round trip among slow ones never coasts: the slow end of the recent readings decides", async () => {
      const s = setup({ latency_ms: 600, limits: { max_command_ms: 60000 } });
      await s.call("drive", { distance_cm: 10, speed_pct: 25 }); // the link is known slow
      // one answer comes back fast (the read that closes a move that has nothing left to do)
      s.mock.latency = 0;
      await s.call("drive", { distance_cm: 0, speed_pct: 25 });
      s.mock.latency = 600;
      s.mock.log.length = 0;
      s.mock.coastDeg = 16; // what a coasting chunk would roll on, uncontrolled, during a 600 ms round trip
      const d = await s.call("drive", { distance_cm: 10, speed_pct: 25 });
      expect(d.reason).toBe("completed");
      expect(pairLog(s.mock).every((c) => c.args.brake === true)).toBe(true);
      expect(s.mock.brakes).toEqual([]);
      expect(d.measured.distance_cm).toBeCloseTo(10, 0);
    });
    test("what the wheels roll between coasting chunks is expected, so the last chunk does not overshoot", async () => {
      const s = setup();
      s.mock.coastDeg = 8; // every brake:false operation rolls on 8 degrees that its `measured` does not show
      const d = await s.call("drive", { distance_cm: 30, speed_pct: 30 });
      expect(d.reason).toBe("completed");
      expect(Math.abs(s.mock.left - 30 * DEG_PER_CM)).toBeLessThan(2); // within 0.1 cm, not one roll (8 degrees) past
      expect(d.measured.left_deg).toBeCloseTo(s.mock.left, 0); // and the report is a reading, not a sum
    });
    test("a move is not done because the wheels were expected to roll the rest: the reading decides", async () => {
      const s = setup({ latency_ms: 30 }); // fast enough to coast; the mock does not roll on by itself
      const d = await s.call("drive", { distance_cm: 1.4 }); // 28.6 degrees: the 20 degree probe and a rest
      expect(d.reason).toBe("completed");
      expect(s.mock.left).toBeCloseTo(1.4 * DEG_PER_CM, 0);
      expect(d.measured.distance_cm).toBeCloseTo(1.4, 1);
    });
    test("a reading that fails mid-move ends the move with an error and leaves nothing rolling", async () => {
      const s = setup();
      s.mock.values.set("mock.pair.left_deg", () => {
        if (pairLog(s.mock).length >= 2) s.mock.failRead = "mock.pair"; // unplugged from the third reading on
        return s.mock.left;
      });
      const e = await fails(s.call("drive", { distance_cm: 30 }), "internal");
      expect(e.message).toContain("mock.pair unplugged");
      expect(s.mock.log.at(-1)).toMatchObject({ device: "mock.pair", command: "brake" });
    });
    test("an operation is judged by a reading of the wheels, not by its own word", async () => {
      // one long braking operation per move, and a driver whose `measured` repeats the request
      const s = setup({ latency_ms: 600, op_ms: 2000, limits: { max_command_ms: 60000 } });
      s.mock.echo = true;
      s.mock.slip = 0; // the wheels do not turn
      const d = await s.call("drive", { distance_cm: 15, speed_pct: 25 });
      expect(d.reason).toBe("stalled");
      expect(pairLog(s.mock).length).toBe(3); // three operations without progress, not until max_command_ms
      expect(d.measured.distance_cm).toBe(0);
      // a driver that overstates is not a reversal: the wheels only went forward, so the move goes on to its target
      const h = setup();
      h.mock.echo = true;
      h.mock.slip = 0.5;
      const g = await h.call("drive", { distance_cm: 30 });
      expect(g.reason).toBe("completed");
      expect(g.problem).toBeUndefined();
      expect(h.mock.left).toBeCloseTo(30 * DEG_PER_CM, -1);
      const r = setup({ latency_ms: 600, op_ms: 2000, limits: { max_command_ms: 60000 } });
      r.mock.echo = true;
      r.mock.reverseFromOp = 1; // and one that drives the wrong way
      const e = await r.call("drive", { distance_cm: 15, speed_pct: 25 });
      expect(e.reason).toBe("stalled");
      expect(e.problem).toContain("reversed");
      expect(pairLog(r.mock).length).toBe(1);
    });
    test("when max_command_ms runs out mid-move the result is timeout and nothing is left rolling", async () => {
      const s = setup({ latency_ms: 600, limits: { max_command_ms: 3000 } });
      const d = await s.call("drive", { distance_cm: 40, speed_pct: 25 });
      expect(d.reason).toBe("timeout");
      expect(d.measured.distance_cm).toBeGreaterThan(0);
      expect(pairLog(s.mock).every((c) => c.args.brake === true)).toBe(true); // slow link: each operation braked itself
      const fast = setup({ limits: { max_command_ms: 1000 } }); // fast link: the last chunk coasted, so brake{} follows
      expect((await fast.call("drive", { distance_cm: 90, speed_pct: 10 })).reason).toBe("timeout");
      expect(fast.mock.log.at(-1)).toMatchObject({ device: "mock.pair", command: "brake" });
      expect(fast.mock.stops).toBe(0);
    });
    test("max_command_ms is watched while an operation runs: a long operation is cut there, not at the device's bound", async () => {
      // the device takes operations of up to 3 s; the call may last 1 s
      const s = setup({ op_ms: 3000, latency_ms: 600, limits: { max_command_ms: 1000 } });
      const t0 = s.clock.now();
      const d = await s.call("drive", { distance_cm: 90, speed_pct: 10 }); // 18 s of motion
      expect(d.reason).toBe("timeout");
      const op = pairLog(s.mock).at(-1)!;
      expect(op.reason).toBe("preempted"); // aborted in flight
      expect(s.mock.left).toBeLessThanOrEqual(100 * 1.0 + 0.01); // 100 deg/s for at most the budget
      // the budget, then the abort's way to the device and back (it travels behind the request) and the closing read
      expect(s.clock.now() - t0).toBeLessThanOrEqual(1000 + 2 * 600);
      expect(d.measured.distance_cm).toBeGreaterThan(0);

      // a time target is sized to what the budget still holds
      const m = setup({ limits: { max_command_ms: 600 } });
      const run = { device: "mock.arm", command: "run_time", args: { ms: 600, speed_pct: 20 } };
      const m0 = m.clock.now();
      const e = await m.call("command_device", run);
      const asked = m.mock.log.filter((x) => x.command === "run_time").map((x) => Number(x.args.ms));
      expect(asked.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(600);
      expect(m.clock.now() - m0).toBeLessThanOrEqual(600);
      expect(["completed", "timeout"]).toContain(e.reason);
    });
    test("a chunk that moves the wrong way ends the move at once, naming the reversal", async () => {
      const s = setup({ latency_ms: 600, limits: { max_command_ms: 20000 } });
      s.mock.reverseFromOp = 2; // the second operation runs backwards
      const d = await s.call("drive", { distance_cm: 20, speed_pct: 25 });
      expect(d.reason).toBe("stalled");
      expect(d.problem).toContain("reversed");
      expect(d.problem).toContain("mock.pair");
      expect(d.chunks).toBe(2);
      expect(pairLog(s.mock).length).toBe(2); // nothing more was sent
      expect(d.measured.left_deg).toBeLessThan(62.5); // reported as measured, not summed away
      const p = setup();
      p.mock.reverseFromOp = 2;
      const r = await p.call("run_program", { body: { call: { tool: "drive", args: { distance_cm: 20 } } } });
      expect(r).toMatchObject({ outcome: "failed", steps: [{ ok: false, reason: "stalled" }] });
      expect(p.mock.log.at(-1)).toMatchObject({ command: "brake" }); // fast link: it was coasting, so it is braked
    });
    test("a coasting operation that the condition ends midway is still braked when the move ends there", async () => {
      const s = setup();
      s.mock.coastDeg = 60;
      const d = await s.call("drive", {
        distance_cm: 60,
        until: { device: "mock.pair", channel: "left_deg", op: "gte", value: 150 },
      });
      const ops = pairLog(s.mock);
      expect(ops.at(-1)).toMatchObject({ reason: "preempted", args: { brake: false } });
      expect(d.reason).toBe("condition_met");
      expect(s.mock.log.at(-1)).toMatchObject({ device: "mock.pair", command: "brake" });
      expect(s.mock.brakes).toEqual(["mock.pair"]);
    });
  });
  test("forward_sign -1: forward is negative wheel degrees, and the report stays in robot terms", async () => {
    const s = setup({ forward_sign: -1 });
    const d = await s.call("drive", { distance_cm: 5, speed_pct: 25 });
    for (const c of pairLog(s.mock)) {
      expect(Number(c.args.left_deg)).toBeLessThan(0);
      expect(Number(c.args.right_deg)).toBeLessThan(0);
    }
    expect(s.mock.left).toBeCloseTo(-5 * DEG_PER_CM, 0);
    expect(d.reason).toBe("completed");
    expect(d.measured.distance_cm).toBeCloseTo(5, 0); // positive: the robot went forward
    expect(d.measured.left_deg).toBeLessThan(0); // raw encoder change, as the motors report it
    const back = await s.call("drive", { distance_cm: -5 });
    expect(Number(pairLog(s.mock).at(-1)!.args.left_deg)).toBeGreaterThan(0);
    expect(back.measured.distance_cm).toBeCloseTo(-5, 0);
    // a reversal between chunks is caught on this robot too (commanded negative, wheels went positive)
    const r = setup({ forward_sign: -1 });
    r.mock.reverseFromOp = 2;
    const bad = await r.call("drive", { distance_cm: 20, speed_pct: 25 });
    expect(bad).toMatchObject({ reason: "stalled", chunks: 2 });
    expect(bad.problem).toContain("reversed");
    expect(r.mock.log.at(-1)).toMatchObject({ command: "brake" });
  });
  test("measuring during a move never switches a sensor mode", async () => {
    const s = setup({ gyro: true });
    await s.call("drive", {
      distance_cm: 30,
      until: { device: "floor_color", channel: "reflected_pct", op: "lt", value: 1 },
    });
    await s.call("turn", { angle_deg: 90 });
    expect(s.mock.switchReads).toBe(0);
    expect(s.mock.modeSwitches).toBe(0);
  });
  test("no drivetrain → unsupported", async () => {
    const s = setup({ drivetrain: false });
    for (const [tool, args] of [
      ["drive", { distance_cm: 5 }],
      ["turn", { angle_deg: 5 }],
      ["arc", { radius_cm: 5, angle_deg: 5 }],
    ] as const) {
      const e = await fails(s.call(tool, args), "unsupported");
      expect(e.message).toContain("no drivetrain");
      expect(e.next).toEqual(["describe_robot", "command_device"]);
    }
    expect(s.mock.log.length).toBe(0);
    // the robot is complete without one: its motors are devices
    expect((await s.call("describe_robot")).drivetrain).toBeNull();
    const moved = await s.call("command_device", {
      device: "mock.arm",
      command: "run_degrees",
      args: { degrees: 90, speed_pct: 30 },
    });
    expect(moved.reason).toBe("completed");
  });
  test("a stalled motor ends the move with reason stalled", async () => {
    const s = setup();
    s.mock.stalled = true;
    expect((await s.call("drive", { distance_cm: 10 })).reason).toBe("stalled");
  });
  test("what the device would check after a stall is in the problem of a move on fine encoders too", async () => {
    const s = setup();
    s.mock.stalled = true;
    const run = s.mock.command.bind(s.mock);
    s.mock.command = async (...a) => ({ ...(await run(...a)), check: "Look at the wire." });
    expect((await s.call("drive", { distance_cm: 10 })).problem).toContain("Look at the wire.");
    const arm = { device: "mock.arm", command: "run_degrees", args: { degrees: 90, speed_pct: 30 } };
    expect((await s.call("command_device", arm)).problem).toContain("Look at the wire.");
  });
  test("max_command_ms ends a move with reason timeout", async () => {
    const s = setup({ limits: { max_command_ms: 1000 } });
    const d = await s.call("drive", { distance_cm: 90, speed_pct: 10 });
    expect(d.reason).toBe("timeout");
    expect(d.ms).toBeLessThanOrEqual(1000 + MAX_CHUNK_MS);
  });
  test("abort → preempted, with what was really driven", async () => {
    const s = setup();
    const ctl = new AbortController();
    const p = s.call("drive", { distance_cm: 80 }, ctl.signal);
    await s.clock.sleep(700);
    ctl.abort();
    const d = await p;
    expect(d.reason).toBe("preempted");
    expect(d.measured.distance_cm).toBeGreaterThan(1);
    expect(d.measured.distance_cm).toBeLessThan(80);
    const n = s.mock.log.length;
    await s.clock.sleep(1000);
    expect(s.mock.log.length).toBe(n);
  });
});

describe("command_device", () => {
  test("happy path on a non-moving device, by role", async () => {
    const s = setup();
    const d = await s.call("command_device", {
      device: "horn",
      command: "tone",
      args: { frequency_hz: 440, duration_ms: 200 },
      request_id: "x",
    });
    expect(d).toMatchObject({
      requested: { frequency_hz: 440, duration_ms: 200 },
      clamped: false,
      reason: "completed",
    });
    expect(s.mock.log[0]).toMatchObject({ device: "mock.speaker", command: "tone" });
    expect((await s.call("command_device", { device: "horn", command: "beep" })).reason).toBe("completed");
  });
  test("a command that does not move may block for its own declared time bound, past max_command_ms", async () => {
    // A speaker saying a text: moves false, bound in ms, answers when the speech ends.
    const clock = new FakeClock();
    const said: { ms: number; reason: string }[] = [];
    const talker: Provider = {
      id: "tts",
      backend: "sim",
      stop_worst_ms: 100,
      devices: async () => [
        {
          id: "tts.speaker",
          provider: "tts",
          kind: "speaker",
          roles: [],
          channels: [],
          description: "A speaker that talks.",
          commands: [
            {
              name: "speak",
              description: "Says the text; returns when the speech ends.",
              moves: false,
              bound: { kind: "ms", max: 15000 },
              params: {
                type: "object",
                properties: { text: { type: "string", maxLength: 200 }, lasts_ms: { type: "number" } },
                required: ["text"],
                additionalProperties: false,
              },
            },
          ],
        },
      ],
      read: async () => [],
      command: async (_device, _command, args, signal) => {
        const t0 = clock.now();
        await clock.sleep(args.lasts_ms as number, signal);
        const reason = signal.aborted ? "preempted" : "completed";
        said.push({ ms: clock.now() - t0, reason });
        return { requested: args, measured: { spoken: !signal.aborted }, clamped: false, reason, ms: clock.now() - t0 };
      },
      stop: async () => ({ motors_stopped: true }),
    };
    const rt = createRuntime({
      profile: { id: "r1", roles: {}, notes: [], limits: { ...LIMITS, max_command_ms: 3000 } },
      providers: [talker],
      clock,
    });
    const speak = async (lasts_ms: number, signal = new AbortController().signal) =>
      (
        await rt.call(
          "command_device",
          { device: "tts.speaker", command: "speak", args: { text: "hola", lasts_ms } },
          signal,
        )
      ).data as { reason: string; measured: { spoken: boolean } };
    // 12 s of speech with max_command_ms 3 s: not cut
    expect(await speak(12000)).toMatchObject({ reason: "completed", measured: { spoken: true } });
    // a device that never answers is still cut, at the declared bound
    expect(await speak(60000)).toMatchObject({ reason: "timeout", measured: { spoken: false } });
    expect(said).toEqual([
      { ms: 12000, reason: "completed" },
      { ms: 15000 + MAX_CHUNK_MS, reason: "preempted" },
    ]);
    // stop aborts it
    const pending = speak(12000);
    await clock.sleep(1000);
    await rt.stop();
    expect(await pending).toMatchObject({ reason: "preempted" });
    expect(said[2]).toEqual({ ms: 1000, reason: "preempted" });
  });
  test("args are clamped to the command bound and the profile limits, and it says so", async () => {
    const s = setup({ limits: { max_command_ms: 3000 } });
    const a = await s.call("command_device", {
      device: "horn",
      command: "tone",
      args: { frequency_hz: 440, duration_ms: 5000 },
    });
    expect(a).toMatchObject({
      requested: { duration_ms: 5000 },
      applied: { duration_ms: 2000 },
      clamped: true,
      reason: "clamped",
    });
    expect(s.mock.log[0]!.args.duration_ms).toBe(2000);
    const b = await s.call("command_device", {
      device: "mock.arm",
      command: "run_degrees",
      args: { degrees: -2000, speed_pct: 100 },
    });
    expect(b).toMatchObject({ applied: { degrees: -720, speed_pct: 80 }, clamped: true });
    expect(b.measured.degrees).toBe(-720);
    const c = await s.call("command_device", {
      device: "mock.arm",
      command: "run_time",
      args: { ms: 9000, speed_pct: 20 },
    });
    expect(c).toMatchObject({ applied: { ms: 3000 }, clamped: true });
  });
  test("every param listed in the bound is clamped, each on its own", async () => {
    const s = setup();
    const d = await s.call("command_device", {
      device: "mock.pair",
      command: "run_pair",
      args: { left_deg: 9000, right_deg: -4000, speed_pct: 100 },
    });
    expect(d).toMatchObject({
      applied: { left_deg: 3600, right_deg: -3600, speed_pct: 80 },
      clamped: true,
      reason: "clamped",
    });
    expect(s.mock.left).toBeCloseTo(3600, 0);
    expect(s.mock.right).toBeCloseTo(-3600, 0);
    expect(pairLog(s.mock).length).toBeGreaterThan(10); // chunked by the runtime, not by the provider
  });
  test("a driver that cuts a target at its time bound gets the rest in further operations", async () => {
    const s = setup();
    const d = await s.call("command_device", {
      device: "mock.arm",
      command: "run_to_position",
      args: { position_deg: 600, speed_pct: 20 },
    });
    expect(d).toMatchObject({ reason: "completed", clamped: false, measured: { degrees: 600 } });
    expect(s.mock.arm).toBeCloseTo(600, 5);
    expect(d.chunks).toBe(12); // 200 deg/s × 250 ms = 50 degrees per operation
    for (const c of s.mock.log) expect(c.ms).toBeLessThanOrEqual(MAX_CHUNK_MS);
    const slow = setup({ limits: { max_command_ms: 1000 } });
    const t = await slow.call("command_device", {
      device: "mock.arm",
      command: "run_to_position",
      args: { position_deg: 600, speed_pct: 20 },
    });
    expect(t.reason).toBe("timeout");
    expect(slow.mock.arm).toBeCloseTo(200, 5);
  });
  test("invalid args name the field and the range; unknown command lists valid ones", async () => {
    const s = setup();
    const e = await fails(
      s.call("command_device", { device: "horn", command: "tone", args: { frequency_hz: 5, duration_ms: 100 } }),
      "invalid_argument",
    );
    expect(e.message).toContain("args.frequency_hz must be >= 100 (minimum), got 5");
    expect(
      (
        await fails(
          s.call("command_device", { device: "horn", command: "tone", args: { frequency_hz: 440 } }),
          "invalid_argument",
        )
      ).message,
    ).toContain("args.duration_ms is required");
    expect(
      (await fails(s.call("command_device", { device: "horn", command: "sing" }), "unknown_command")).message,
    ).toContain("tone, beep");
    expect(
      (await fails(s.call("command_device", { device: "mock.gas", command: "x" }), "unknown_command")).message,
    ).toContain("read-only");
    expect(s.mock.log.length).toBe(0);
  });
  test("until stops a moving command early; it is rejected on commands that do not move", async () => {
    const s = setup();
    const d = await s.call("command_device", {
      device: "mock.arm",
      command: "run_degrees",
      args: { degrees: 600, speed_pct: 20 },
      until: { device: "mock.gas", channel: "ppm", op: "gt", value: 500 },
    });
    expect(d.reason).toBe("completed"); // condition never true: runs to the end
    s.mock.arm = 0;
    const t0 = s.clock.now();
    s.mock.values.set("mock.gas.ppm", () => (s.clock.now() - t0 >= 1000 ? 900 : 400));
    const e = await s.call("command_device", {
      device: "mock.arm",
      command: "run_degrees",
      args: { degrees: 600, speed_pct: 20 },
      until: { device: "mock.gas", channel: "ppm", op: "gt", value: 500 },
    });
    expect(e.reason).toBe("condition_met");
    expect(e.measured.degrees).toBeGreaterThanOrEqual(200);
    expect(e.measured.degrees).toBeLessThan(260);
    expect(e.ms).toBeLessThan(1000 + MAX_CHUNK_MS);
    await fails(
      s.call("command_device", {
        device: "horn",
        command: "beep",
        until: { device: "mock.gas", channel: "ppm", op: "gt", value: 1 },
      }),
      "invalid_argument",
    );
  });
  test("a single motor's link is timed on every call: slow brakes every operation, and coasting returns when the slow round trip is one in LINK_WINDOW", async () => {
    const s = setup({ latency_ms: 600, limits: { max_command_ms: 60000 } });
    const run = { device: "mock.arm", command: "run_degrees", args: { degrees: 300, speed_pct: 20 } };
    const armLog = () => s.mock.log.filter((x) => x.command === "run_degrees");
    expect((await s.call("command_device", run)).reason).toBe("completed");
    expect(armLog().every((c) => c.args.brake === true)).toBe(true);
    s.mock.latency = 0;
    for (let fast = 1; fast <= LINK_WINDOW - 1; fast++) {
      s.mock.log.length = 0;
      expect((await s.call("command_device", run)).reason).toBe("completed");
      // one timed read per call: the slow one is the 90th percentile until nine fast ones stand next to it
      expect(armLog().some((c) => c.args.brake === false)).toBe(fast === LINK_WINDOW - 1);
    }
  });
  test("abort → preempted", async () => {
    const s = setup();
    const ctl = new AbortController();
    const p = s.call(
      "command_device",
      { device: "mock.arm", command: "run_time", args: { ms: 5000, speed_pct: 50 } },
      ctl.signal,
    );
    await s.clock.sleep(1000);
    ctl.abort();
    expect(await p).toMatchObject({ reason: "preempted", ms: 1000 });
  });
});

describe("stop and reset_fault", () => {
  test("stop aborts what is running, stops every provider and reports verification", async () => {
    const s = setup();
    const p = s.call("drive", { distance_cm: 80 });
    await s.clock.sleep(500);
    expect(await s.rt.stop()).toEqual({ motors_stopped: true });
    expect((await p).reason).toBe("preempted");
    expect(s.mock.stops).toBe(1);
    s.mock.stopVerified = false;
    expect(await s.rt.stop()).toEqual({ motors_stopped: false });
  });
  test("a provider whose stop throws means not stopped, never an exception", async () => {
    const s = setup();
    s.mock.stop = async (): Promise<{ motors_stopped: boolean }> => {
      throw new Error("usb gone");
    };
    expect(await s.rt.stop()).toEqual({ motors_stopped: false });
  });
  test("stop is bounded by each provider's stop_worst_ms; a slower stop is not verified", async () => {
    const s = setup();
    expect(s.rt.stop_worst_ms).toBe(150); // slowest provider (100) + runtime overhead
    s.mock.stopDelayMs = 60;
    expect(await s.rt.stop()).toEqual({ motors_stopped: true });
    s.mock.stopDelayMs = 5000;
    const t0 = s.clock.now();
    expect(await s.rt.stop()).toEqual({ motors_stopped: false });
    expect(s.clock.now() - t0).toBe(100);
  });
  test("reset_fault verifies the stop", async () => {
    const s = setup();
    expect(await s.call("reset_fault", { request_id: "r" })).toEqual({ activity: "idle" });
    s.mock.stopVerified = false;
    await fails(s.call("reset_fault", {}), "stop_unverified");
  });
});

describe("programs", () => {
  const drive = (distance_cm: number, extra: object = {}) => ({
    call: { tool: "drive", args: { distance_cm, ...extra } },
  });
  test("runs node by node and returns per-step results", async () => {
    const s = setup();
    const body = {
      seq: [
        drive(5),
        { repeat: { times: 2, body: { call: { tool: "turn", args: { angle_deg: 10 } } } } },
        {
          if: {
            cond: { device: "floor_color", channel: "color", op: "eq", value: 6 },
            then: { call: { tool: "command_device", args: { device: "horn", command: "beep" } } },
            else: { fail: "not white" },
          },
        },
        { wait_ms: 100 },
        {
          call: {
            tool: "wait_until",
            args: { condition: { device: "mock.gas", channel: "ppm", op: "gt", value: 1 }, timeout_ms: 500 },
          },
        },
      ],
    };
    const r = await s.call("run_program", { body });
    expect(r.outcome).toBe("succeeded");
    expect(r.steps.map((x: any) => [x.path, x.tool, x.ok, x.reason])).toEqual([
      ["body.seq[0]", "drive", true, "completed"],
      ["body.seq[1].repeat[0]", "turn", true, "completed"],
      ["body.seq[1].repeat[1]", "turn", true, "completed"],
      ["body.seq[2].if.then", "command_device", true, "completed"],
      ["body.seq[3]", "wait_ms", true, "completed"],
      ["body.seq[4]", "wait_until", true, "condition_met"],
    ]);
    expect(r.steps[3].ms).toBe(0);
    expect(r.steps[4].ms).toBe(100);
    expect(Math.abs(r.ms - r.steps.reduce((a: number, x: any) => a + x.ms, 0))).toBeLessThan(r.steps.length);
  });
  test("while loops until its condition is false or max_iterations", async () => {
    const s = setup();
    const body = {
      while: {
        cond: { device: "mock.pair", channel: "left_deg", op: "lt", value: 150 },
        max_iterations: 20,
        body: drive(2),
      },
    };
    const r = await s.call("run_program", { body });
    expect(r.outcome).toBe("succeeded");
    expect(r.steps.length).toBe(Math.ceil(150 / (2 * DEG_PER_CM)));
    const capped = await setup().call("run_program", {
      body: {
        while: {
          cond: { device: "mock.gas", channel: "ppm", op: "gt", value: 1 },
          max_iterations: 3,
          body: { wait_ms: 10 },
        },
      },
    });
    expect(capped.steps.length).toBe(3);
  });
  test("fail, succeed and the success condition decide the outcome", async () => {
    const s = setup();
    expect(await s.call("run_program", { body: { seq: [{ fail: "nope" }, drive(5)] } })).toMatchObject({
      outcome: "failed",
      reason: "nope",
      steps: [],
    });
    expect(await s.call("run_program", { body: { seq: [{ succeed: "early" }, drive(5)] } })).toMatchObject({
      outcome: "succeeded",
      reason: "early",
      steps: [],
    });
    const success = { device: "mock.gas", channel: "ppm", op: "gt", value: 1000 };
    expect((await s.call("run_program", { body: drive(2), success })).outcome).toBe("failed");
    s.mock.values.set("mock.gas.ppm", 2000);
    expect((await s.call("run_program", { body: drive(2), success })).outcome).toBe("succeeded");
  });
  test("a failing step ends the program with the step's error", async () => {
    const s = setup();
    s.mock.stalled = true;
    const r = await s.call("run_program", { body: { seq: [drive(5), drive(5)] } });
    expect(r.outcome).toBe("failed");
    expect(r.steps).toMatchObject([{ path: "body.seq[0]", tool: "drive", ok: false, reason: "stalled" }]);
    const t = setup();
    t.mock.command = async () => {
      throw new RuntimeError("timeout", "brick did not answer", true);
    };
    const r2 = await t.call("run_program", { body: drive(5) });
    expect(r2.steps[0]).toMatchObject({ ok: false, error: { code: "timeout", message: "brick did not answer" } });
    expect(r2.outcome).toBe("failed");
  });
  test("caps: nodes, repeat, while, wait_ms, tools; nothing runs when validation fails", async () => {
    const s = setup();
    const bad = async (body: unknown, text: string) =>
      expect((await fails(s.call("run_program", { body }), "invalid_argument")).message).toContain(text);
    await bad({ repeat: { times: 51, body: drive(1) } }, "1..50");
    await bad(
      {
        while: {
          cond: { device: "mock.gas", channel: "ppm", op: "gt", value: 1 },
          max_iterations: 201,
          body: drive(1),
        },
      },
      "1..200",
    );
    await bad({ wait_ms: 10001 }, "0..10000");
    await bad({ seq: Array.from({ length: 500 }, () => ({ wait_ms: 1 })) }, "more than 500 nodes");
    await bad({ call: { tool: "read_all", args: {} } }, "drive, turn, arc, command_device, wait_until");
    await bad({ jump: 1 }, 'unknown node "jump"');
    await bad({ seq: [drive(5), { call: { tool: "drive", args: { distance_cm: "x" } } }] }, "body.seq[1]");
    await bad(undefined, "node must be an object");
    expect(
      (
        await fails(
          s.call("run_program", {
            body: { seq: [drive(5), { call: { tool: "command_device", args: { device: "ghost", command: "x" } } }] },
          }),
          "unknown_device",
        )
      ).message,
    ).toContain("mock.pair");
    await fails(
      s.call("run_program", {
        body: { if: { cond: { device: "ghost", channel: "x", op: "changed" }, then: drive(1) } },
      }),
      "unknown_device",
    );
    expect(s.mock.log.length).toBe(0);
    expect(
      (await s.call("run_program", { body: { seq: Array.from({ length: 499 }, () => ({ wait_ms: 1 })) } })).outcome,
    ).toBe("succeeded");
  });
  test("abort → outcome aborted; max_program_ms → outcome timeout", async () => {
    const s = setup();
    const ctl = new AbortController();
    const p = s.call("run_program", { body: { repeat: { times: 50, body: drive(50) } } }, ctl.signal);
    await s.clock.sleep(1500);
    ctl.abort();
    const r = await p;
    expect(r.outcome).toBe("aborted");
    expect(r.steps.at(-1)).toMatchObject({ ok: false, reason: "preempted" });
    const t = setup({ limits: { max_program_ms: 2000 } });
    const r2 = await t.call("run_program", { body: { repeat: { times: 50, body: { wait_ms: 900 } } } });
    expect(r2).toMatchObject({ outcome: "timeout", ms: 2000 });
    expect(r2.steps.length).toBe(3);
    const viaStop = setup();
    const p3 = viaStop.call("run_program", { body: { repeat: { times: 50, body: drive(50) } } });
    await viaStop.clock.sleep(800);
    await viaStop.rt.stop();
    expect((await p3).outcome).toBe("aborted");
  });
});

describe("errors", () => {
  test("a provider crash surfaces as internal with a trace id, never as data", async () => {
    const s = setup();
    s.mock.failRead = "mock.gas";
    const e = await fails(s.call("read_device", { device: "mock.gas" }), "internal");
    expect(e.message).toMatch(/trace_id [a-z0-9]+/);
  });
  test("limits come from the profile and are handed to provider factories", async () => {
    const clock = new FakeClock();
    let seen: Limits | undefined;
    const rt = createRuntime({
      profile: setup().profile,
      clock,
      providers: [
        (limits) => {
          seen = limits;
          return new MockProvider({ clock });
        },
      ],
    });
    await rt.ready();
    expect(seen).toEqual(LIMITS);
    expect(rt.devices().length).toBe(6);
  });
  test("a broken setup fails loud", async () => {
    const clock = new FakeClock();
    const base = setup().profile;
    expect(() => createRuntime({ profile: base, providers: [], clock })).toThrow(RuntimeError);
    expect(() =>
      createRuntime({
        profile: { ...base, drivetrain: { ...base.drivetrain!, max_drive_cm: 0 } },
        providers: [new MockProvider({ clock })],
        clock,
      }),
    ).toThrow(/drivetrain\.max_drive_cm/);
    expect(() =>
      createRuntime({
        profile: { ...base, limits: { ...LIMITS, max_command_ms: 0 } },
        providers: [new MockProvider({ clock })],
        clock,
      }),
    ).toThrow(/limits\.max_command_ms/);
    // a robot without a drivetrain declares no drive limits
    const { drivetrain: _none, ...still } = base;
    expect(() => createRuntime({ profile: still, providers: [new MockProvider({ clock })], clock })).not.toThrow();
    const twins: Provider[] = [new MockProvider({ clock, id: "a" }), new MockProvider({ clock, id: "a" })];
    expect(() => createRuntime({ profile: base, providers: twins, clock })).toThrow(/duplicate provider/);
  });
});

describe("what a result says about clamping", () => {
  test("a cut speed leaves the reason completed: clamped is true and clamps names the argument", async () => {
    const s = setup();
    const d = await s.call("drive", { distance_cm: 10, speed_pct: 100 });
    expect(d).toMatchObject({
      applied: { distance_cm: 10, speed_pct: 80 },
      clamped: true,
      clamps: [{ arg: "speed_pct", requested: 100, applied: 80, target: false }],
      reason: "completed",
    });
    expect(d.measured.distance_cm).toBeCloseTo(10, 0);
    for (const [tool, args] of [
      ["turn", { angle_deg: 45, speed_pct: 100 }],
      ["arc", { radius_cm: 20, angle_deg: 30, speed_pct: 100 }],
    ] as const)
      expect(await s.call(tool, args)).toMatchObject({ clamped: true, reason: "completed" });
    const arm = await s.call("command_device", {
      device: "mock.arm",
      command: "run_degrees",
      args: { degrees: 90, speed_pct: 100 },
    });
    expect(arm).toMatchObject({
      clamped: true,
      clamps: [{ arg: "speed_pct", target: false }],
      reason: "completed",
      measured: { degrees: 90 },
    });
  });
  test("a speed argument of any name is cut to its schema's bounds, and only a bound that limits a magnitude cuts", async () => {
    // the runtime knows no argument by name: the provider wrote the robot's limit into the schema
    const fan: DeviceSpec = {
      id: "mock.fan",
      provider: "mock",
      kind: "dc_motor",
      roles: [],
      description: "A motor driven by duty cycle.",
      channels: [],
      commands: [
        {
          name: "spin",
          description: "Applies a duty cycle.",
          moves: true,
          bound: { kind: "instant", max: 0 },
          params: {
            type: "object",
            properties: {
              duty: { type: "number", minimum: -60, maximum: 60 },
              hz: { type: "number", minimum: 50, maximum: 500 },
            },
            required: ["duty"],
            additionalProperties: false,
          },
        },
      ],
    };
    const s = setup({ extra: [fan] });
    const sent: Record<string, unknown>[] = [];
    s.mock.command = async (_device, _command, args) => {
      sent.push(args);
      return { requested: args, measured: {}, clamped: false, reason: "completed", ms: 1 };
    };
    for (const [duty, applied] of [
      [100, 60],
      [-100, -60],
    ]) {
      const d = await s.call("command_device", { device: "mock.fan", command: "spin", args: { duty } });
      expect(d).toMatchObject({
        applied: { duty: applied },
        clamped: true,
        clamps: [{ arg: "duty", requested: duty, applied, target: false }],
        reason: "completed",
      });
      expect(sent.at(-1)).toEqual({ duty: applied });
    }
    expect(
      (await s.call("command_device", { device: "mock.fan", command: "spin", args: { duty: 10, hz: 900 } })).clamps,
    ).toEqual([{ arg: "hz", requested: 900, applied: 500, target: false }]);
    // a value between 0 and a bound that excludes it is no cut: the schema refuses it and nothing is sent
    const e = await fails(
      s.call("command_device", { device: "mock.fan", command: "spin", args: { duty: 10, hz: 5 } }),
      "invalid_argument",
    );
    expect(e.message).toContain("args.hz must be >= 50 (minimum), got 5");
    expect(sent).toHaveLength(3);
  });
  test("a cut target that was reached ends with reason clamped, and clamps marks it as the target", async () => {
    const s = setup();
    const d = await s.call("drive", { distance_cm: 500, speed_pct: 100 });
    expect(d.reason).toBe("clamped");
    expect(d.clamps).toEqual([
      { arg: "distance_cm", requested: 500, applied: 100, target: true },
      { arg: "speed_pct", requested: 100, applied: 80, target: false },
    ]);
    expect(await s.call("turn", { angle_deg: 720 })).toMatchObject({
      reason: "clamped",
      clamps: [{ arg: "angle_deg", requested: 720, applied: 360, target: true }],
    });
  });
  test("a move nothing was cut in has no clamps", async () => {
    const d = await setup().call("drive", { distance_cm: 10 });
    expect(d).toMatchObject({ clamped: false, reason: "completed" });
    expect(d.clamps).toBeUndefined();
  });
  test("a device that cut a value of its own is a completed command with clamped true", async () => {
    const s = setup();
    s.mock.command = async (_device, _command, args) => ({
      requested: args,
      measured: { frequency_hz: 10000 },
      clamped: true,
      reason: "clamped",
      ms: 1,
    });
    const tone = await s.call("command_device", {
      device: "horn",
      command: "tone",
      args: { frequency_hz: 10000, duration_ms: 100 },
    });
    expect(tone).toMatchObject({ clamped: true, reason: "completed", measured: { frequency_hz: 10000 } });
    expect(tone.clamps).toBeUndefined();
  });
});

describe("a condition is checked before anything is sent", () => {
  const NOISY: DeviceSpec = {
    id: "mock.sonar",
    provider: "mock",
    kind: "ultrasonic",
    roles: [],
    description: "A distance sensor whose readings jitter.",
    commands: [],
    channels: [
      { name: "cm", type: "number", unit: "cm", range: [3, 255], noise: 2, description: "Distance." },
      { name: "echo", type: "vector", length: 2, noise: 5, description: "Two raw echoes." },
    ],
  };
  test("a channel that is not active: nothing moves, the message says why, and the fix leads next", async () => {
    const s = setup();
    const cond = { device: "mock.color", channel: "ambient_pct", op: "lt", value: 5 };
    for (const call of [
      s.call("drive", { distance_cm: 10, until: cond }),
      s.call("wait_until", { condition: cond, timeout_ms: 100 }),
      s.call("run_program", { body: { call: { tool: "turn", args: { angle_deg: 10, until: cond } } } }),
    ]) {
      const e = await fails(call, "invalid_argument");
      expect(e.message).toContain("nothing was sent and nothing moved");
      expect(e.message).toContain("mock.color.ambient_pct is not active");
      expect(e.message).toContain('mode group "light" (active: reflected_pct)');
      expect(e.message).toContain('read_device with device "mock.color" and channels ["ambient_pct"]');
      expect(e.message).not.toContain("braked");
      expect(e.next).toEqual(["read_device"]);
      expect(e.measured).toBeUndefined();
    }
    expect(s.mock.log.length).toBe(0);
    expect(s.mock.switchReads).toBe(0);
  });
  test("a channel the device reports inactive at the first poll: the move sends nothing and says so", async () => {
    const s = setup();
    const read = s.mock.read.bind(s.mock);
    s.mock.read = async (device, channels, opts) =>
      device === "mock.gas"
        ? [{ device, channel: "ppm", value: null, ts: s.clock.now(), error: "mode_switch_required" }]
        : read(device, channels, opts);
    const e = await fails(
      s.call("drive", { distance_cm: 10, until: { device: "mock.gas", channel: "ppm", op: "gt", value: 1000 } }),
      "invalid_argument",
    );
    expect(e.message).toContain("mock.gas.ppm is not active");
    expect(e.message).toContain("Nothing was sent: the robot did not move.");
    expect(e.message).not.toContain("braked");
    expect(e.next).toEqual(["read_device"]);
    expect(e.moved).toBe(false);
    expect(s.mock.log.length).toBe(0);
  });
  test("sampling a channel that is not active names read_device as the fix", async () => {
    const s = setup();
    const e = await fails(
      s.call("sample_device", { device: "mock.color", channel: "ambient_pct", duration_ms: 100 }),
      "invalid_argument",
    );
    expect(e.message).toContain('read_device with device "mock.color" and channels ["ambient_pct"]');
    expect(e.next).toEqual(["read_device"]);
    expect(s.mock.switchReads).toBe(0);
  });
  test("a comparison the channel's range can never make true is refused, naming the range", async () => {
    const s = setup({ extra: [NOISY] });
    const leaf = (op: string, value: number) => ({ device: "mock.sonar", channel: "cm", op, value });
    for (const never of [
      leaf("lt", 2),
      leaf("lt", 3),
      leaf("lte", 2.9),
      leaf("gt", 255),
      leaf("gte", 256),
      leaf("eq", 1),
    ]) {
      const e = await fails(s.call("drive", { distance_cm: 10, until: never }), "invalid_argument");
      expect(e.message).toContain("can never be true");
      expect(e.message).toContain("[3, 255] cm");
      expect(e.message).toContain("nothing moved");
    }
    await fails(s.call("wait_until", { condition: leaf("lt", 2), timeout_ms: 100 }), "invalid_argument");
    await fails(s.call("turn", { angle_deg: 10, until: { not: leaf("lt", 2) } }), "invalid_argument");
    const body = { while: { cond: leaf("gt", 300), max_iterations: 3, body: { wait_ms: 1 } } };
    await fails(s.call("run_program", { body }), "invalid_argument");
    expect(s.mock.log.length).toBe(0);
    // the ends of the range can be reached
    s.mock.values.set("mock.sonar.cm", 40);
    for (const can of [leaf("lte", 3), leaf("gte", 255), leaf("eq", 255), leaf("lt", 3.1), leaf("neq", 999)])
      expect((await s.call("wait_until", { condition: can, timeout_ms: 50 })).reason).toMatch(/condition_met|timeout/);
  });
  test("changed on a channel with noise: jitter and one outlier are no change, a lasting difference is", async () => {
    const s = setup({ extra: [NOISY] });
    const changed = { device: "mock.sonar", channel: "cm", op: "changed" };
    let n = 0;
    s.mock.values.set("mock.sonar.cm", () => 40 + (n++ % 2 ? 1.9 : -0.1)); // inside the noise of 2 around the first value
    expect(await s.call("wait_until", { condition: changed, timeout_ms: 1000 })).toMatchObject({ met: false });
    // every third reading is far out, never two in a row
    n = 0;
    s.mock.values.set("mock.sonar.cm", () => (n++ % 3 === 2 ? 90 : 40));
    expect(await s.call("wait_until", { condition: changed, timeout_ms: 1000 })).toMatchObject({ met: false });
    // a wall 10 cm closer from 200 ms on: met at the second poll that shows it
    const t0 = s.clock.now();
    s.mock.values.set("mock.sonar.cm", () => (s.clock.now() - t0 >= 200 ? 30 : 40));
    expect(await s.call("wait_until", { condition: changed, timeout_ms: 1000, poll_hz: 20 })).toMatchObject({
      met: true,
      ms: 250,
    });
    // each component of a numeric vector has the channel's noise
    const echo = { device: "mock.sonar", channel: "echo", op: "changed" };
    n = 0;
    s.mock.values.set("mock.sonar.echo", () => [100 + (n++ % 2 ? 4 : 0), 200]);
    expect((await s.call("wait_until", { condition: echo, timeout_ms: 500 })).met).toBe(false);
    const t1 = s.clock.now();
    s.mock.values.set("mock.sonar.echo", () => [100, s.clock.now() - t1 >= 100 ? 220 : 200]);
    expect((await s.call("wait_until", { condition: echo, timeout_ms: 500 })).met).toBe(true);
  });
  test("changed on a channel without noise holds at the first difference", async () => {
    const s = setup();
    const t0 = s.clock.now();
    s.mock.values.set("mock.gas.ppm", () => (s.clock.now() - t0 >= 100 ? 413 : 412));
    const w = await s.call("wait_until", {
      condition: { device: "mock.gas", channel: "ppm", op: "changed" },
      timeout_ms: 1000,
    });
    expect(w).toMatchObject({ met: true, ms: 100 });
  });
  test("two outliers with an undecided poll between them are not two polls in a row", async () => {
    const s = setup({ extra: [NOISY] });
    // far out on every odd poll, back at the first value on every even one, where the other channel has no value
    let polls = 0; // the condition's first comparison is read first in every poll
    s.mock.values.set("mock.sonar.cm", () => (polls++ % 2 ? 90 : 40));
    s.mock.values.set("mock.gas.ppm", () => ((polls - 1) % 2 === 0 && polls > 1 ? null : 412));
    const condition = {
      all: [
        { device: "mock.sonar", channel: "cm", op: "changed" },
        { device: "mock.gas", channel: "ppm", op: "gt", value: 0 },
      ],
    };
    expect(await s.call("wait_until", { condition, timeout_ms: 400, poll_hz: 20 })).toMatchObject({ met: false });
  });
});

describe("the smallest move of a drivetrain", () => {
  test("a nonzero target under one wheel degree is done with nothing sent, and a note names the minimum", async () => {
    const s = setup();
    const turn = (await s.call("turn", { angle_deg: 0.3 })) as { note: string };
    expect(turn).toMatchObject({
      requested: { angle_deg: 0.3 },
      applied: { angle_deg: 0 },
      measured: { distance_cm: 0, heading_change_deg: 0 },
      clamped: false,
      reason: "completed",
      chunks: 0,
    });
    expect(turn.note).toContain("angle_deg 0.3 is below the smallest move of this drivetrain, 0.47 deg");
    expect(turn.note).toContain("nothing was sent and nothing moved");
    expect(await s.call("turn", { angle_deg: -0.3 })).toMatchObject({ reason: "completed", chunks: 0 });
    const drive = (await s.call("drive", { distance_cm: 0.04 })) as { note: string };
    expect(drive).toMatchObject({ reason: "completed", applied: { distance_cm: 0 }, chunks: 0 });
    expect(drive.note).toContain("0.05 cm");
    const arc = (await s.call("arc", { radius_cm: 20, angle_deg: 0.1 })) as { note: string };
    expect(arc).toMatchObject({ reason: "completed", applied: { angle_deg: 0 }, chunks: 0 });
    expect(arc.note).toContain("0.11 deg");
    const program = (await s.call("run_program", {
      body: { seq: [{ call: { tool: "turn", args: { angle_deg: 0.3 } } }, { succeed: "went on" }] },
    })) as { steps: { note?: string }[] };
    expect(program).toMatchObject({
      outcome: "succeeded",
      steps: [{ tool: "turn", ok: true, reason: "completed", measured: { heading_change_deg: 0 } }],
    });
    expect(program.steps[0]!.note).toContain("0.47 deg");
    expect(pairLog(s.mock).length).toBe(0);
  });
  test("a target under the smallest move still has its until checked, and nothing is sent", async () => {
    const s = setup();
    const until = { device: "no.such", channel: "x", op: "eq", value: 1 };
    await fails(s.call("turn", { angle_deg: 0.3, until }), "unknown_device");
    expect(pairLog(s.mock).length).toBe(0);
  });
  test("the minimum itself moves, and a target of 0 is no motion", async () => {
    const s = setup();
    expect(await s.call("turn", { angle_deg: 0.47 })).toMatchObject({ reason: "completed" });
    expect(pairLog(s.mock).length).toBeGreaterThan(0);
    s.mock.log.length = 0;
    const still = await s.call("drive", { distance_cm: 0 });
    expect(still).toMatchObject({ reason: "completed", chunks: 0, measured: { distance_cm: 0 } });
    expect(still).not.toHaveProperty("note");
    expect(s.mock.log.length).toBe(0);
  });
});

describe("what a call tells the process's log", () => {
  const raw = (s: ReturnType<typeof setup>, tool: RobotTool, args: Record<string, unknown>) =>
    s.rt.call(tool, args, new AbortController().signal);
  test("moved is true only when a moving operation was sent", async () => {
    const s = setup();
    expect((await raw(s, "drive", { distance_cm: 5 })).moved).toBe(true);
    expect((await raw(s, "drive", { distance_cm: 0 })).moved).toBe(false);
    expect((await raw(s, "read_all", {})).moved).toBeUndefined();
    expect((await raw(s, "run_program", { body: { wait_ms: 5 } })).moved).toBe(false);
    const body = { call: { tool: "drive", args: { distance_cm: 5 } } };
    expect((await raw(s, "run_program", { body })).moved).toBe(true);
    const tone = { device: "horn", command: "tone", args: { frequency_hz: 440, duration_ms: 10 } };
    expect((await raw(s, "command_device", tone)).moved).toBeUndefined();
    // under the smallest move: done, with nothing sent
    expect((await raw(s, "turn", { angle_deg: 0.3 })).moved).toBe(false);
    // refused with nothing sent
    const until = { device: "no.such", channel: "x", op: "eq", value: 1 };
    expect((await fails(raw(s, "turn", { angle_deg: 20, until }), "unknown_device")).moved).not.toBe(true);
  });
  test("an unexpected failure is internal, with a trace id in its message, its cause, and whether it had moved", async () => {
    const s = setup();
    const command = s.mock.command.bind(s.mock);
    let ops = 0;
    s.mock.command = async (device, name, args, signal) => {
      if (name === "run_pair" && ++ops === 2) throw new TypeError("boom in the driver");
      return command(device, name, args, signal);
    };
    const e = await fails(raw(s, "drive", { distance_cm: 30 }), "internal");
    expect(e.trace_id).toMatch(/^[a-z0-9]{8}$/);
    expect(e.message).toContain(`(trace_id ${e.trace_id})`);
    expect(e.message).toContain("boom in the driver");
    expect((e.cause as Error).stack).toContain("boom in the driver");
    expect(e.moved).toBe(true);
  });
  test("a program step that failed unexpectedly carries the trace id, and the result hands the failure to the log", async () => {
    const s = setup();
    s.mock.command = async () => {
      throw new TypeError("boom in a step");
    };
    const r = await raw(s, "run_program", { body: { call: { tool: "drive", args: { distance_cm: 5 } } } });
    const step = (r.data as { steps: { ok: boolean; error: { code: string; message: string; trace_id: string } }[] })
      .steps[0]!;
    expect(step).toMatchObject({ ok: false, error: { code: "internal" } });
    expect(step.error.message).toContain(`(trace_id ${step.error.trace_id})`);
    expect(r.internal).toMatchObject([{ trace_id: step.error.trace_id }]);
    expect(r.internal![0]!.stack).toContain("boom in a step");
  });
});

describe("a program's steps say what each call did", () => {
  test("a step carries the reason and the measured values of its call, and clamped when an argument was cut", async () => {
    const s = setup();
    const r = await s.call("run_program", {
      body: {
        seq: [
          { call: { tool: "drive", args: { distance_cm: 10, speed_pct: 100 } } },
          { call: { tool: "turn", args: { angle_deg: 90 } } },
          { wait_ms: 5 },
          {
            call: {
              tool: "command_device",
              args: { device: "mock.arm", command: "run_degrees", args: { degrees: 45, speed_pct: 20 } },
            },
          },
        ],
      },
    });
    expect(r.outcome).toBe("succeeded");
    expect(r.steps[0]).toMatchObject({ tool: "drive", ok: true, reason: "completed", clamped: true });
    expect(r.steps[0].measured.distance_cm).toBeCloseTo(10, 0);
    expect(Object.keys(r.steps[0].measured)).toEqual([
      "distance_cm",
      "heading_change_deg",
      "source",
      "left_deg",
      "right_deg",
    ]);
    expect(r.steps[1].measured.heading_change_deg).toBeCloseTo(90, 0);
    expect(r.steps[1].clamped).toBeUndefined();
    expect(r.steps[2]).toEqual({ path: "body.seq[2]", tool: "wait_ms", ok: true, reason: "completed", ms: 5 });
    expect(r.steps[3]).toMatchObject({ tool: "command_device", reason: "completed", measured: { degrees: 45 } });
  });
  test("a step that ended early carries how far it got", async () => {
    const s = setup();
    s.mock.stalled = true;
    const r = await s.call("run_program", { body: { call: { tool: "drive", args: { distance_cm: 5 } } } });
    expect(r.steps[0]).toMatchObject({ ok: false, reason: "stalled", measured: { distance_cm: 0 } });
  });
});
