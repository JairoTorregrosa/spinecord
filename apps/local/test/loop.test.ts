// Loops on the twin (CONTRACT §1, §5a, §6): the host executor over the simulated brick through the real EV3 provider,
// the `looping` activity, the attention window, the backstop, cancellation and the call log. Everything runs
// in-process on one virtual clock, so a loaded machine slows a test without changing what the robot does.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { validateSchema } from "../../../packages/protocol/schema";
import type { LoopSpec } from "../../../packages/protocol/types";
import { FakeClock } from "../../../packages/runtime/clock";
import { createRuntime } from "../../../packages/runtime/runtime";
import type { DeviceSpec, LoopEnd, LoopEvent, Provider, RobotProfile } from "../../../packages/protocol/types";
import { LocalRobot } from "../src/robot";
import { EXAMPLE, REPO, loadConfig } from "../src/config";
import { callLine } from "../src/mcp";
import { buildFleet } from "../src/sources";
import { brickOf, twinRuntime } from "./twin";
import { PageHub } from "../../../packages/page-hub/hub";
import type { ServerToPage } from "../../../packages/protocol/types";
import { FAKE_DEVICES, FAKE_IMU } from "./pages";
import { TOOL, callTool } from "../src/tools";
import { ARM } from "./arm";

/** The specs of docs/loops.md, as printed there. */
const [, C2, , C4, C5] = [
  ...readFileSync(join(REPO, "docs", "loops.md"), "utf8").matchAll(/```json\r?\n([\s\S]*?)```/g),
].map((m) => JSON.parse(m[1]!) as LoopSpec) as [LoopSpec, LoopSpec, LoopSpec, LoopSpec, LoopSpec];
const LINE_OVAL = join(REPO, "packages", "sim-world", "examples", "line-oval.json");

async function twin(argv: string[]) {
  const clock = new FakeClock();
  const logs: Record<string, unknown>[] = [];
  const fleet = await buildFleet(loadConfig(argv), { log: (ev, f) => void logs.push({ ev, ...f }), clock });
  const robot = fleet.robots[0]!;
  const brick = brickOf(fleet, robot.id);
  /** One call; its envelope must match the output schema the server lists for the tool. */
  const call = async (name: string, args: Record<string, unknown> = {}, cancel?: AbortSignal) => {
    const out = await callTool(fleet.robots, name, { robot_id: robot.id, ...args }, cancel);
    expect(validateSchema(TOOL.get(name)!.output, out.envelope, name)).toEqual([]);
    return out;
  };
  const tool = async (name: string, args: Record<string, unknown> = {}) => (await call(name, args)).envelope as any;
  const read = async (device: string, channel: string) =>
    (await tool("read_device", { device, channels: [channel] })).data.readings[0].value as number;
  const loopEnds = () => logs.filter((l) => l.ev === "loop_end");
  return { clock, fleet, robot, brick, call, tool, read, logs, loopEnds };
}
type Twin = Awaited<ReturnType<typeof twin>>;
const arm = () => twin(["--twin", ARM]);
const base = (world = LINE_OVAL) => twin(["--twin", EXAMPLE.robot, "--world", world]);
/** supervise_loop with wait_ms until the loop has ended. */
async function superviseToEnd(t: Twin, every_ms = 5000) {
  for (;;) {
    const r = await t.tool("supervise_loop", { wait_ms: every_ms });
    if (r.data.state === "ended") return r;
  }
}

describe("C2 on the twin: following the line of line-oval.json", () => {
  test("a model starts C2 as printed, supervises it with wait_ms, and the robot follows the line for a lap", async () => {
    const t = await base();
    try {
      // the oval's length, from the world file
      const line = (JSON.parse(readFileSync(LINE_OVAL, "utf8")).lines[0].points as [number, number][]).map(
        ([x, y]) => ({ x, y }),
      );
      const lap = line.reduce(
        (sum, p, i) => sum + Math.hypot(line[(i + 1) % line.length]!.x - p.x, line[(i + 1) % line.length]!.y - p.y),
        0,
      );
      const started = await t.tool("run_loop", { ...C2 });
      expect(started).toMatchObject({
        ok: true,
        robot: { activity: "looping" },
        data: { state: "running", runs_on: "host", rate_hz: 50, ticks: 20, overruns: 0 },
        next: ["supervise_loop", "stop"],
      });
      // the touch sensor updates at 20 Hz: the plan says so
      expect(started.data.notes.join(" ")).toContain("signal bumper");
      // the distance from the axle to the line, densely, while the loop runs (reads run while looping)
      let worst = 0;
      let travel = 0;
      let watching = true;
      const watch = (async () => {
        while (watching) {
          worst = Math.max(worst, await t.read("sim.world", "line_distance_cm"));
          travel = await t.read("sim.world", "line_travel_cm");
          if (travel > lap) break;
          await t.clock.sleep(50);
        }
      })();
      const reports: any[] = [];
      try {
        while (travel <= lap) {
          const r = await t.tool("supervise_loop", { wait_ms: 2000 });
          reports.push(r.data);
          expect(r.data.state).toBe("running");
        }
      } finally {
        watching = false;
      }
      await watch;
      expect(travel).toBeGreaterThan(lap);
      expect(worst).toBeLessThan(4);
      expect(reports.every((r) => r.overruns === 0)).toBe(true);
      const stopped = await t.tool("stop");
      expect(stopped).toMatchObject({ ok: true, data: { motors_stopped: true, activity: "idle" } });
      const end = await t.tool("supervise_loop");
      expect(end.data).toMatchObject({ state: "ended", reason: "preempted", remaining_ms: 0 });
    } finally {
      await t.fleet.shutdown();
    }
  }, 60_000);
});

