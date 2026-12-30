// The emulated ESP32 in a world: how far its counts are from where it really went, and what a twin needs of its board.
import type { Robot } from "../robot";
import { afterEach, describe, expect, test } from "bun:test";
import type { Value } from "../../protocol/types";
import { EXAMPLES } from "../../sim-world/testkit";
import { NO_NOISE, World } from "../../sim-world/world";
import { SimWorldProvider } from "../../sim-world/world-provider";
import { checkTwinnable, SimEsp32 } from "../sim";
import { carFile, floor, onSim, TestClock } from "../testkit";

afterEach(TestClock.stopAll);
const never = () => new AbortController().signal;
type Rig = ReturnType<typeof onSim>;
const pair = (r: Rig, command: string, args: Record<string, Value>, signal = never()) =>
  r.provider.command("esp32.pair", command, args, signal);
const forward = (r: Rig, deg: number, speed_pct = 40) =>
  pair(r, "run_pair", { left_deg: deg, right_deg: deg, speed_pct });
const read = async (r: Rig, device: string, channel: string) =>
  (await r.provider.read(`esp32.${device}`, [channel]))[0]!.value as number;
/** One step of the encoder on the floor, cm. */
const STEP_CM = (18 * Math.PI * 6.5) / 360;
const deg = (th: number) => (th * 180) / Math.PI;

test("counts are whole steps of 18 degrees, and the robot is within one of them", async () => {
  const r = onSim();
  await r.provider.devices();
  const { x } = r.sim.world.pose;
  const errors: number[] = [];
  let asked = 0;
  for (const d of [90, 180, 540, 1080, -360, -1170]) {
    const { measured, reason } = await forward(r, d);
    expect(reason).toBe("completed");
    expect(Math.abs(measured.left_deg as number) % 18).toBe(0);
    asked += measured.left_deg as number;
    const went = r.sim.world.pose.x - x;
    errors.push(went - (asked * Math.PI * 6.5) / 360);
  }
  console.log(
    `true position against the counts, cm: ${errors.map((e) => e.toFixed(2)).join(" ")} (one step: ${STEP_CM.toFixed(2)})`,
  );
  for (const e of errors) expect(Math.abs(e)).toBeLessThan(1.5 * STEP_CM); // the step under way when it stopped, and where in its slot it began
});

test("a turn by the gyro ends where it was told, on wheels that slip too", async () => {
  for (const turn_scrub of [0, 0.3]) {
    const clock = new TestClock();
    const base = onSim();
    const sim = new SimEsp32({
      world: new World(floor(), 1),
      robot: base.file,
      drive: { turn_scrub },
      now: clock.now,
      sleep: clock.sleep,
    });
    const link = sim.link();
    const { Esp32Provider } = await import("../../driver-esp32/src/provider");
    const provider = new Esp32Provider(link, {
      config: sim.config,
      token: sim.token,
      now: clock.now,
      sleep: clock.sleep,
    });
    let wanted = 0;
    const errors: number[] = [];
    for (const angle_deg of [90, -90, 180, 30, -15]) {
      const r = await provider.command("esp32.pair", "rotate", { angle_deg, speed_pct: 30 }, never());
      expect(r.reason).toBe("completed");
      wanted += angle_deg;
      const off = deg(sim.world.pose.th) - wanted;
      errors.push(off - 360 * Math.round(off / 360));
    }
    console.log(
      `heading after 90 -90 180 30 -15 with ${turn_scrub} of a turn lost, deg off: ${errors.map((e) => e.toFixed(2)).join(" ")}`,
    );
    for (const e of errors) expect(Math.abs(e)).toBeLessThan(5);
  }
});

test("what the board cannot see stays unseen: a push backwards counts forwards on a single channel", async () => {
  const r = onSim();
  await r.provider.devices();
  await pair(r, "run_pair", { left_deg: 180, right_deg: 180, speed_pct: 40, brake: false });
  const at = await read(r, "pair", "left_deg");
  await r.clock.sleep(700);
  expect(await read(r, "pair", "left_deg")).toBeGreaterThan(at); // it rolled on, and the wheel said so
  expect(await read(r, "left", "speed_deg_s")).toBe(0);
});

