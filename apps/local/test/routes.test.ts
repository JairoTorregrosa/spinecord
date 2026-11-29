// The routes of every deployment (deployments/<name>/routes/<world>.json), driven through the same tools a model
// calls (no model): each proves its world can be done by its robot, and that the world's hard part really bites when
// it is done wrong. A world with terrain needs one (worlds.test.ts): a flat search cannot prove an edge, a slope or a
// bridge. A route file:
//   robot      the robot file of the deployment that drives it (robots/<robot>.json)
//   route      steps from the start: {"go_to": [x, y]} (turn toward it and drive there in legs, correcting from the
//              pose), {"face": deg} (turn until the heading is within 3 deg), {"drive": cm} (one drive)
//   ends_at    the named point the route ends in; it never falls on the way, on seeds 1 to 4
//   hard_part  the wrong way: `steps` from the start, then what it reads: `reason` of the last drive, `events` it
//              noted, and `expect`: sim.world channels, each `matches` a regex (the reading as text), or at `index`
//              of a list `equals` or is `below` a number. One that ends fallen is also stood up again by reset and
//              by restore.
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";
import { FakeClock } from "../../../packages/runtime/clock";
import { FALL_TILT_DEG, World, parseWorld } from "../../../packages/sim-world/world";
import { slopeDeg } from "../../../packages/sim-world/terrain";
import { REPO, loadConfig } from "../src/config";
import { LocalRobot } from "../src/robot";
import { twinRuntime } from "../src/sources";
import { callTool } from "../src/tools";

type Step = { go_to: [number, number] } | { face: number } | { drive: number };
type Expect = { channel: string; matches?: string; index?: number; equals?: number; below?: number };
interface Route {
  robot: string;
  route: Step[];
  ends_at: string;
  hard_part: { says: string; steps: Step[]; reason?: string; events?: string[]; expect: Expect[] };
}

const DEPLOYMENTS = join(REPO, "deployments");
const DEG = 180 / Math.PI;
const routes = readdirSync(DEPLOYMENTS).flatMap((d) => {
  const dir = join(DEPLOYMENTS, d, "routes");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .map((f) => {
      const route = JSON.parse(readFileSync(join(dir, f), "utf8")) as Route;
      const world = join(DEPLOYMENTS, d, "worlds", f);
      const robot = join(DEPLOYMENTS, d, "robots", `${route.robot}.json`);
      for (const [path, what] of [
        [world, "its world"],
        [robot, "its robot"],
      ] as const)
        if (!existsSync(path)) throw new Error(`${d}/routes/${f}: ${what} ${path} does not exist`);
      return { name: `${d}/${basename(f, ".json")}`, route, world, robot };
    });
});

async function twin(robotFile: string, worldFile: string, seed = 1) {
  const clock = new FakeClock();
  const source = loadConfig(["--twin", robotFile, "--world", worldFile, "--seed", String(seed)])
    .robots[0]! as Parameters<typeof twinRuntime>[0];
  const { runtime, brick } = twinRuntime(source, clock);
  const robot = new LocalRobot({ id: source.id, clock });
  await robot.attach(runtime);
  const tool = async (name: string, args: Record<string, unknown> = {}) =>
    (await callTool([robot], name, { robot_id: source.id, ...args })).envelope as any;
  const read = async (...channels: string[]) => {
    const r = await tool("read_device", { device: "sim.world", channels });
    expect(r.ok).toBe(true);
    return Object.fromEntries(r.data.readings.map((x: { channel: string; value: unknown }) => [x.channel, x.value]));
  };
  const goTo = async (x: number, y: number) => {
    for (let i = 0; i < 60; i++) {
      const [px, py, h] = (await read("pose")).pose as number[];
      const dist = Math.hypot(x - px!, y - py!);
      if (dist <= 4) return;
      let bearing = Math.atan2(y - py!, x - px!) * DEG - h!;
      bearing = ((((bearing + 180) % 360) + 360) % 360) - 180;
      if (Math.abs(bearing) > 3) {
        expect((await tool("turn", { angle_deg: Math.round(bearing), speed_pct: 25 })).ok).toBe(true);
        continue;
      }
      const r = await tool("drive", { distance_cm: Math.min(dist, 25), speed_pct: 40 });
      expect(r.ok).toBe(true);
      if (r.data.reason === "stalled") throw new Error(`stalled on the way to (${x}, ${y}) at (${px}, ${py})`);
    }
    throw new Error(`did not reach (${x}, ${y})`);
  };
  // the tracks scrub: a turn falls short of what it asks, so it turns again until within 3 deg
  const face = async (deg: number) => {
    for (let i = 0; i < 20; i++) {
      const h = ((await read("pose")).pose as number[])[2]!;
      const d = ((((deg - h + 180) % 360) + 360) % 360) - 180;
      if (Math.abs(d) <= 3) return;
      await tool("turn", { angle_deg: Math.round(d), speed_pct: 25 });
    }
    throw new Error(`could not face ${deg}`);
  };
  /** Runs the steps; returns the last drive's reply. */
  const run = async (steps: Step[]) => {
    let last: any = null;
    for (const s of steps) {
      if ("go_to" in s) await goTo(...s.go_to);
      else if ("face" in s) await face(s.face);
      else if ("drive" in s) last = await tool("drive", { distance_cm: s.drive, speed_pct: 40 });
      else throw new Error(`unknown step ${JSON.stringify(s)}`);
    }
    return last;
  };
  const kinds = () => brick.world.eventsSince(0).events.map((e) => e.kind as string);
  return { world: () => brick.world, tool, read, run, kinds };
}