describe("C4 on the twin: holding a free motor at an angle", () => {
  test("it holds its target after a step disturbance, and moves to a new target over a ramp", async () => {
    const t = await arm();
    try {
      const started = await t.tool("run_loop", { ...C4, attention_ms: 120000 });
      expect(started).toMatchObject({ ok: true, data: { state: "running", rate_hz: 50 } });
      // C4 asks for ±60 %; the arm's motors take ±40 (max_speed_pct): planning cut the limit to the command's range
      await t.tool("supervise_loop", { wait_ms: 3000 });
      const held = await t.read("ev3.A", "position_deg");
      expect(Math.abs(held - 45)).toBeLessThanOrEqual(1);
      // a hand turns the shaft 30° away: the loop brings it back
      t.brick.turnShaft("A", 30);
      const pushed = await t.read("ev3.A", "position_deg");
      expect(pushed - held).toBeGreaterThanOrEqual(29);
      const after = await t.tool("supervise_loop", { wait_ms: 3000 });
      expect(after.data.signals.angle.max).toBeGreaterThan(60); // the smoothed angle saw the push
      expect(Math.abs((await t.read("ev3.A", "position_deg")) - 45)).toBeLessThanOrEqual(1);
      // a new target over a ramp: the arm follows and holds
      const moved = await t.tool("supervise_loop", { params: { target: 90 }, ramp_ms: 1000, wait_ms: 4000 });
      expect(moved.data.params).toEqual({ target: 90 });
      expect(Math.abs((await t.read("ev3.A", "position_deg")) - 90)).toBeLessThanOrEqual(1);
      // only the driven motor turned
      expect(t.brick.tacho("B")).toBe(0);
    } finally {
      await t.fleet.shutdown();
    }
  }, 60_000);
});