test("a released motor coasts, one that turns with any power too", async () => {
  for (const min_duty_pct of [15, 0]) {
    const file = carFile((raw) => (raw.hardware.motors.left.min_duty_pct = min_duty_pct));
    const r = onSim({ file });
    await r.provider.devices();
    await r.provider.command("esp32.left", "run_time", { ms: 1000, speed_pct: 50, brake: false }, never());
    const at = await read(r, "left", "position_deg");
    await r.clock.sleep(700);
    // 600 deg/s, and 600 ms from full speed to rest
    expect(Math.abs((await read(r, "left", "position_deg")) - at - 90)).toBeLessThan(25);
  }
});

test("a motor turns at exactly the least power it needs", async () => {
  for (const least of [15, 20, 35]) {
    const r = onSim({ file: carFile((raw) => (raw.hardware.motors.left.min_duty_pct = least)) });
    await r.provider.devices();
    const { robot } = r.sim as unknown as { robot: Robot };
    const turns = (duty: number) => {
      robot.halt();
      robot.drive(0, 1, 1 - duty / 100); // as the board does it
      for (let i = 0; i < 100; i++) robot.step();
      return robot.rolling;
    };
    expect([least, turns(least), turns(least - 0.1)]).toEqual([least, true, false]);
  }
});

test("a wall holds the wheels: stalled, and the distance sensor reads 2 cm or closer", async () => {
  const r = onSim({ world: new World(floor({ boxes: [{ id: "wall", x: 1030, y: 900, w: 10, h: 200 }] as any }), 1) });
  await r.provider.devices();
  expect(await read(r, "front", "distance_cm")).toBeCloseTo(30 - r.sim.world.cfg.body.distance_sensor_x_cm, 0);
  const run = await forward(r, 1440);
  expect(run.reason).toBe("stalled");
  await r.clock.sleep(200);
  expect(await read(r, "front", "distance_cm")).toBe(2);
  expect(await read(r, "pair", "left_deg")).toBeLessThan(500);
});

test("motors that need more power than the file says still get the robot away from a wall it drove into", async () => {
  for (const speed_pct of [15, 20, 30]) {
    const world = new World(floor({ boxes: [{ id: "wall", x: 1030, y: 900, w: 10, h: 200 }] as any }), 1);
    const r = onSim({ world, dead_duty_pct: 35 });
    await r.provider.devices();
    expect((await forward(r, 1440, speed_pct)).reason).toBe("stalled");
    const { x } = r.sim.world.pose;
    expect((await forward(r, -180, speed_pct)).reason).toBe("completed");
    expect(x - r.sim.world.pose.x).toBeGreaterThan(8);
  }
});

test("a stall says which motors may need more power, and no other end does", async () => {
  const r = onSim({ dead_duty_pct: 70 });
  const both = "hardware.motors.left.min_duty_pct and hardware.motors.right.min_duty_pct";
  for (const [left_deg, right_deg, named] of [
    [360, 360, both],
    [360, 0, "(raise hardware.motors.left.min_duty_pct)"],
    [0, -360, "(raise hardware.motors.right.min_duty_pct)"],
  ] as const) {
    const run = await pair(r, "run_pair", { left_deg, right_deg, speed_pct: 20 });
    expect(run).toMatchObject({ reason: "stalled", check: expect.stringContaining(named) });
  }
  const free = onSim();
  const left = (command: string, args: Record<string, Value>, signal = never()) =>
    free.provider.command("esp32.left", command, args, signal);
  const cut = new AbortController();
  const going = left("run_degrees", { degrees: 3600, speed_pct: 40 }, cut.signal);
  await free.clock.sleep(300);
  cut.abort();
  const ends = [
    await going,
    await left("run_degrees", { degrees: 90, speed_pct: 40 }),
    await left("run_degrees", { degrees: 36000, speed_pct: 40 }),
    await left("brake", {}),
  ];
  expect(ends.map((e) => e.reason)).toEqual(["preempted", "completed", "timeout", "completed"]);
  for (const e of ends) expect(e).not.toHaveProperty("check");
});