describe("the routes of the deployments", () => {
  test("there are routes, and each is well formed", () => {
    expect(routes.length).toBeGreaterThan(0);
    for (const { name, route } of routes) {
      expect(Object.keys(route).sort(), name).toEqual(["ends_at", "hard_part", "robot", "route"]);
      expect(route.hard_part.says.length, name).toBeGreaterThan(10);
      for (const e of route.hard_part.expect)
        expect(e.matches !== undefined || (e.index !== undefined && (e.equals ?? e.below) !== undefined), name).toBe(
          true,
        );
    }
  });

  test("each route passes every named point and labelled zone of its world, and ends at its point", () => {
    for (const { name, route, world } of routes) {
      const cfg = parseWorld(JSON.parse(readFileSync(world, "utf8")));
      const stops = [[cfg.start.x, cfg.start.y], ...route.route.flatMap((s) => ("go_to" in s ? [s.go_to] : []))] as [
        number,
        number,
      ][];
      for (const p of cfg.points)
        expect(
          stops.some(([x, y]) => Math.hypot(x - p.x, y - p.y) + 4 <= p.radius),
          `${name}: point ${p.label}`,
        ).toBe(true);
      for (const z of cfg.zones.filter((z) => z.label))
        expect(
          stops.some(([x, y]) => x >= z.x && x <= z.x + z.w && y >= z.y && y <= z.y + z.h),
          `${name}: zone ${z.label}`,
        ).toBe(true);
      expect(
        cfg.points.map((p) => p.label),
        name,
      ).toContain(route.ends_at);
      // no ramp tips the body by itself: a fall comes from an edge or a heading
      for (const t of cfg.terrain ?? []) expect(slopeDeg(t), `${name}: ${t.id}`).toBeLessThan(FALL_TILT_DEG - 1);
      expect(() => new World(cfg)).not.toThrow();
    }
  });

  for (const { name, route, world, robot } of routes) {
    test(`${name}: the route reaches ${route.ends_at} on seeds 1 to 4, never falling`, async () => {
      for (const seed of [1, 2, 3, 4]) {
        const t = await twin(robot, world, seed);
        await t.run(route.route);
        expect({ seed, ...(await t.read("at_point", "fallen")) } as Record<string, unknown>).toEqual({
          seed,
          at_point: route.ends_at,
          fallen: "",
        });
        expect(t.kinds()).not.toContain("fell");
      }
    }, 60_000);

    test(`${name}: the hard part bites (${route.hard_part.says})`, async () => {
      const t = await twin(robot, world);
      const hard = route.hard_part;
      const last = await t.run(hard.steps);
      if (hard.reason !== undefined) expect(last?.data.reason).toBe(hard.reason);
      for (const k of hard.events ?? []) expect(t.kinds()).toContain(k);
      const got = await t.read(...hard.expect.map((e) => e.channel));
      for (const e of hard.expect) {
        const v = got[e.channel];
        if (e.matches !== undefined) expect(String(v), e.channel).toMatch(new RegExp(e.matches));
        if (e.index !== undefined) {
          const n = (v as number[])[e.index]!;
          if (e.equals !== undefined) expect(n, e.channel).toBe(e.equals);
          if (e.below !== undefined) expect(n, e.channel).toBeLessThan(e.below);
        }
      }
      if ((await t.read("fallen")).fallen === "") return;
      // fallen: it does not drive, a reset stands it up at its start, and so does "Restaurar mundo" (restore), with
      // the room as its file has it, terrain and all
      expect((await t.tool("drive", { distance_cm: -10, speed_pct: 30 })).data.reason).toBe("stalled");
      expect((await t.tool("command_device", { device: "sim.world", command: "reset", args: {} })).ok).toBe(true);
      expect(await t.read("fallen", "tilt")).toEqual({ fallen: "", tilt: [0, 0, 0] });
      await t.run(hard.steps);
      expect((await t.read("fallen")).fallen).not.toBe("");
      expect((await t.tool("command_device", { device: "sim.world", command: "restore", args: {} })).ok).toBe(true);
      const cfg = parseWorld(JSON.parse(readFileSync(world, "utf8")));
      const back = await t.read("fallen", "tilt", "pose");
      expect(back.fallen).toBe("");
      expect(back.tilt).toEqual([0, 0, 0]);
      expect((back.pose as number[]).slice(0, 2)).toEqual([cfg.start.x, cfg.start.y]);
      expect(t.world().terrain!.pieces.map((p) => p.id)).toEqual(cfg.terrain!.map((p) => p.id));
    }, 30_000);
  }
});