describe("the looping activity", () => {
  test("run_loop → supervise_loop → the report; moving calls answer busy and name supervise_loop and stop; reads run", async () => {
    const t = await base();
    try {
      const started = await t.call("run_loop", { ...C2 });
      expect(started.moved).toBe(true);
      expect(t.robot.view().activity).toBe("looping");
      const report = await t.tool("supervise_loop", { params: { speed: 15 } });
      expect(report).toMatchObject({
        ok: true,
        robot: { activity: "looping" },
        data: { state: "running", params: { speed: 15 } },
      });
      expect(Object.keys(report.data.signals)).toEqual(["light", "bumper"]);
      expect(report.data.outputs.map((o: any) => o.device)).toEqual(["ev3.B", "ev3.C"]);
      expect(report.data.remaining_ms).toBeLessThan(30000);

      for (const [name, args] of [
        ["drive", { distance_cm: 5 }],
        ["run_program", { body: { wait_ms: 10 } }],
        ["run_loop", { ...C2 }],
        ["command_device", { device: "arm", command: "run_degrees", args: { degrees: 10, speed_pct: 20 } }],
      ] as const) {
        const e = await t.tool(name, args);
        expect(e).toMatchObject({
          ok: false,
          error: { code: "busy", retryable: true },
          robot: { activity: "looping" },
        });
        expect(e.error.message).toContain("supervise_loop");
        expect(e.next.slice(0, 2)).toEqual(["supervise_loop", "stop"]);
      }
      // a command that does not move runs, except on a device the loop drives
      expect(
        await t.tool("command_device", { device: "ev3.led", command: "set", args: { pattern: "green" } }),
      ).toMatchObject({ ok: true });
      const driven = await t.tool("command_device", { device: "left_wheel", command: "brake" });
      expect(driven).toMatchObject({ ok: false, error: { code: "busy" } });
      expect(driven.error.message).toContain("driven by the loop");
      // reads run; a read that needs a mode switch does not
      expect(await t.tool("read_all")).toMatchObject({ ok: true, robot: { activity: "looping" } });
      expect(await t.tool("read_device", { device: "color", channels: ["ambient_pct"] })).toMatchObject({
        ok: false,
        error: { code: "busy" },
      });
      // stop ends the loop: preempted, idle, every motor reads 0
      const stopped = await t.tool("stop");
      expect(stopped).toMatchObject({ ok: true, data: { motors_stopped: true, activity: "idle" } });
      for (const m of ["ev3.B", "ev3.C"]) expect(await t.read(m, "speed_deg_s")).toBe(0);
      expect(t.brick.busy()).toBe(false);
      const ended = await t.tool("supervise_loop");
      expect(ended).toMatchObject({
        ok: true,
        robot: { activity: "idle" },
        data: { state: "ended", reason: "preempted" },
      });
      expect(t.loopEnds()).toMatchObject([{ robot_id: "r1-sim", reason: "preempted", guard: null, runs_on: "host" }]);
      // the final report stays until the next loop; a new loop starts from idle
      expect((await t.tool("supervise_loop")).data.state).toBe("ended");
      expect(await t.tool("drive", { distance_cm: 2 })).toMatchObject({ ok: true });
    } finally {
      await t.fleet.shutdown();
    }
  }, 60_000);

  test("a refused loop sends nothing and leaves the robot idle: a rate over the maximum, an inactive channel", async () => {
    const t = await base();
    try {
      const sent = t.brick.log.length;
      const fast = await t.tool("run_loop", { ...C2, rate_hz: 200 });
      expect(fast).toMatchObject({ ok: false, error: { code: "invalid_argument" }, robot: { activity: "idle" } });
      expect(fast.error.message).toContain("above the maximum of 100 Hz");
      const inactive = await t.tool("run_loop", {
        ...C2,
        signals: { ...C2.signals, light: { device: "color", channel: "ambient_pct" } },
      });
      expect(inactive).toMatchObject({ ok: false, error: { code: "invalid_argument" } });
      expect(inactive.next[0]).toBe("read_device");
      const noDrives = await t.tool("run_loop", {
        ...C2,
        outputs: [{ ...C2.outputs[0]!, command: "run_degrees" }],
      });
      expect(noDrives).toMatchObject({ ok: false, error: { code: "unsupported" } });
      // an argument the loop holds fixed is checked against the command's schema, as command_device checks it
      const badArg = await t.tool("run_loop", { ...C2, outputs: [{ ...C2.outputs[0]!, args: { brake: "x" } }] });
      expect(badArg).toMatchObject({ ok: false, error: { code: "invalid_argument" }, robot: { activity: "idle" } });
      expect(badArg.error.message).toContain("loop.outputs[0].args.brake");
      const noParam = await t.tool("run_loop", { ...C2, outputs: [{ ...C2.outputs[0]!, args: { degrees: 10 } }] });
      expect(noParam).toMatchObject({ ok: false, error: { code: "invalid_argument" } });
      expect(noParam.error.message).toContain('has no param "degrees"');
      expect(t.brick.log.length).toBe(sent);
      expect(t.robot.view().activity).toBe("idle");
      const none = await t.tool("supervise_loop");
      expect(none).toMatchObject({ ok: false, error: { code: "illegal_state" } });
      expect(none.next[0]).toBe("run_loop");
      const d = await t.tool("describe_robot");
      expect(d.data.loop).toEqual({ runs_on: "host", max_rate_hz: 100 });
      expect(d.data.limits.max_loop_ms).toBe(60000);
      const motor = await t.tool("describe_device", { device: "ev3.B" });
      expect(motor.data.commands.filter((c: any) => c.drives).map((c: any) => [c.name, c.drives])).toEqual([
        ["run_time", { arg: "speed_pct", max_hold_ms: 250 }],
        ["power", { arg: "power_pct", max_hold_ms: 250 }],
      ]);
    } finally {
      await t.fleet.shutdown();
    }
  }, 60_000);

  test("power runs as a command too: one operation, or chunks for a longer ms; over max_speed_pct it is cut", async () => {
    const t = await arm();
    try {
      const one = await t.tool("command_device", {
        device: "ev3.A",
        command: "power",
        args: { power_pct: 30, ms: 100 },
      });
      expect(one).toMatchObject({ ok: true, data: { reason: "completed", chunks: 1 } });
      expect(one.data.measured.degrees).toBeGreaterThan(0);
      const long = await t.tool("command_device", {
        device: "ev3.A",
        command: "power",
        args: { power_pct: -30, ms: 600 },
      });
      expect(long).toMatchObject({ ok: true, data: { reason: "completed", chunks: 3 } });
      expect(long.data.measured.degrees).toBeLessThan(0);
      expect(t.brick.busy()).toBe(false);
      // the arm's max_speed_pct is 40, the maximum of power_pct in the schema: the runtime cuts to it and says so
      const over = await t.tool("command_device", {
        device: "ev3.A",
        command: "power",
        args: { power_pct: 80, ms: 100 },
      });
      expect(over).toMatchObject({
        ok: true,
        data: {
          reason: "completed",
          applied: { power_pct: 40, ms: 100 },
          clamped: true,
          clamps: [{ arg: "power_pct", requested: 80, applied: 40, target: false }],
        },
      });
    } finally {
      await t.fleet.shutdown();
    }
  }, 60_000);

  test("Esc on run_loop (notifications/cancelled) ends the loop with a verified stop", async () => {
    const t = await arm();
    try {
      const esc = new AbortController();
      void t.clock.sleep(150).then(() => esc.abort());
      const out = await t.call("run_loop", { ...C4 }, esc.signal);
      expect(out.envelope).toMatchObject({
        ok: true,
        robot: { activity: "idle" },
        data: { state: "ended", reason: "preempted" },
      });
      expect(t.logs.filter((l) => l.ev === "cancelled")).toEqual([
        { ev: "cancelled", robot_id: "arm-sim", tool: "run_loop", action: "stop" },
      ]);
      expect(t.brick.busy()).toBe(false);
      expect(await t.read("ev3.A", "speed_deg_s")).toBe(0);
    } finally {
      await t.fleet.shutdown();
    }
  }, 60_000);

  test("Esc on supervise_loop ends the loop with a verified stop", async () => {
    const t = await arm();
    try {
      await t.tool("run_loop", { ...C4 });
      const esc = new AbortController();
      void t.clock.sleep(500).then(() => esc.abort());
      const out = await t.call("supervise_loop", { wait_ms: 10000 }, esc.signal);
      expect(out.envelope).toMatchObject({
        ok: true,
        robot: { activity: "idle" },
        data: { state: "ended", reason: "preempted" },
      });
      expect(t.logs.filter((l) => l.ev === "cancelled")).toMatchObject([{ tool: "supervise_loop", action: "stop" }]);
      expect(t.brick.busy()).toBe(false);
    } finally {
      await t.fleet.shutdown();
    }
  }, 60_000);

  test("the attention window ends a loop no one supervises; a pending supervise_loop holds it open", async () => {
    const t = await arm();
    try {
      // supervised with wait_ms longer than the window: the loop runs on
      await t.tool("run_loop", { ...C4, attention_ms: 1000 });
      const waited = await t.tool("supervise_loop", { wait_ms: 3000 });
      expect(waited.data.state).toBe("running");
      // then nobody: it ends attention_ms after the latest answer
      const t0 = t.clock.now();
      await t.clock.sleep(5000);
      const end = await t.tool("supervise_loop");
      expect(end).toMatchObject({ robot: { activity: "idle" }, data: { state: "ended", reason: "unattended" } });
      expect(t.loopEnds()).toMatchObject([{ reason: "unattended" }]);
      const last = t.logs.filter((l) => l.ev === "activity" && l.to === "stopping").at(-1)!;
      expect(last).toMatchObject({ from: "looping" });
      expect(end.data.age_ms).toBeGreaterThanOrEqual(3000 + 1000);
      expect(t.clock.now() - t0).toBeGreaterThanOrEqual(1000);
      expect(t.brick.busy()).toBe(false);
    } finally {
      await t.fleet.shutdown();
    }
  }, 60_000);

  test("a guard ends the loop with its name, braked; the call log and the loop_end line say why", async () => {
    const t = await arm();
    try {
      const started = await t.call("run_loop", { ...C4, attention_ms: 120000 });
      // the call line of run_loop: moved, no reason while the loop runs
      expect(callLine("run_loop", { robot_id: "arm-sim" }, started.envelope, 1, started.moved, null)).toMatchObject({
        ok: true,
        reason: null,
        moved: true,
      });
      await t.tool("supervise_loop", { wait_ms: 1000 });
      t.brick.turnShaft("A", 400); // past out_of_range (|angle| > 200)
      const end = await superviseToEnd(t, 1000);
      expect(end).toMatchObject({
        robot: { activity: "idle" },
        data: { state: "ended", reason: "guard", guard: "out_of_range" },
      });
      expect(end.data.trace.angle.at(-1)).toBeGreaterThan(200);
      expect(end.data.trace.out0.at(-1)).toBe(0);
      const line = callLine("supervise_loop", { robot_id: "arm-sim" }, end, 1, false, null);
      expect(line).toMatchObject({ reason: "guard", moved: false });
      expect(t.loopEnds()).toEqual([
        {
          ev: "loop_end",
          ts: expect.any(String),
          robot_id: "arm-sim",
          reason: "guard",
          guard: "out_of_range",
          runs_on: "host",
          ticks: expect.any(Number),
          overruns: 0,
          ms: expect.any(Number),
        },
      ]);
      expect(t.brick.busy()).toBe(false);
    } finally {
      await t.fleet.shutdown();
    }
  }, 60_000);

  test("duration_ms ends the loop with completed; a loop that is cut to max_loop_ms says so", async () => {
    const t = await arm();
    try {
      const started = await t.tool("run_loop", { ...C4, duration_ms: 2000, attention_ms: 120000 });
      expect(started.data.remaining_ms).toBeLessThanOrEqual(2000);
      const end = await superviseToEnd(t, 1000);
      expect(end.data).toMatchObject({ state: "ended", reason: "completed", age_ms: 2000, remaining_ms: 0 });
      // the final report, again: the same trace and statistics
      expect((await t.tool("supervise_loop")).data).toEqual(end.data);
      expect(t.robot.view().activity).toBe("idle");
      const long = await t.tool("run_loop", { ...C4, duration_ms: 90000 });
      expect(long.data.notes).toContain("duration_ms was cut from 90000 to 60000, the robot's max_loop_ms");
      await t.tool("stop");
    } finally {
      await t.fleet.shutdown();
    }
  }, 60_000);
});