test("distances come from the world, and nothing in 400 cm is absent and says why", async () => {
  const r = onSim();
  const [far] = await r.provider.read("esp32.front");
  expect(far).toMatchObject({ value: null, absent: true, error: expect.stringContaining("no echo") });
});

test("noise: a gyro drifts by its chip's noise only, and the seed repeats a run", async () => {
  const went = async (seed: number) => {
    const noisy = floor({ noise: { ...NO_NOISE, motor: 0.02, slip: 0.02, wheel_bias: 0.02, ultrasonic_cm: 0.5 } });
    const r = onSim({ world: new World(noisy, seed) });
    await r.provider.devices();
    await forward(r, 1080);
    await r.clock.sleep(5000);
    return { pose: { ...r.sim.world.pose }, angle: await read(r, "gyro", "angle_deg") };
  };
  const [a, b, c] = [await went(1), await went(1), await went(2)];
  expect(a).toEqual(b);
  expect(c.pose).not.toEqual(a.pose);
  expect(Math.abs(a.angle - deg(a.pose.th))).toBeLessThan(1);
});

test("motors turned around with invert drive the robot forward all the same", async () => {
  const file = carFile((raw) => (raw.hardware.motors.right.invert = true));
  const r = onSim({ file });
  await r.provider.devices();
  const { x, y } = r.sim.world.pose;
  expect((await forward(r, 360)).measured).toEqual({ left_deg: 360, right_deg: 360 });
  expect(r.sim.world.pose.x - x).toBeGreaterThan(19);
  expect(Math.abs(r.sim.world.pose.y - y)).toBeLessThan(1);
});

test("two-channel encoders, a bumper and a battery", async () => {
  const file = carFile((raw) => {
    raw.hardware.motors.left.encoder = { a: 34, b: 13, counts_per_rev: 1440 };
    raw.hardware.motors.right.encoder = { a: 35, b: 14, counts_per_rev: 1440 };
    raw.hardware.sensors.bumper = { type: "digital", pin: 4, pull: "up" };
    raw.hardware.battery = { pin: 36, ratio: 4, low_v: 6 };
  });
  const box = { id: "wall", x: 1020, y: 900, w: 10, h: 200 } as any;
  const r = onSim({ file, world: new World(floor({ boxes: [box] }), 1) });
  const specs = await r.provider.devices();
  expect(specs.find((d) => d.id === "esp32.pair")!.channels[0]!.resolution).toBe(0.25);
  expect(await read(r, "battery", "voltage_v")).toBeCloseTo(7.2, 1);
  expect((await r.provider.read("esp32.battery", ["low"]))[0]!.value).toBe(false);
  expect((await r.provider.read("esp32.bumper"))[0]!.value).toBe(false);
  expect((await forward(r, 720)).reason).toBe("stalled");
  expect((await r.provider.read("esp32.bumper"))[0]!.value).toBe(true);
});

