// An ESP32 robot in the server: how it is configured, that its token is never shown, its link over a real TCP socket to
// an emulated board, and the twin of the example car driven through MCP.
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TOKEN_ENV } from "../../../packages/driver-esp32/src/token";
import { FakeClock } from "../../../packages/runtime/clock";
import { SimEsp32 } from "../../../packages/sim-esp32/sim";
import { carFile, floor, serveBoard } from "../../../packages/sim-esp32/testkit";
import { World } from "../../../packages/sim-world/world";
import { loadConfig, REPO, usage } from "../src/config";
import { doctor, realProbes } from "../src/doctor";
import { addCommand } from "../src/print-add";
import { buildFleet, type Fleet } from "../src/sources";
import { callTool } from "../src/tools";
import { MAIN, sleep, startServer, until, VIRTUAL_TIME_MAIN, type TestServer } from "./client";

const CAR = join(REPO, "deployments", "example", "robots", "car.json");
const SECRET = "a-token-only-this-test-has";
/** One step of the car's encoders on the floor, cm: 18 degrees of a 6.5 cm wheel. */
const STEP_CM = (18 * Math.PI * 6.5) / 360;

const tmp = mkdtempSync(join(tmpdir(), "spinecord-esp32-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
const file = (name: string, content: unknown): string => {
  const path = join(tmp, name);
  writeFileSync(path, typeof content === "string" ? content : JSON.stringify(content));
  return path;
};
const KEY = file("token.txt", `${SECRET}\n`);
const { address: _, ...homeless } = JSON.parse(readFileSync(CAR, "utf8"));
const HOMELESS = file("homeless.json", homeless);
const source = (...argv: string[]) => loadConfig(argv).robots[0] as any;
function withEnv<T>(token: string | undefined, use: () => T): T {
  const before = process.env[TOKEN_ENV];
  const set = (v: string | undefined) =>
    v === undefined ? delete process.env[TOKEN_ENV] : (process.env[TOKEN_ENV] = v);
  set(token);
  try {
    return use();
  } finally {
    set(before);
  }
}

describe("configured", () => {
  test("a token given in place of its file is printed by nothing, --doctor's commands included", async () => {
    // as itself, like a path, cut in two by a space, with no flag at all
    for (const [given, says] of [
      [["--token-file", SECRET], "never the token"],
      [["--token-file", `/${SECRET}`], "never the token"],
      [["--token-file", `~/${SECRET}`], "never the token"],
      [[`--token-file=${SECRET}`], "never the token"],
      [["--token-file", "my", SECRET], "belongs to no flag"],
      [[SECRET], "belongs to no flag"],
    ] as const)
      for (const registered of [false, true]) {
        const args = ["--esp32", CAR, ...given];
        expect(() => loadConfig(args)).toThrow(says);
        const out = registered ? `spinecord:\n  Scope: Local config\n  Args: ${MAIN} ${args.join(" ")}\n` : "";
        const run = async () => ({ code: out ? 0 : 1, out, timedOut: false });
        const { lines } = await doctor(
          { robotArgs: args, assistant: false },
          { ...realProbes(), which: () => "claude", run },
        );
        expect(JSON.stringify(lines)).toContain(
          given[0].startsWith("--token") ? "--esp32 ... --token-file ..." : "--esp32 ...",
        );
        expect(JSON.stringify(lines)).not.toContain(SECRET);
      }
  });
  test("--doctor warns of a token file others can open, where files have permissions", async () => {
    const at = async (mode: number | null, filesOnly = false) => {
      const run = async () => ({ code: 1, out: "", timedOut: false });
      const o = { robotArgs: ["--esp32", CAR, "--token-file", KEY], assistant: false, filesOnly };
      const { lines } = await doctor(o, { ...realProbes(), run, mode: (path) => (expect(path).toBe(KEY), mode) });
      return lines.find((l) => l.check === "token file car");
    };
    for (const open of [0o100644, 0o100640, 0o100604])
      expect(await at(open)).toMatchObject({ status: "warn", next: `chmod 600 "${KEY}"` });
    for (const fine of [0o100600, 0o100400, null]) expect(await at(fine)).toBeUndefined();
    expect(await at(0o100644, true)).toBeUndefined();
    if (process.platform !== "win32") {
      chmodSync(KEY, 0o640);
      expect(realProbes().mode(KEY)! & 0o777).toBe(0o640);
    } else expect(realProbes().mode(KEY)).toBeNull();
  });
  test("a file without driver whose hardware is an ESP32's is told so, not that its ports are wrong", () => {
    const { driver, ...anonymous } = JSON.parse(readFileSync(CAR, "utf8"));
    expect(driver).toBe("esp32");
    const path = file("anonymous.json", anonymous);
    for (const flag of ["--twin", "--robot", "--ev3"])
      expect(() => loadConfig([flag, path])).toThrow(/driver is missing.*add "driver": "esp32"/);
  });
  test("--doctor warns of a wheel in millimetres, for the robot and for its twin", async () => {
    const car = JSON.parse(readFileSync(CAR, "utf8"));
    car.profile.drivetrain.wheel_diameter_cm = 65;
    const path = file("mm.json", car);
    const wheels = async (...robotArgs: string[]) =>
      (await doctor({ robotArgs, assistant: false, filesOnly: true }, realProbes())).lines.filter((l) =>
        l.check.startsWith("wheel"),
      );
    for (const args of [
      ["--twin", path],
      ["--esp32", path, "--token-file", KEY],
    ])
      expect(await wheels(...args)).toMatchObject([{ status: "warn", next: expect.stringContaining("write 6.5") }]);
    expect(await wheels("--twin", CAR, "--twin")).toEqual([]);
  });
  test("by its flags, by --robot, and by an entry of a config file", () => {
    const at = { host: "10.0.0.7", port: 8770 };
    expect(source("--esp32", CAR, "--token-file", KEY)).toMatchObject({
      source: "esp32",
      id: "car",
      address: { host: "car.local", port: 8770 },
    });
    expect(source("--robot", CAR, "--address", "10.0.0.7:9000", "--token-file", KEY).address).toEqual({
      ...at,
      port: 9000,
    });
    const entry = { source: "robot", robot: "homeless.json", address: "10.0.0.7", token_file: "token.txt", id: "two" };
    const s = source("--config", file("c.json", { robots: [entry] }));
    expect(s).toMatchObject({ source: "esp32", id: "two", address: at });
    expect(s.token.answer("00ff")).toBe(source("--esp32", CAR, "--token-file", KEY).token.answer("00ff"));
    withEnv(SECRET, () => expect(source("--esp32", CAR).token.answer("00ff")).toBe(s.token.answer("00ff")));
  });
  test("without a place or a token it does not start, and the message names both ways to give each", () => {
    withEnv(undefined, () => {
      const start =
        (...argv: string[]) =>
        () =>
          loadConfig(argv);
      expect(start("--esp32", HOMELESS, "--token-file", KEY)).toThrow("--address <host[:port]>, or address in the");
      expect(start("--esp32", CAR)).toThrow(
        "give --token-file <a file that holds only the token>, or set " + TOKEN_ENV,
      );
      expect(start("--esp32", CAR, "--token-file", join(tmp, "gone"))).toThrow("--token-file: there is no file");
      expect(start("--esp32", CAR, "--token-file", file("short.txt", "too-short"))).toThrow("16 to 128");
      const entry = { source: "esp32", robot: CAR };
      expect(start("--config", file("d.json", { robots: [entry] }))).toThrow("robots[0].token_file");
      expect(start("--config", file("e.json", { robots: [{ ...entry, token: SECRET }] }))).toThrow(
        "robots[0].token is not a field",
      );
      expect(start("--esp32", file("t.json", { ...homeless, token: SECRET }), "--address", "a")).toThrow(
        "token is not",
      );
      expect(start("--twin", CAR)).not.toThrow(); // a twin's board has a token of its own
    });
  });
  test("a twin of it has no 3D body yet, and says so", () => {
    expect(() => loadConfig(["--twin", CAR, "--view"])).toThrow('no body for a robot of driver "esp32"');
  });
  test("a twin that would have to guess is refused, naming the file and the field; what the car really is reaches it", async () => {
    const car = JSON.parse(readFileSync(CAR, "utf8"));
    const twin = (edit: (raw: any) => void) => {
      const raw = structuredClone(car);
      edit(raw);
      return ["--twin", file("edited.json", raw)];
    };
    const refused = (edit: (raw: any) => void) => expect(() => loadConfig(twin(edit)));
    refused((r) => (r.twin.drive = { mass_g: 500, grip: 0.8 })).toThrow("twin.drive.mass_g");
    refused((r) => (r.twin.drive = { tread: "rubber" })).toThrow("twin.drive.tread");
    refused((r) => (r.twin.view = {})).toThrow("twin.view");
    for (const esp32 of [{}, { dead_duty_pct: "35" }, { dead_duty_pct: 101 }, { dead_duty_pct: 35, ports: {} }])
      refused((r) => (r.twin.esp32 = esp32)).toThrow("twin.esp32 must be {dead_duty_pct}");
    refused((r) => (r.hardware.sensors.light = { type: "analog", pin: 36 })).toThrow(
      /edited\.json: hardware\.sensors\.light is an analog sensor/,
    );
    const hills = join(REPO, "deployments", "orugas", "worlds", "rampa.json");
    expect(() => loadConfig(["--twin", CAR, "--world", hills])).toThrow("terrain");

    const went = async (edit: (raw: any) => void) => {
      const fleet = await buildFleet(loadConfig(twin(edit)), { log: () => {}, clock: new FakeClock() });
      try {
        await callTool(fleet.robots, "drive", { robot_id: "car-sim", distance_cm: 20 });
        const args = { robot_id: "car-sim", device: "sim.world", channels: ["pose"] };
        return ((await callTool(fleet.robots, "read_device", args)).envelope as any).data.readings[0].value[0] - 60;
      } finally {
        await fleet.shutdown();
      }
    };
    const believed = await went(() => {});
    const bigger = await went((r) => (r.twin.drive = { wheel_diameter_cm: 9.75 }));
    expect(bigger / believed).toBeCloseTo(1.5, 1);
    // no push gets a motor past what it needs when that is more than the board gives
    expect(await went((r) => (r.twin.esp32 = { dead_duty_pct: 70 }))).toBeCloseTo(0, 1);
  });
  test("the help, the doctor and --print-add know it, and none shows the token", async () => {
    expect(usage()).toContain("--esp32 <robot.json>");
    const robotArgs = ["--esp32", CAR, "--token-file", KEY, "--twin", CAR];
    const { lines, code } = await doctor({ robotArgs, assistant: false, filesOnly: true }, realProbes());
    expect(code).toBe(0);
    expect(lines.map((l) => l.check)).toEqual(["robots", "twin car-sim"]);
    expect(lines[1]!.reason).toContain(
      "left motor (left_wheel), right motor (right_wheel), front hc-sr04, gyro mpu6050",
    );
    expect(JSON.stringify(lines)).not.toContain(SECRET);
    const args = ["--esp32", "car.json", "--token-file", "keys/car"];
    const add = withEnv(SECRET, () => addCommand({ platform: "linux", repo: "/r", args }, "/home/x"));
    expect(add).toEndWith('--esp32 "/r/car.json" --token-file "/r/keys/car"');
    expect(add).not.toContain(SECRET);
  });
});

const board = (token = SECRET) =>
  new SimEsp32({
    world: new World(floor(), 1),
    robot: carFile(),
    token,
    now: () => performance.now(),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  });

describe("over a real socket", () => {
  test("listed offline, online when the board answers, offline when it goes, back when it is back", async () => {
    const sim = board();
    let served = await serveBoard(sim);
    const { port } = served.address;
    await served.cut();
    const s = await startServer(["--esp32", CAR, "--address", `127.0.0.1:${port}`, "--token-file", KEY]);
    try {
      const listed = async () => (await s.tool("list_robots")).envelope as any;
      const online = async () => (await listed()).data.robots[0].link === "online";
      const drive = async (distance_cm: number) =>
        (await s.tool("drive", { robot_id: "car", distance_cm })).envelope as any;
      await until("the first attempt to fail", () => s.events("esp32_attach_failed").length > 0);
      const [robot] = (await listed()).data.robots;
      expect(robot.link).toBe("offline");
      expect(robot.connect).toContain(`127.0.0.1:${port}`);
      expect(robot.connect).toContain("refused");

      served = await serveBoard(sim, { port });
      await until("the car online", online);
      expect((await drive(10)).data.reason).toBe("completed");

      const x = sim.world.pose.x;
      const going = drive(60);
      await until("the car moving", () => sim.world.pose.x > x + 2);
      await served.cut();
      const lost = await going;
      expect(lost).toMatchObject({ ok: false, error: { code: "robot_offline" } });
      expect(await online()).toBe(false);
      await sleep(300);
      const rest = sim.world.pose.x;
      await sleep(100);
      expect(sim.world.pose.x).toBe(rest); // the board braked by itself

      served = await serveBoard(sim, { port });
      await until("the car back", online);
      expect((await drive(-10)).data.reason).toBe("completed");
      expect(s.stdout.join("\n") + s.stderr.join("\n")).not.toContain(SECRET);
    } finally {
      await s.closeStdin();
      await served.cut();
    }
  }, 40_000);

  test("a robot another server took says so at once, not after the next attempt", async () => {
    const served = await serveBoard(board());
    const at = `127.0.0.1:${served.address.port}`;
    const config = loadConfig(["--esp32", CAR, "--address", at, "--token-file", KEY]);
    const servers: Fleet[] = [];
    try {
      for (let i = 0; i < 2; i++) {
        servers.push(await buildFleet(config, { log: () => {}, reconnectMs: 60_000 }));
        await until("online", async () => servers[i]!.robots[0]!.listing().link === "online");
      }
      await until("the first one offline", async () => servers[0]!.robots[0]!.listing().link === "offline");
      const { envelope } = await callTool(servers[0]!.robots, "list_robots", {});
      expect((envelope as any).data.robots[0].connect).toContain("another server drives this robot");
    } finally {
      for (const s of servers) await s.shutdown();
      await served.cut();
    }
  });

  test("two servers: the later one has the robot, the earlier one says so and waits, and has it back when that one ends", async () => {
    const sim = board();
    let connections = 0;
    const { link } = sim;
    sim.link = () => {
      connections++;
      return link.call(sim);
    };
    const served = await serveBoard(sim);
    const args = ["--esp32", CAR, "--address", `127.0.0.1:${served.address.port}`, "--token-file", KEY];
    const servers: Fleet[] = [];
    const start = async () => {
      servers.push(await buildFleet(loadConfig(args), { log: () => {}, reconnectMs: 100 }));
      return servers.at(-1)!;
    };
    const robot = async (f: Fleet) => ((await callTool(f.robots, "list_robots", {})).envelope as any).data.robots[0];
    const online = (f: Fleet) => async () => (await robot(f)).link === "online";
    const drive = async (f: Fleet) =>
      (await callTool(f.robots, "drive", { robot_id: "car", distance_cm: 10 })).envelope;
    try {
      const a = await start();
      await until("the first server online", online(a));
      const b = await start();
      await until("the second server online", online(b));
      await sleep(400); // the first one has asked again
      await until("the first server offline between its questions", async () => (await robot(a)).link === "offline");
      expect(await robot(a)).toMatchObject({
        connect: expect.stringMatching(/^esp32: another server drives this robot\. Nothing is wrong with it/),
      });
      const refused = (await drive(a)) as any;
      expect(refused.error.message).toContain("another server drives this robot");
      expect(refused.error.message).not.toContain("Check that the board is on");
      expect(((await drive(b)) as any).data.reason).toBe("completed");
      expect(await online(b)()).toBe(true);
      // a link that is cut comes back by itself, politely: nobody else has the board
      await servers.pop()!.shutdown();
      await until("the first server back", online(a));
      expect(((await drive(a)) as any).data.reason).toBe("completed");
      const before = connections;
      await sleep(500);
      expect(connections).toBe(before); // nobody fights over it
    } finally {
      for (const s of servers) await s.shutdown();
      await served.cut();
    }
  }, 20_000);

  test("a link the board does not know is dead costs one pause: its watchdog frees the place before the next hello", async () => {
    const sim = board();
    const { link } = sim;
    let first = true;
    sim.link = () => {
      const l = link.call(sim);
      if (!first) return l;
      first = false;
      return { ...l, close: async () => {} }; // the network never says that this one is gone
    };
    let served = await serveBoard(sim);
    const { port } = served.address;
    const log: string[] = [];
    const args = ["--esp32", CAR, "--address", `127.0.0.1:${port}`, "--token-file", KEY];
    const fleet = await buildFleet(loadConfig(args), { log: (ev) => log.push(ev) });
    const times = (ev: string) => log.filter((l) => l === ev).length;
    try {
      await until("online", () => times("esp32_ready") === 1);
      await served.cut();
      served = await serveBoard(sim, { port });
      await until("online again", () => times("esp32_ready") === 2);
      expect([times("esp32_gone"), times("esp32_attach_failed")]).toEqual([1, 0]);
    } finally {
      await fleet.shutdown();
      await served.cut();
    }
  }, 10_000);

  test("a token the board refuses is shown to it once, not at each attempt", async () => {
    const sim = board("the-token-of-another-board");
    let hellos = 0;
    const { link } = sim;
    sim.link = () => {
      hellos++;
      return link.call(sim);
    };
    const served = await serveBoard(sim);
    const log: string[] = [];
    const args = ["--esp32", CAR, "--address", `127.0.0.1:${served.address.port}`, "--token-file", KEY];
    const fleet: Fleet = await buildFleet(loadConfig(args), {
      log: (ev, fields) => log.push(JSON.stringify([ev, fields])),
      reconnectMs: 20,
    });
    try {
      await until("several attempts", () => log.filter((l) => l.includes("attach_failed")).length >= 4);
      expect(hellos).toBe(1);
      const [listing] = ((await callTool(fleet.robots, "list_robots", {})).envelope as any).data.robots;
      expect(listing).toMatchObject({ link: "offline", connect: expect.stringContaining("token") });
      expect(JSON.stringify(listing) + log.join()).not.toContain(SECRET);
    } finally {
      await fleet.shutdown();
      await served.cut();
    }
  });
});

describe("the twin of the example car", () => {
  const robot_id = "car-sim";
  const caller =
    (s: TestServer) =>
    async (name: string, args: Record<string, unknown> = {}) =>
      (await s.tool(name, { robot_id, ...args })).envelope as any;
  const near = (what: string, got: number, wanted: number, within: number) => {
    console.log(`${what}: ${got.toFixed(2)} for ${wanted} (within ${within.toFixed(2)})`);
    expect(Math.abs(got - wanted)).toBeLessThanOrEqual(within);
  };

  test("listed, described, and driven: 30 cm, 90 and -90 degrees, a square, and up to the wall", async () => {
    const s = await startServer(["--twin", CAR], VIRTUAL_TIME_MAIN);
    try {
      const call = caller(s);
      const pose = async () => {
        const { data } = await call("read_device", { device: "sim.world", channels: ["pose"] });
        const [x, y, th] = data.readings[0].value as [number, number, number];
        return { x, y, th };
      };
      const off = (deg: number) => deg - 360 * Math.round(deg / 360);
      const [listed] = ((await s.tool("list_robots")).envelope as any).data.robots;
      expect(listed).toMatchObject({ id: robot_id, backend: "sim", link: "online" });
      const { data: d } = await call("describe_robot");
      expect(d.devices.map((x: any) => x.id)).toEqual(
        expect.arrayContaining(["esp32.left", "esp32.right", "esp32.pair", "esp32.front", "esp32.gyro"]),
      );
      const { data: wheel } = await call("describe_device", { device: "esp32.left" });
      expect(wheel.channels[0]).toMatchObject({ name: "position_deg", unit: "deg", resolution: 18 });

      // the count's step at each end, and 2 % of slip that the room's noise takes from what the wheels say
      const straight = (cm: number) => 2 * STEP_CM + 0.02 * Math.abs(cm);
      // a turn ends by the gyro: two sigma of its scale error in the room (1.7 %), and what the brake is early or late
      const turning = (deg: number) => 0.034 * Math.abs(deg) + 1.5;
      let from = await pose();
      const ahead = await call("drive", { distance_cm: 30 });
      expect(ahead.data.reason).toBe("completed");
      near("drive 30, measured cm", ahead.data.measured.distance_cm, 30, STEP_CM);
      let to = await pose();
      near("drive 30, went cm", Math.hypot(to.x - from.x, to.y - from.y), 30, straight(30));
      for (const angle_deg of [90, -90]) {
        from = to;
        const turned = await call("turn", { angle_deg });
        expect(turned.data.reason).toBe("completed");
        near(`turn ${angle_deg}, measured deg`, turned.data.measured.heading_change_deg, angle_deg, 1.5);
        to = await pose();
        near(`turn ${angle_deg}, went deg`, off(to.th - from.th), angle_deg, turning(angle_deg));
      }
      expect((await call("drive", { distance_cm: -30 })).data.reason).toBe("completed");

      from = await pose();
      for (let side = 0; side < 4; side++) {
        expect((await call("drive", { distance_cm: 25 })).data.reason).toBe("completed");
        expect((await call("turn", { angle_deg: 90 })).data.reason).toBe("completed");
      }
      to = await pose();
      // opposite sides cancel what they share: two sides' ends each way, and a side leaning by the corners before it
      const lean = (25 * Math.PI * (1 + 2 + 3) * turning(90)) / 180 / 2;
      near("square of 25 cm, from its start cm", Math.hypot(to.x - from.x, to.y - from.y), 0, 2 * STEP_CM + lean);
      near("square of 25 cm, heading deg", off(to.th - from.th), 0, 4 * turning(90));

      const until_ = { device: "front", channel: "distance_cm", op: "lt", value: 20 };
      const wall = await call("drive", { distance_cm: 100, speed_pct: 20, until: until_ });
      expect(wall.data.reason).toBe("condition_met");
      const { data } = await call("read_device", { device: "front" });
      // one reading is up to 60 ms old and the brake takes 60 ms, at 14 cm/s; then the count's step
      near("until front < 20, stopped at cm", data.readings[0].value, 20, 0.06 * 2 * 14 + STEP_CM);
    } finally {
      await s.closeStdin();
    }
  }, 40_000);

  test("shut down, its board's time ends too: nothing of it keeps the process alive", async () => {
    const twinOf = loadConfig(["--twin", CAR]);
    const clock = new FakeClock();
    let naps = 0;
    const sleepOf = clock.sleep.bind(clock);
    clock.sleep = (ms, signal) => (naps++, sleepOf(ms, signal));
    const fleet = await buildFleet(twinOf, { log: () => {}, clock });
    await callTool(fleet.robots, "drive", { robot_id: "car-sim", distance_cm: 10 });
    await fleet.shutdown();
    await sleep(50);
    naps = 0;
    await sleep(50);
    expect(naps).toBe(0);
  });

  test("motors weaker than the file says: long slow moves arrive, and one that cannot start says what to raise", async () => {
    const car = JSON.parse(readFileSync(CAR, "utf8"));
    const on = async (
      dead_duty_pct: number,
      use: (move: (tool: string, args: any) => Promise<any>) => Promise<void>,
    ) => {
      const twin = { ...car.twin, esp32: { dead_duty_pct } };
      const config = loadConfig(["--twin", file("weak.json", { ...car, twin }), "--world", file("big.json", big)]);
      const fleet = await buildFleet(config, { log: () => {}, clock: new FakeClock() });
      const call = (tool: string, args: any) => callTool(fleet.robots, tool, { robot_id: "car-sim", ...args });
      await use(async (tool, args) => ((await call(tool, args)).envelope as any).data);
      await fleet.shutdown();
    };
    const room = JSON.parse(readFileSync(join(REPO, "apps", "local", "examples", "room.json"), "utf8"));
    const big = {
      ...room,
      arena: { width_cm: 600, height_cm: 600 },
      start: { x: 300, y: 300, heading_deg: 0 },
      points: [],
    };
    // moves of more than one operation of 3 s: the time ends some of them in the middle of a push
    for (const dead of [25, 35])
      await on(dead, async (move) => {
        for (const [tool, args] of [
          ["drive", { distance_cm: 60 }],
          ["drive", { distance_cm: -80 }],
          ["arc", { radius_cm: 20, angle_deg: 60, direction: "forward" }],
          ["arc", { radius_cm: 40, angle_deg: 60, direction: "backward" }],
        ] as const)
          expect((await move(tool, { ...args, speed_pct: 10 })).reason).toBe("completed");
      });
    await on(70, async (move) => {
      const { reason, problem } = await move("drive", { distance_cm: 20 });
      expect(reason).toBe("stalled");
      expect(problem).toContain("raise hardware.motors.left.min_duty_pct and hardware.motors.right.min_duty_pct");
      const args = { device: "esp32.left", command: "run_degrees", args: { degrees: 90, speed_pct: 20 } };
      expect((await move("command_device", args)).problem).toContain("raise hardware.motors.left.min_duty_pct)");
    });
  }, 30_000);

  test("in real time, a stop in the middle of a drive stops it there", async () => {
    const s = await startServer(["--twin", CAR], MAIN);
    try {
      const call = caller(s);
      const going = call("drive", { distance_cm: 40, speed_pct: 20 });
      const position = async () =>
        (await call("read_device", { device: "esp32.left", channels: ["position_deg"] })).data.readings[0].value;
      await until("the car moving", async () => (await position()) >= 36);
      const stopped = await call("stop");
      expect(stopped).toMatchObject({ ok: true, data: { motors_stopped: true } });
      const cut = await going;
      expect(cut.data.reason).toBe("preempted");
      expect(cut.data.measured.distance_cm).toBeLessThan(30);
      const at = await position();
      await sleep(200);
      expect(await position()).toBe(at);
    } finally {
      await s.closeStdin();
    }
  }, 20_000);
});