/** A robot of one motor on a host provider whose ticks and end brake the test decides, on a virtual clock. */
async function hostRobot(loop: {
  tick?: (n: number, reads: unknown[]) => Promise<(number | null)[]>;
  end?: () => Promise<void>;
}) {
  const clock = new FakeClock();
  let ticks = 0;
  const motor: DeviceSpec = {
    id: "h.m",
    provider: "h",
    kind: "motor",
    roles: [],
    description: "a motor",
    channels: [{ name: "position_deg", type: "number", description: "encoder" }],
    commands: [
      {
        name: "power",
        description: "timed power",
        moves: true,
        bound: { kind: "ms", params: ["ms"], max: 250 },
        params: { type: "object", properties: { power_pct: { type: "number", minimum: -100, maximum: 100 } } },
        drives: { arg: "power_pct", max_hold_ms: 250 },
      },
    ],
  };
  const counts = { stops: 0, ticks: () => ticks };
  const provider: Provider = {
    id: "h",
    backend: "sim",
    stop_worst_ms: 100,
    devices: async () => [structuredClone(motor)],
    read: async () => [],
    command: async () => {
      throw new Error("not used");
    },
    stop: async () => {
      counts.stops++;
      return { motors_stopped: true };
    },
    loop: {
      runs_on: "host",
      max_rate_hz: 100,
      tick: (_w, reads) => (loop.tick ? loop.tick(++ticks, reads) : (++ticks, Promise.resolve(reads.map(() => 0)))),
      end: loop.end ?? (async () => {}),
    },
  };
  const profile: RobotProfile = {
    id: "h1",
    roles: {},
    notes: [],
    limits: { max_speed_pct: 80, max_command_ms: 10000, max_program_ms: 20000, max_loop_ms: 30000 },
  };
  const ends: unknown[] = [];
  const robot = new LocalRobot({ id: "h1", clock, onLoopEnd: (l) => ends.push(l) });
  await robot.attach(createRuntime({ profile, providers: [provider], clock }));
  const tool = async (name: string, args: Record<string, unknown> = {}) =>
    (await callTool([robot], name, { robot_id: "h1", ...args })).envelope as any;
  const spec = {
    rate_hz: 50,
    duration_ms: 1000,
    signals: { x: { device: "h.m", channel: "position_deg" } },
    outputs: [{ device: "h.m", command: "power", terms: [{ signal: "x", gain: 1 }] }],
  };
  return { clock, robot, tool, spec, counts, ends };
}

