// The registry (src/drivers/driver.ts): a family the server has never seen (toy.ts) is configured, runs, has a twin
// and shows in the help and the doctor through the registry alone; and the neutral modules name no driver.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EXAMPLE, loadConfig, REPO, usage, type LocalConfig } from "../src/config";
import { doctor, realProbes } from "../src/doctor";
import { DRIVERS } from "../src/drivers";
import { familiesOf } from "../src/drivers/driver";
import { addCommand } from "../src/print-add";
import { buildFleet, type Fleet } from "../src/sources";
import { callTool } from "../src/tools";
import { until } from "./client";
import { fakePage } from "./pages";
import { TOY_FILE, WITH_TOY } from "./toy";

const tmp = mkdtempSync(join(tmpdir(), "spinecord-drivers-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
const file = (name: string, json: unknown): string => {
  const path = join(tmp, name);
  writeFileSync(path, JSON.stringify(json));
  return path;
};
const TOY = file("toy.json", TOY_FILE);
const load = (...argv: string[]): LocalConfig => loadConfig(argv, WITH_TOY);
const loading =
  (...argv: string[]) =>
  () =>
    load(...argv);

async function running(config: LocalConfig, use: (fleet: Fleet, tool: Tool) => Promise<void>): Promise<void> {
  const fleet = await buildFleet(config, { log: () => {}, drivers: WITH_TOY, pagePort: 0 });
  try {
    await use(fleet, async (name, args = {}) => (await callTool(fleet.robots, name, args)).envelope as any);
  } finally {
    await fleet.shutdown();
  }
}
type Tool = (name: string, args?: Record<string, unknown>) => Promise<any>;

describe("a family only the registry knows", () => {
  test("--robot runs it, with its driver's flags: listed offline with its hint, then online and moving", async () => {
    const config = load("--robot", TOY, "--wire", "shelf 2", "--toy-key", "keys/toy.pem");
    expect(config.robots).toMatchObject([
      { source: "toy-wire", id: "spinner", name: "Trompo", address: "shelf 2", key: join(REPO, "keys", "toy.pem") },
    ]);
    await running(config, async (fleet, tool) => {
      expect(fleet.notices).toEqual(["the toy is at shelf 2"]);
      expect(fleet.robots[0]!.listing().connect).toBe("Switch on the toy at shelf 2.");
      await until("the toy online", () => fleet.robots[0]!.listing().link === "online");
      const { data } = await tool("list_robots");
      expect(data.robots).toMatchObject([{ id: "spinner", name: "Trompo", backend: "toy-stock", link: "online" }]);
      expect((await tool("describe_robot", { robot_id: "spinner" })).data.roles).toEqual({ wheels: "toy.pair" });
      const moved = await tool("drive", { robot_id: "spinner", distance_cm: 3, speed_pct: 50 });
      expect(moved).toMatchObject({ ok: true, data: { reason: "completed" } });
    });
  });

  test("--twin runs its twin in any room, its own section merged in, also into a room loaded later", async () => {
    const config = load("--twin", TOY);
    expect(config.robots).toMatchObject([
      { source: "twin", id: "spinner-sim", build: { drive: { axle_track_cm: 13 } } },
    ]);
    const { extensions } = (config.robots[0] as { world: any }).world;
    expect(extensions.toy).toEqual({ lights: 3 });
    await running(config, async (fleet, tool) => {
      const robot_id = "spinner-sim";
      expect((await tool("list_robots")).data.robots).toMatchObject([{ id: robot_id, backend: "sim", link: "online" }]);
      expect(await tool("drive", { robot_id, distance_cm: 3 })).toMatchObject({ ok: true });
      const args = { map: "room" };
      const loaded = await tool("command_device", { robot_id, device: "sim.world", command: "use_map", args });
      expect(loaded.ok).toBe(true);
      expect(fleet.twins.get(robot_id)!.view).toBeUndefined();
      expect(fleet.sims.has(robot_id)).toBe(true);
    });
  });

  test("a config file takes source robot, and its driver's own source, with the driver's fields", () => {
    const at = (robots: unknown[]) => load("--config", file("c.json", { robots }));
    const { robots } = at([
      { source: "robot", robot: "toy.json", address: "a" },
      { source: "toy-wire", robot: "toy.json", address: "b", id: "second" },
      { source: "robot", robot: EXAMPLE.robot },
    ]);
    expect(robots.map((r) => [r.source, r.id])).toEqual([
      ["toy-wire", "spinner"],
      ["toy-wire", "second"],
      ["ev3", "r1"],
    ]);
    expect(() => at([{ source: "robot", robot: "toy.json" }])).toThrow("robots[0].address must be a string");
    expect(() => at([{ source: "ev3", robot: "toy.json" }])).toThrow("robots[0].robot");
  });

  test("a field of another driver in an entry is refused, whatever its source", () => {
    const at = (entry: object) => () => load("--config", file("c.json", { robots: [entry] }));
    const ev3 = { robot: EXAMPLE.robot };
    const ssh = { host: "h", user: "robot" };
    expect(at({ ...ev3, source: "robot", ssh, install_bridge: true })).toThrow(
      'robots[0].ssh is not a field of a robot of driver "ev3" (source, robot, id): remove it, or correct source',
    );
    expect(at({ ...ev3, source: "ev3", install_bridge: true })).toThrow("robots[0].install_bridge is not a field");
    expect(at({ source: "robot", robot: "toy.json", address: "a", ssh })).toThrow(
      'robots[0].ssh is not a field of a robot of driver "toy-wire" (source, robot, id, address)',
    );
    expect(at({ ...ev3, source: "twin", world: EXAMPLE.world, sead: 3 })).toThrow(
      'robots[0].sead is not a field of a robot of source "twin" (source, robot, id, world, seed)',
    );
    expect(at({ source: "pages", robot: EXAMPLE.pages, seed: 3 })).toThrow("robots[0].seed is not a field");
    expect(at({ ...ev3, source: "ev3dev", ssh, install_bridge: true, id: "a" })).not.toThrow();
  });

  test("the help, the doctor and --print-add know it", async () => {
    const help = usage(WITH_TOY);
    expect(help).toContain("(ev3, toy; absent: ev3)");
    expect(help).toContain("  --toy-wire <robot.json>        a toy on a wire\n    --wire <where> ");
    expect(help).toContain('{"source": "toy-wire", "robot": path, "address": s},');
    expect(help).toContain('A robot file of driver "toy" is {driver, hardware: {wheels}, profile, pair}.');
    const robotArgs = ["--robot", TOY, "--wire", "a", "--twin", TOY];
    const { lines, code } = await doctor(
      { robotArgs, assistant: false, filesOnly: true, drivers: WITH_TOY },
      realProbes(),
    );
    expect(code).toBe(0);
    expect(lines.map((l) => [l.status, l.check, l.reason])).toEqual([
      ["ok", "robots", "toy-wire spinner, twin spinner-sim"],
      ["ok", "twin spinner-sim", "a toy with 3 lights"],
      ["warn", "lights spinner-sim", "they are bright"],
      ["warn", "draft spinner-sim", "2 unconfirmed (2 change how it moves): port right_motor; front"],
    ]);
    const args = ["--robot", "toy.json", "--toy-key=k.pem", "--wire", "a"];
    expect(addCommand({ platform: "linux", repo: "/r", args }, "/home/x", WITH_TOY)).toEndWith(
      '--robot "/r/toy.json" --toy-key "/r/k.pem" --wire a',
    );
  });

  test("no page takes the name of its provider", async () => {
    await running(load("--twin", TOY, "--pages"), async (fleet) => {
      const url = fleet.pages!.url;
      expect(await (await fetch(url)).text()).toContain('<meta name="spinecord-reserved" content="ev3 sim toy">');
      const page = await fakePage({ url, robot: "pages", name: "toy" });
      expect((await page.closed).reason).toBe('name "toy" is reserved for the robot\'s own devices');
    });
  });
});

describe("refused at start", () => {
  test("a file of another family, naming both ways to fix it", () => {
    const wrong = loading("--ev3", TOY);
    expect(wrong).toThrow(`--ev3 ${TOY}: this file is of driver "toy", and ev3 drives robots of "ev3"`);
    expect(wrong).toThrow(`start it with --robot ${TOY}`);
    expect(wrong).toThrow('correct "driver" in the file');
    expect(loading("--toy-wire", EXAMPLE.robot, "--wire", "a")).toThrow('this file is of driver "ev3"');
  });
  test("a driver no one has, or the name of a way to reach a family", () => {
    const of = (driver: unknown) => loading("--robot", file("d.json", { ...TOY_FILE, driver }));
    expect(of("boat")).toThrow('driver "boat" is not a robot family of this server (ev3, toy)');
    expect(of("ev3dev")).toThrow('a way to reach the family "ev3", chosen with --ev3dev');
    expect(of(3)).toThrow("driver must be a non-empty string");
    expect(() => loadConfig(["--robot", TOY])).toThrow(
      `driver "toy" is not a robot family of this server (${familiesOf(DRIVERS)
        .map((f) => f.id)
        .join(", ")})`,
    );
  });
  test("a driver's flag without a robot of that driver, and two robots its flags would hold for", () => {
    expect(loading("--twin", TOY, "--wire", "a")).toThrow("--wire needs --toy-wire");
    expect(loading("--robot", TOY, "--wire", "a", "--port", "9001")).toThrow("--port needs --ev3");
    expect(loading("--robot", TOY, "--toy-wire", TOY, "--wire", "a")).toThrow("their flags would hold for both");
    expect(loading("--robot", TOY)).toThrow("a toy needs --wire");
  });
  test("its file's own parts are checked by its family, the shared ones as every family's", () => {
    const of = (over: object) => loading("--twin", file("w.json", { ...TOY_FILE, ...over }));
    expect(of({ hardware: {} })).toThrow("hardware.wheels must be a number > 0");
    expect(of({ wheels: 3 })).toThrow("wheels is not a part of a robot file");
    expect(of({ twin: { ev3: {} } })).toThrow("twin.ev3 is not a part of twin (body, toy, view, drive, unconfirmed)");
    expect(of({ twin: { toy: { lights: 0 } } })).toThrow("twin.toy.lights must be a number > 0");
    expect(of({ twin: { ...TOY_FILE.twin, unconfirmed: ["S4"] } })).toThrow(
      '"S4" is not one of left_motor, right_motor',
    );
    expect(of({ twin: { ...TOY_FILE.twin, body: { front_cm: -1 } } })).toThrow("twin.body.front_cm");
  });
  test("left_right without a pair, in a family whose files have one; another family says it freely", () => {
    const unconfirmed = ["left_right"];
    const { pair: _, ...single } = JSON.parse(readFileSync(EXAMPLE.robot, "utf8"));
    delete single.profile.drivetrain;
    expect(loading("--twin", file("single.json", { ...single, twin: { unconfirmed } }))).toThrow(
      "this file has no pair",
    );
    const { pair: __, ...boat } = TOY_FILE;
    const { drivetrain: ___, ...profile } = boat.profile;
    const pairless = WITH_TOY.map((d) =>
      d.family.id === "toy" ? { ...d, family: { ...d.family, keys: ["hardware"] } } : d,
    );
    const path = file("boat.json", { ...boat, profile, twin: { toy: { lights: 1 }, unconfirmed } });
    expect(loadConfig(["--twin", path], pairless).robots).toMatchObject([{ unconfirmed }]);
  });
  test("--view of a twin the 3D page has no body for", () => {
    expect(loading("--twin", TOY, "--view")).toThrow('no body for a robot of driver "toy"');
  });
  test("a driver whose flag means something already", () => {
    const again = { ...WITH_TOY.at(-1)!, id: "toy-air", flags: { port: { type: "string" as const } } };
    expect(() => loadConfig([], [...WITH_TOY, again])).toThrow("driver toy-air: --port is already a flag");
  });
});

describe("the EV3 through --robot", () => {
  test("is the robot --ev3 starts, with the driver absent or named, and takes --port", () => {
    const { driver: _, ...named } = { driver: "", ...JSON.parse(readFileSync(EXAMPLE.robot, "utf8")) };
    const direct = loadConfig(["--ev3", "--port", "9001"]);
    expect(loadConfig(["--robot", EXAMPLE.robot, "--port", "9001"])).toEqual(direct);
    const path = file("named.json", { ...named, driver: "ev3" });
    const [robot]: unknown[] = loadConfig(["--robot", path]).robots;
    expect(robot).toEqual({
      ...(direct.robots[0] as object),
      robot: { ...(direct.robots[0] as any).robot, driver: "ev3" },
    });
    for (const argv of [
      ["--ev3", path],
      ["--twin", path],
      ["--ev3dev", path, "--ssh", "robot@h"],
    ])
      expect(() => loadConfig(argv)).not.toThrow();
  });
});

test("no code outside src/drivers names a driver, a family or a driver's flag", () => {
  const words = [...DRIVERS.flatMap((d) => [d.id, ...Object.keys(d.flags)]), ...familiesOf(DRIVERS).map((f) => f.id)];
  const quoted = new RegExp(`["'\`](--)?(${[...new Set(words)].join("|")})["'\`]`);
  const found: string[] = [];
  for (const dir of [join(REPO, "apps", "local", "src"), join(REPO, "apps", "peripheral-page", "src")])
    for (const f of readdirSync(dir).filter((n) => n.endsWith(".ts")))
      readFileSync(join(dir, f), "utf8")
        .split("\n")
        .forEach((line, i) => {
          if (quoted.test(line) && !/^\s*(\/\/|\*|\/\*)/.test(line)) found.push(`${f}:${i + 1}: ${line.trim()}`);
        });
  expect(found).toEqual([]);
});