describe("a twin's board", () => {
  test("a computer that froze for 5 s does not find the link closed by the watchdog", async () => {
    const real = new TestClock();
    let frozen = 0;
    const now = () => real.now() + frozen;
    const { Esp32Provider } = await import("../../driver-esp32/src/provider");
    const sim = new SimEsp32({ world: new World(floor(), 1), robot: carFile(), now, sleep: real.sleep });
    const down: string[] = [];
    const provider = new Esp32Provider(sim.link(), {
      config: sim.config,
      token: sim.token,
      now: real.now,
      sleep: real.sleep,
      onDown: (why) => down.push(why),
    });
    await provider.devices();
    frozen = 5000;
    expect((await provider.stop()).motors_stopped).toBe(true);
    expect(down).toEqual([]);
  });

  test("a client that goes silent loses the board after a second, braked", async () => {
    const { clock, sim, link } = onSim();
    const said: string[] = [];
    let closed = "";
    link.onLine((line) => said.push(line));
    link.onClose((why) => (closed = why));
    await link.open();
    await clock.sleep(1);
    const { nonce } = JSON.parse(said.shift()!);
    link.send(JSON.stringify({ op: "hello", id: 1, mac: sim.token.answer(nonce), config: sim.config }));
    await clock.sleep(900);
    expect(JSON.parse(said.shift()!)).toMatchObject({ id: 1, ok: true });
    const args = { left_deg: 5000, right_deg: 5000, speed_pct: 40 };
    link.send(JSON.stringify({ op: "command", id: 2, device: "pair", command: "run_pair", args }));
    await clock.sleep(1300);
    expect(said.map((l) => JSON.parse(l))).toMatchObject([
      { id: 2, result: { reason: "preempted" } },
      { ev: "watchdog" },
    ]);
    expect(closed).toContain("the board closed");
    const { x } = sim.world.pose;
    await clock.sleep(400);
    sim.tick();
    expect(sim.world.pose.x).toBe(x);
  });

  test("another world under a moving robot ends its move, starts its counts at 0 and keeps the session", async () => {
    const r = onSim();
    await r.provider.devices();
    const going = forward(r, 3000);
    await r.clock.sleep(500);
    r.sim.setWorld(new World(floor(), 2));
    expect((await going).reason).toBe("preempted");
    expect(await read(r, "pair", "left_deg")).toBe(0);
    expect(await read(r, "gyro", "angle_deg")).toBeCloseTo(0, 0);
    expect((await forward(r, 90)).measured).toEqual({ left_deg: 90, right_deg: 90 });
    expect(r.sim.world.pose.x).toBeGreaterThan(1000);
  });

  test("reset, restore, load_world and use_map each leave the gyro at 0; all but reset leave the wheels there too", async () => {
    const worlds = { oval: EXAMPLES.lineOval };
    for (const [command, args, wheels] of [
      ["reset", {}, "kept"],
      ["reset", { heading_deg: 135 }, "kept"],
      ["restore", {}, 0],
      ["load_world", { world: "oval" }, 0],
      ["use_map", { map: "oval" }, 0],
    ] as const) {
      const r = onSim();
      const room = new SimWorldProvider({ host: r.sim, worlds });
      await r.provider.devices();
      await pair(r, "rotate", { angle_deg: 90, speed_pct: 30 });
      const [angle, left] = [await read(r, "gyro", "angle_deg"), await read(r, "pair", "left_deg")];
      expect(Math.abs(angle - 90)).toBeLessThan(5);
      expect(left).not.toBe(0);
      await room.command("sim.world", command, { ...args }, never());
      expect(Math.abs(await read(r, "gyro", "angle_deg"))).toBeLessThan(0.1);
      expect(await read(r, "pair", "left_deg")).toBe(wheels === "kept" ? left : wheels);
      // and a turn from there ends where it should
      const from = r.sim.world.pose.th;
      await pair(r, "rotate", { angle_deg: -60, speed_pct: 30 });
      expect(Math.abs(deg(r.sim.world.pose.th - from) + 60)).toBeLessThan(5);
      expect(Math.abs((await read(r, "gyro", "angle_deg")) + 60)).toBeLessThan(5);
    }
  });

  test("what a world cannot model is refused, named, and changes nothing", () => {
    const with_ = (name: string, sensor: object) => carFile((raw) => (raw.hardware.sensors[name] = sensor)).hardware;
    const flat = floor();
    expect(() => checkTwinnable(with_("rear", { type: "hc-sr04", trig: 4, echo: 36 }), flat)).toThrow(
      "hardware.sensors.rear is a second distance sensor",
    );
    expect(() => checkTwinnable(with_("light", { type: "analog", pin: 36 }), flat)).toThrow(
      "hardware.sensors.light is an analog sensor",
    );
    const r = onSim();
    const before = r.sim.world;
    const hill = new World(
      floor({ terrain: [{ id: "a", kind: "platform", x: 1, y: 1, w: 90, h: 90, height_cm: 3 }] as any }),
      1,
    );
    expect(() => r.sim.setWorld(hill)).toThrow("terrain");
    expect(r.sim.world).toBe(before);
  });
});