describe("every end of a loop takes the verified stop", () => {
  test("a loop that ends by itself (completed) gets a verified stop of the robot", async () => {
    const h = await hostRobot({});
    const atAttach = h.counts.stops;
    expect(await h.tool("run_loop", h.spec)).toMatchObject({ ok: true, data: { state: "running" } });
    expect(h.counts.stops).toBe(atAttach);
    const end = await h.tool("supervise_loop", { wait_ms: 10000 });
    expect(end).toMatchObject({ robot: { activity: "idle" }, data: { state: "ended", reason: "completed" } });
    expect(h.counts.stops).toBe(atAttach + 1);
  }, 30_000);

  test("an end brake that never answers: the loop still ends at stop_worst_ms, the robot is stopped and in fault", async () => {
    const h = await hostRobot({ end: () => new Promise(() => {}) });
    const atAttach = h.counts.stops;
    expect(await h.tool("run_loop", { ...h.spec, duration_ms: 400 })).toMatchObject({ ok: true });
    const t0 = h.clock.now();
    const end = await h.tool("supervise_loop", { wait_ms: 10000 });
    expect(end).toMatchObject({ robot: { activity: "fault" }, data: { state: "ended", reason: "completed" } });
    expect(end.data.notes.join(" ")).toContain("the brake at the end of the loop failed: no answer within 150 ms");
    expect(h.clock.now() - t0).toBeLessThan(400 + 2000);
    expect(h.counts.stops).toBe(atAttach + 1);
    expect(h.robot.listing().fault_reason).toContain("the brake at the end of the loop failed");
    // a moving call is refused until reset_fault
    expect(await h.tool("run_loop", h.spec)).toMatchObject({ ok: false });
  }, 30_000);

  test("stop while a loop that ended by itself is still braking: it joins that brake, and its failure leaves a fault", async () => {
    let release!: () => void;
    let ends = 0;
    const h = await hostRobot({
      end: () =>
        ++ends === 1
          ? new Promise<void>((resolve) => (release = resolve)).then(() => {
              throw new Error("late brake failed");
            })
          : Promise.resolve(),
    });
    expect(await h.tool("run_loop", { ...h.spec, duration_ms: 400 })).toMatchObject({ ok: true });
    while (ends === 0) await h.clock.sleep(10); // the loop completed; its end brake has not answered
    expect(h.robot.view().activity).toBe("looping");
    const stop = h.tool("stop");
    await h.clock.sleep(20);
    release();
    expect(await stop).toMatchObject({ data: { motors_stopped: true, activity: "fault" } });
    const end = await h.tool("supervise_loop");
    expect(end.data).toMatchObject({ state: "ended", reason: "completed" });
    expect(h.robot.listing().fault_reason).toContain("late brake failed");
    expect(await h.tool("run_loop", h.spec)).toMatchObject({ ok: false });
  }, 30_000);

  test("stop ends a loop whose end brake fails: the stop verifies, and the robot is still left in fault", async () => {
    const h = await hostRobot({ end: () => Promise.reject(new Error("the brick refused the brake")) });
    expect(await h.tool("run_loop", { ...h.spec, duration_ms: 10000 })).toMatchObject({ ok: true });
    expect(await h.tool("stop")).toMatchObject({ data: { motors_stopped: true, activity: "fault" } });
    const end = await h.tool("supervise_loop");
    expect(end).toMatchObject({ robot: { activity: "fault" }, data: { state: "ended", reason: "preempted" } });
    expect(h.robot.listing().fault_reason).toContain("the brick refused the brake");
  }, 30_000);
});

describe("the backstop behind a loop", () => {
  test("a loop whose tick never answers is ended at duration_ms + 2 s + stop_worst_ms, with reason timeout", async () => {
    const clock = new FakeClock();
    let ticks = 0;
    const motor: DeviceSpec = {
      id: "h.m",
      provider: "h",
      kind: "motor",
      roles: [],
      description: "a motor",
      channels: [{ name: "position_deg", type: "number", description: "encoder" }],
      commands: [
        {
          name: "power",
          description: "timed power",
          moves: true,
          bound: { kind: "ms", params: ["ms"], max: 250 },
          params: { type: "object", properties: { power_pct: { type: "number", minimum: -100, maximum: 100 } } },
          drives: { arg: "power_pct", max_hold_ms: 250 },
        },
      ],
    };
    let stops = 0;
    const hangs: Provider = {
      id: "h",
      backend: "sim",
      stop_worst_ms: 100,
      devices: async () => [structuredClone(motor)],
      read: async () => [],
      command: async () => {
        throw new Error("not used");
      },
      stop: async () => {
        stops++;
        return { motors_stopped: true };
      },
      // the 30th tick goes out and its answer never comes back
      loop: {
        runs_on: "host",
        max_rate_hz: 100,
        tick: (_w, reads) => (++ticks >= 30 ? new Promise(() => {}) : Promise.resolve(reads.map(() => 0))),
        end: async () => {},
      },
    };
    const profile: RobotProfile = {
      id: "h1",
      roles: {},
      notes: [],
      limits: { max_speed_pct: 80, max_command_ms: 10000, max_program_ms: 20000, max_loop_ms: 30000 },
    };
    const ends: unknown[] = [];
    const robot = new LocalRobot({ id: "h1", clock, onLoopEnd: (l) => ends.push(l) });
    await robot.attach(createRuntime({ profile, providers: [hangs], clock }));
    const tool = async (name: string, args: Record<string, unknown> = {}) =>
      (await callTool([robot], name, { robot_id: "h1", ...args })).envelope as any;
    const t0 = clock.now();
    const spec = {
      rate_hz: 50,
      duration_ms: 1000,
      signals: { x: { device: "h.m", channel: "position_deg" } },
      outputs: [{ device: "h.m", command: "power", terms: [{ signal: "x", gain: 1 }] }],
    };
    expect(await tool("run_loop", spec)).toMatchObject({ ok: true, data: { state: "running" } });
    const end = await tool("supervise_loop", { wait_ms: 10000 });
    expect(end).toMatchObject({ robot: { activity: "idle" }, data: { state: "ended", reason: "timeout" } });
    // from the loop's start: its duration, the margin, and the stop's worst case (the provider's + the runtime's 50)
    expect(clock.now() - t0).toBe(1000 + 2000 + 150);
    expect(stops).toBeGreaterThanOrEqual(2); // the stop at attach, and the one that ended the loop
    expect(ends).toMatchObject([{ reason: "timeout", ticks: 29 }]);
  }, 30_000);
});

/**
 * The twin with a page joined to its hub, all on one virtual clock. The page is the hub's end of a socket that the
 * test answers by hand: apps/local's page machine (pings on Date.now and setInterval, a real WebSocket) cannot run
 * on a virtual clock, which would run the loop ahead of every message of the socket; pages.test.ts runs C5 through
 * it on real time. Here a silent page is a ping the test leaves unanswered.
 */
async function tiltRig(extra: Provider[] = []) {
  const clock = new FakeClock();
  const hub = new PageHub({ now: () => clock.now() });
  const sent: ServerToPage[] = [];
  const source = loadConfig(["--twin"]).robots[0]! as Parameters<typeof twinRuntime>[0];
  const profile: RobotProfile = {
    id: "r1-sim",
    roles: {},
    notes: [],
    limits: { max_speed_pct: 80, max_command_ms: 10000, max_program_ms: 20000, max_loop_ms: 60000 },
  };
  const runtime = extra.length
    ? createRuntime({ profile, providers: [...extra, hub], clock })
    : twinRuntime(source, clock, hub).runtime;
  const robot = new LocalRobot({ id: "r1-sim", clock });
  // the page answers a stop at once, as the fake page client does; it answers nothing else
  const socket = {
    send: (m: ServerToPage) => {
      sent.push(m);
      if (m.t === "req" && m.op === "stop") queueMicrotask(() => link.receive({ t: "res", id: m.id, ok: true }));
    },
  };
  const touch = FAKE_DEVICES.find((d) => d.id === "touch")!;
  const link = hub.join("phone", socket, [structuredClone(FAKE_IMU), structuredClone(touch)], []);
  link.setState("active", null);
  const push = (values: Record<string, number | boolean | null>, device = "imu") =>
    expect(link.receive({ t: "state", device, values, ts: 0 })).toBeNull();
  push({ pitch_deg: 0, roll_deg: 0, heading_deg: null });
  push({ b1: false, b1_presses: 0 }, "touch");
  await robot.attach(runtime);
  const tool = async (name: string, args: Record<string, unknown> = {}) => {
    const out = await callTool([robot], name, { robot_id: "r1-sim", ...args });
    expect(validateSchema(TOOL.get(name)!.output, out.envelope, name)).toEqual([]);
    return out.envelope as any;
  };
  while (!(await tool("describe_robot")).data.devices.some((d: { id: string }) => d.id === "phone.imu"))
    await clock.sleep(10);
  return { clock, hub, link, sent, robot, tool, push };
}