describe("what a viewer is shown", () => {
  const wall = { id: "wall", x: 1040, y: 900, w: 10, h: 200 } as any;
  test("the shafts as they really turn, forward positive, and the sensors by the channels the tools read", async () => {
    const file = carFile((raw) => {
      raw.hardware.motors.right.invert = true;
      raw.hardware.sensors.bumper = { type: "digital", pin: 4, pull: "up" };
      raw.hardware.battery = { pin: 36, ratio: 4, low_v: 6 };
    });
    const r = onSim({ file, world: new World(floor({ boxes: [wall] }), 1) });
    const still = { deg: 0, speed_deg_s: 0, held: false, coasting: false };
    // before any hello the board says nothing of its gyro
    expect(r.sim.peek()).toMatchObject({ motors: { left: still, right: still }, sensors: { gyro: {} } });
    await r.provider.devices();
    const { x } = r.sim.world.pose;
    await forward(r, 180);
    const p = r.sim.peek();
    const rolled = ((r.sim.world.pose.x - x) / (Math.PI * 6.5)) * 360;
    expect(p.motors.left!.deg).toBeCloseTo(rolled, 1);
    expect(p.motors.right!.deg).toBeCloseTo(rolled, 1);
    expect(p.sensors.front!.distance_cm).toBeCloseTo(await read(r, "front", "distance_cm"), 0);
    expect(p.sensors.gyro!.angle_deg).toBeCloseTo(await read(r, "gyro", "angle_deg"), 1);
    expect(p.sensors.bumper).toEqual({ pressed: 0 });
    expect(p.battery_v).toBeCloseTo(await read(r, "battery", "voltage_v"), 1);
  });

  test("a wheel that something holds is held, one left alone coasts, and no echo is null", async () => {
    const r = onSim({ world: new World(floor({ boxes: [wall] }), 1) });
    await r.provider.devices();
    const seen: string[] = [];
    const run = forward(r, 1440).then((x) => x.reason);
    for (let i = 0; i < 400; i++) {
      await r.clock.sleep(10);
      seen.push(r.sim.peek().motors.left!.held ? "held" : "free");
    }
    expect(await run).toBe("stalled");
    expect(seen).toContain("held");
    expect(seen.at(-1)).toBe("free");

    const far = onSim();
    await far.provider.devices();
    await pair(far, "run_pair", { left_deg: 360, right_deg: 360, speed_pct: 40, brake: false });
    const now = far.sim.peek();
    expect(now.motors.left).toMatchObject({ coasting: true, held: false });
    expect(now.motors.left!.speed_deg_s).toBeGreaterThan(0);
    expect(now.sensors.front).toEqual({ distance_cm: null });
  });

  test("watching changes nothing, noise included", async () => {
    const went = async (watched: boolean) => {
      const noise = { ...NO_NOISE, motor: 0.02, slip: 0.02, wheel_bias: 0.02, ultrasonic_cm: 0.5 };
      const r = onSim({ world: new World(floor({ noise, boxes: [wall] }), 7) });
      await r.provider.devices();
      const run = forward(r, 540);
      for (let i = 0; i < 150; i++) {
        await r.clock.sleep(10);
        if (watched) r.sim.peek();
      }
      await run;
      return [{ ...r.sim.world.pose }, await read(r, "front", "distance_cm"), await read(r, "gyro", "angle_deg")];
    };
    expect(await went(true)).toEqual(await went(false));
  });
});

test("a gyro feels the turn of the hand that carries the robot, all of it and once", async () => {
  const r = onSim();
  await r.provider.devices();
  for (const [heading_deg, felt] of [
    [90, 90],
    [-60, -60],
  ] as const) {
    r.sim.world.carry({ x: 900, y: 950, th: (heading_deg * Math.PI) / 180 });
    await r.clock.sleep(500);
    expect(Math.abs((await read(r, "gyro", "angle_deg")) - felt)).toBeLessThan(0.5);
  }
  // put back at the start before the gyro felt the hand: it starts at 0, and stays there
  r.sim.world.carry({ x: 900, y: 950, th: 1 });
  r.sim.world.setPose({ x: 1000, y: 1000, th: 0 });
  await r.clock.sleep(500);
  expect(Math.abs(await read(r, "gyro", "angle_deg"))).toBeLessThan(0.5);
  // another world is no turn
  r.sim.setWorld(new World(floor(), 1));
  await r.clock.sleep(500);
  expect(Math.abs(await read(r, "gyro", "angle_deg"))).toBeLessThan(0.5);
});