describe("C5 on virtual time: a page's tilt steers the twin", () => {
  test("a roll moves the wheels in proportion, roll 0 holds, and a page silent for 300 ms ends the loop with input_lost", async () => {
    const t = await tiltRig();
    const started = await t.tool("run_loop", { ...C5 });
    expect(started).toMatchObject({ ok: true, data: { state: "running", rate_hz: 20, ticks: 20 } });
    // the imu pushes at 20 Hz, the loop's own rate: no note; describe_robot's loop is the twin's
    expect(started.data.notes ?? []).toEqual([]);
    expect((await t.tool("describe_robot")).data.loop).toEqual({ runs_on: "host", max_rate_hz: 100 });
    const read = async (device: string) =>
      (await t.tool("read_device", { device, channels: ["speed_deg_s"] })).data.readings[0].value as number;
    const report = async () => (await t.tool("supervise_loop", { wait_ms: 500 })).data;
    for (const [roll, left, right] of [
      [10, 5, -5],
      [20, 10, -10],
      [-20, -10, 10],
    ] as const) {
      t.push({ roll_deg: roll });
      const r = await report();
      expect(r.outputs.map((o: { last: number }) => o.last)).toEqual([left, right]);
      // the wheels turn apart, at speeds in the ratio of the roll
      expect(Math.sign(await read("ev3.B"))).toBe(Math.sign(left));
      expect(Math.sign(await read("ev3.C"))).toBe(Math.sign(right));
    }
    const at10 = (t.push({ roll_deg: 10 }), await report(), await read("ev3.B"));
    const at20 = (t.push({ roll_deg: 20 }), await report(), await read("ev3.B"));
    expect(at20 / at10).toBeGreaterThan(1.6);
    expect(at20 / at10).toBeLessThan(2.4);
    t.push({ roll_deg: 0 });
    expect((await report()).outputs.map((o: { last: number }) => o.last)).toEqual([0, 0]);
    expect([await read("ev3.B"), await read("ev3.C")]).toEqual([0, 0]);
    // the hub keeps the page watched for the whole loop: apps/local pings it every 100 ms meanwhile
    expect(t.link.watched()).toBe(true);

    // silent: a ping goes unanswered; 300 ms on, its values are ticks without a value, and the third ends the loop
    t.push({ roll_deg: 20 });
    await report();
    const quiet = t.clock.now();
    t.link.ping();
    const end = await t.tool("supervise_loop", { wait_ms: 5000 });
    expect(end).toMatchObject({ robot: { activity: "idle" }, data: { state: "ended", reason: "input_lost" } });
    expect(end.data.outputs.map((o: { last: number }) => o.last)).toEqual([0, 0]);
    // silence counts from 100 ms before the unanswered ping, so its values are no answer 200 ms after it; then 3
    // ticks of 50 ms without a value
    const took = t.clock.now() - quiet;
    expect(took).toBeGreaterThanOrEqual(200 + 2 * 50);
    expect(took).toBeLessThanOrEqual(200 + 3 * 50 + 50);
    expect([await read("ev3.B"), await read("ev3.C")]).toEqual([0, 0]);
    // the loop's end released the page: it is pinged at the slow rate again
    await t.clock.sleep(600);
    expect(t.link.watched()).toBe(false);
  }, 30_000);

  test("the top edge down drives both wheels forward, and button 1 of the page's touch panel ends C5", async () => {
    const t = await tiltRig();
    expect(await t.tool("run_loop", { ...C5 })).toMatchObject({ ok: true, data: { state: "running" } });
    // pitch is positive with the top edge raised: 20° down is -20, and k_drive -1 makes it +20 % on both wheels
    t.push({ pitch_deg: -20 });
    const r = (await t.tool("supervise_loop", { wait_ms: 500 })).data;
    expect(r.outputs.map((o: { last: number }) => o.last)).toEqual([20, 20]);
    t.push({ b1: true, b1_presses: 1 }, "touch");
    const end = await t.tool("supervise_loop", { wait_ms: 5000 });
    expect(end).toMatchObject({
      robot: { activity: "idle" },
      data: { state: "ended", reason: "guard", guard: "stop_button" },
    });
    expect(end.data.outputs.map((o: { last: number }) => o.last)).toEqual([0, 0]);
  }, 30_000);

  test("C5 at 50 Hz: the plan notes that the imu holds its value between its 20 Hz pushes", async () => {
    const t = await tiltRig();
    const started = await t.tool("run_loop", { ...C5, rate_hz: 50 });
    expect(started).toMatchObject({ ok: true, data: { state: "running", rate_hz: 50 } });
    expect(started.data.notes.join(" ")).toContain("signal roll: channel roll_deg of phone.imu updates at 20 Hz");
    expect((await t.tool("stop")).data.motors_stopped).toBe(true);
  }, 30_000);

  test("a page input beside a provider that runs loops on its device is refused with unsupported, and nothing is sent", async () => {
    let starts = 0;
    let commands = 0;
    const motor: DeviceSpec = {
      id: "d.m",
      provider: "d",
      kind: "motor",
      roles: [],
      description: "a motor whose loops run on its device",
      channels: [{ name: "position_deg", type: "number", description: "encoder" }],
      commands: [
        {
          name: "power",
          description: "timed power",
          moves: true,
          bound: { kind: "ms", params: ["ms"], max: 250 },
          params: { type: "object", properties: { power_pct: { type: "number", minimum: -100, maximum: 100 } } },
          drives: { arg: "power_pct", max_hold_ms: 250 },
        },
      ],
    };
    const onDevice: Provider = {
      id: "d",
      backend: "sim",
      stop_worst_ms: 100,
      devices: async () => [structuredClone(motor)],
      read: async () => [],
      command: async () => {
        commands++;
        throw new Error("not used");
      },
      stop: async () => ({ motors_stopped: true }),
      loop: {
        runs_on: "device",
        max_rate_hz: 100,
        start: async () => {
          starts++;
          throw new Error("never started");
        },
      },
    };
    const t = await tiltRig([onDevice]);
    // the page does not change where this robot's loops run
    expect((await t.tool("describe_robot")).data.loop).toEqual({ runs_on: "device", max_rate_hz: 100 });
    const before = t.sent.length;
    const run = await t.tool("run_loop", {
      rate_hz: 20,
      duration_ms: 1000,
      signals: { roll: { device: "phone.imu", channel: "roll_deg" } },
      outputs: [{ device: "d.m", command: "power", terms: [{ signal: "roll", gain: 1 }] }],
    });
    expect(run).toMatchObject({ ok: false, error: { code: "unsupported" }, robot: { activity: "idle" } });
    expect(run.error.message).toContain("provider d runs loops on its device");
    expect(run.error.message).toContain("pages");
    expect([starts, commands, t.sent.length - before]).toEqual([0, 0, 0]);
  }, 30_000);
});

/** A robot whose loops run on its device; the device answers a param change only when the test lets it. */
async function deviceRobot(o: { slowAccept?: boolean } = {}) {
  const clock = new FakeClock();
  const accept: (() => void)[] | null = o.slowAccept ? [] : null;
  const stops: number[] = [];
  const motor: DeviceSpec = {
    id: "d.m",
    provider: "d",
    kind: "motor",
    roles: [],
    description: "a motor whose loops run on its device",
    channels: [{ name: "position_deg", type: "number", description: "encoder" }],
    commands: [
      {
        name: "power",
        description: "timed power",
        moves: true,
        bound: { kind: "ms", params: ["ms"], max: 250 },
        params: { type: "object", properties: { power_pct: { type: "number", minimum: -100, maximum: 100 } } },
        drives: { arg: "power_pct", max_hold_ms: 200 },
      },
    ],
  };
  const sets: { release: () => void }[] = [];
  let finish: ((e: LoopEnd) => void) | null = null;
  let on: ((ev: LoopEvent) => void) | null = null;
  const end = (e: LoopEnd) => {
    on?.({ t: "end", end: e });
    finish?.(e);
  };
  const provider: Provider = {
    id: "d",
    backend: "ev3dev",
    stop_worst_ms: 100,
    devices: async () => [structuredClone(motor)],
    read: async () => [],
    command: async () => {
      throw new Error("not used");
    },
    stop: async () => {
      stops.push(clock.now());
      return { motors_stopped: true };
    },
    loop: {
      runs_on: "device",
      max_rate_hz: 50,
      start: async (_plan, push) => {
        if (accept) await new Promise<void>((resolve) => accept!.push(resolve));
        on = push;
        const ended = new Promise<LoopEnd>((resolve) => (finish = resolve));
        // the device's 20th tick: run_loop answers
        queueMicrotask(() =>
          push({
            t: "telemetry",
            telemetry: {
              ticks: 20,
              overruns: 0,
              age_ms: 400,
              periods: [],
              signals: [{ n: 0, min: 0, max: 0, sum: 0, last: 0, integral: 0, derivative: 0 }],
              outputs: [{ n: 0, min: 0, max: 0, sum: 0, last: 0, cut: 0 }],
              trace: { t_ms: [] },
              params: { k: 1 },
            },
          }),
        );
        return {
          set: () => new Promise<void>((release) => sets.push({ release })),
          end: async () => end({ reason: "preempted" }),
          ended,
        };
      },
    },
  };
  const profile: RobotProfile = {
    id: "d1",
    roles: {},
    notes: [],
    limits: { max_speed_pct: 80, max_command_ms: 10000, max_program_ms: 20000, max_loop_ms: 60000 },
  };
  const robot = new LocalRobot({ id: "d1", clock });
  await robot.attach(createRuntime({ profile, providers: [provider], clock }));
  const tool = async (name: string, args: Record<string, unknown> = {}, cancel?: AbortSignal) =>
    (await callTool([robot], name, { robot_id: "d1", ...args }, cancel)).envelope as any;
  const spec = {
    rate_hz: 50,
    duration_ms: 50_000,
    attention_ms: 1000,
    signals: { x: { device: "d.m", channel: "position_deg" } },
    params: { k: 1 },
    outputs: [{ device: "d.m", command: "power", terms: [{ signal: "x", gain: "k" }] }],
  };
  return { clock, robot, tool, spec, sets, accept, stops };
}

describe("supervise_loop over a link to the device", () => {
  test("a param change the device is slow to answer holds the attention window open", async () => {
    const d = await deviceRobot();
    expect(await d.tool("run_loop", d.spec)).toMatchObject({ ok: true, data: { state: "running", runs_on: "device" } });
    // the device answers 2 s later, past attention_ms: the loop is supervised all that time
    void d.clock.sleep(2000).then(() => d.sets[0]!.release());
    const out = await d.tool("supervise_loop", { params: { k: 2 } });
    expect(out).toMatchObject({ ok: true, robot: { activity: "looping" }, data: { state: "running" } });
    expect(await d.tool("stop")).toMatchObject({ ok: true });
  });

  test("Esc while the device has not answered a param change ends the loop with a verified stop", async () => {
    const d = await deviceRobot();
    expect(await d.tool("run_loop", d.spec)).toMatchObject({ ok: true });
    const esc = new AbortController();
    void d.clock.sleep(100).then(() => esc.abort());
    const out = await d.tool("supervise_loop", { params: { k: 2 } }, esc.signal);
    expect(out).toMatchObject({
      ok: true,
      robot: { activity: "idle" },
      data: { state: "ended", reason: "preempted" },
    });
  });

  test("Esc while the device has not yet taken the loop: run_loop answers at once and the robot is stopped", async () => {
    const d = await deviceRobot({ slowAccept: true });
    const t0 = d.clock.now();
    const atAttach = d.stops.length;
    const esc = new AbortController();
    void d.clock.sleep(100).then(() => esc.abort());
    // the device takes it 20 ms after the cancel, and is told at once that the loop has ended
    void d.clock.sleep(120).then(() => d.accept![0]!());
    const out = await d.tool("run_loop", d.spec, esc.signal);
    expect(out).toMatchObject({ ok: true, robot: { activity: "idle" }, data: { state: "ended", reason: "preempted" } });
    expect(out.data.notes ?? []).toEqual([]);
    // the robot was stopped at the cancel, ahead of the device taking the loop
    expect(d.stops.length).toBeGreaterThan(atAttach);
    expect(d.stops[atAttach]! - t0).toBeLessThan(120);
  });
});
