// Where a robot's runtime comes from. Each source hands a runtime to a LocalRobot:
//   twin              the family's simulated device with its real provider, and SimWorldProvider, built at start
//   a driver's id     a robot on hardware: its driver (drivers/) attaches it when the hardware answers
//   pages             the page hub alone: a robot with no body, online from start
// With pages enabled, every robot's runtime gets that robot's page hub as its last provider; the hub outlives the
// runtimes, so a runtime built again (the bridge page opened the EV3 again) finds the pages' devices where they were.
import type { Provider } from "../../../packages/protocol/types";
import { RESERVED_PAGE_NAMES } from "../../../packages/protocol/validate";
import { PageHub, type PageHubOptions } from "../../../packages/page-hub/hub";
import type { Clock } from "../../../packages/runtime/clock";
import { createRuntime, type LocalRuntime } from "../../../packages/runtime/runtime";
import { SimWorldProvider } from "../../../packages/sim-world/world-provider";
import { buildPeripheralPage } from "../../peripheral-page/page-build";
import type { BodyName } from "../../twin-view/src/messages";
import { greet, type Log } from "./attach";
import type { LocalConfig } from "./config";
import { DRIVERS } from "./drivers";
import {
  driverById,
  familiesOf,
  familyOf,
  type FamilyTwin,
  type Registry,
  type TwinBody,
  type TwinSource,
  type TwinView,
} from "./drivers/driver";
import type { BridgePageFiles, BridgeServer } from "./hid-bridge";
import { prepareLan, type LanDeps, type LanSetup } from "./lan";
import { servePages, type PagesServer, type PageTimes } from "./pages";
import { LocalRobot, type LoopEndLine } from "./robot";
import { withBuild } from "./twin-build";

export interface Fleet {
  robots: LocalRobot[];
  /** Each twin by robot id, for the 3D view and the tests: its simulated body, and the model that draws it. */
  twins: Map<string, { host: TwinBody["host"]; view?: TwinView; body?: BodyName }>;
  /** The world provider of each twin, by robot id (the 3D view hears its speaker). */
  sims: Map<string, SimWorldProvider>;
  bridge: BridgeServer | null;
  /** What each robot on hardware asks of the person at the terminal. */
  notices: string[];
  /** The page listener; null when pages are off. */
  pages: PagesServer | null;
  /** What --lan chose: the address, the name and where the certificate came from; null without --lan. */
  lan: LanSetup | null;
  /** The page hub of each robot, by robot id, when pages are on. */
  hubs: Map<string, PageHub>;
  /** The time source the twins were built on: "virtual" for an injected clock (tests), else "real". */
  clock: "real" | "virtual";
  /** Stops every robot that can be reached, then closes links. One entry per robot: null = no link to stop through. */
  shutdown(): Promise<{ robot_id: string; motors_stopped: boolean | null }[]>;
}

/** The robot's page hub, last of its providers, when pages are on. */
const last = (hub?: PageHub): Provider[] => (hub ? [hub] : []);

/** A twin of the family `kind`: its simulated body, the world around it and the runtime on both. `clock`: the one time
 * source of all three. Default: each runs on real time. `hub`: the robot's page hub, when pages are on. */
export function startTwin<B extends TwinBody>(
  kind: Omit<FamilyTwin, "build"> & { build(...a: Parameters<FamilyTwin["build"]>): B },
  s: TwinSource,
  clock?: Clock,
  hub?: PageHub,
): B & { runtime: LocalRuntime; sim: SimWorldProvider } {
  const time = clock && { now: () => clock.now(), sleep: (ms: number) => clock.sleep(ms) };
  const body = kind.build(s, time);
  const sim = new SimWorldProvider({
    host: body.host,
    // the rooms of its world's folder by name, its own as it started (with the build already in place)
    worlds: { ...s.worlds, [body.host.world.cfg.name]: s.world },
    // a room loaded later, by name or as JSON, gets this robot's build as the one it started in did
    prepare: (w) => withBuild(w, s.build ?? null, s.robot, { robot: s.id, world: "load_world" }, kind),
    seed: s.seed,
    ...(time && { now: time.now }),
  });
  const runtime = createRuntime({
    profile: { ...s.robot.profile, id: s.id },
    // sim first, so the runtime's backend is "sim"
    providers: [sim, ...body.providers, ...last(hub)],
    ...(clock && { clock }),
  });
  return { ...body, runtime, sim };
}

export interface FleetOptions {
  log: Log;
  /** The registry the config was read with. Default: the server's own. */
  drivers?: Registry;
  /** The files of a driver's page; built when absent. */
  page?: BridgePageFiles;
  /** Port 0 (tests) takes any free port. */
  port?: number;
  /** Pause before an ev3dev link that closed is opened again, and between attempts, ms. Default 2000. */
  reconnectMs?: number;
  /** Time source of every twin (see startTwin). Default: real time. */
  clock?: Clock;
  /** Port of the page listener; 0 (tests) takes any free port. Default: the config's. */
  pagePort?: number;
  /** Shorter times of the page state machine and the hub (tests). */
  pageTimes?: Partial<PageTimes>;
  pageHub?: PageHubOptions;
  /** What `--lan` takes from the network, the clock and the disk (tests replace them). */
  lan?: LanDeps;
}

/**
 * Builds every robot of the config. A twin is online when this returns. A robot on hardware starts offline with
 * its `connect` hint and comes online when its hardware answers: an ev3dev brick through attempts that run by
 * themselves, a stock EV3 when a person opens it on the bridge page.
 */
export async function buildFleet(config: LocalConfig, o: FleetOptions): Promise<Fleet> {
  const drivers = o.drivers ?? DRIVERS;
  const robots: LocalRobot[] = [];
  const notices: string[] = [];
  const twins: Fleet["twins"] = new Map();
  const sims = new Map<string, SimWorldProvider>();
  const closers: (() => Promise<void> | void)[] = [];
  // run before anything else at shutdown: a source stops bringing its robot back
  const enders: (() => void)[] = [];
  let bridge: BridgeServer | null = null;
  // pages: one hub per robot, and the listener the pages join through
  const hubs = new Map<string, PageHub>();
  // --lan: the interface and the certificate first, so that a start that cannot have them binds nothing
  const lan: LanSetup | undefined = config.pages?.lan ? await prepareLan(config.pages.lan, o.lan) : undefined;
  if (config.pages) for (const s of config.robots) hubs.set(s.id, new PageHub(o.pageHub));
  const byId = new Map<string, LocalRobot>();
  const pages = config.pages
    ? servePages(hubs, o.pagePort ?? config.pages.port, {
        page: await buildPeripheralPage(),
        log: o.log,
        times: o.pageTimes,
        reserved: [...new Set([...RESERVED_PAGE_NAMES, ...familiesOf(drivers).map((f) => f.provider)])],
        ...(lan ? { lan } : {}),
        ...(config.pages.origin ? { origin: config.pages.origin } : {}),
        ...(config.pages.ext ? { ext: config.pages.ext } : {}),
        // the runtime scans again when a hub announces a change; a robot offline has no registry to wait for
        scanned: async (id) => void (await byId.get(id)?.runtime()?.ready()),
      })
    : null;
  if (pages) closers.push(() => pages.stop());
  const pageHooks = (id: string) => (pages ? { join: () => pages.join(id), view: () => pages.view(id) } : undefined);
  const transitions = (id: string) => (fsm: string, from: string, to: string, why: string) =>
    o.log(fsm, { robot_id: id, from, to, why });
  const cancels = (id: string) => (tool: string, moving: boolean) =>
    o.log("cancelled", { robot_id: id, tool, action: moving ? "stop" : "abort" });
  const loopEnds = (line: LoopEndLine) => o.log("loop_end", { ...line });

  for (const s of config.robots) {
    const make = (more: { connect?: string; clock?: Clock } = {}) =>
      new LocalRobot({
        id: s.id,
        name: s.name,
        onTransition: transitions(s.id),
        onCancel: cancels(s.id),
        onLoopEnd: loopEnds,
        pages: pageHooks(s.id),
        ...more,
      });
    if (s.source === "pages") {
      const robot = make();
      const profile = { ...s.profile, id: s.id };
      await robot.attach(createRuntime({ profile, providers: [hubs.get(s.id)!] }));
      robots.push(robot);
    } else if (s.source === "twin") {
      const robot = make({ ...(o.clock && { clock: o.clock }) });
      const family = familyOf(drivers, s.robot, s.id);
      if (!family.twin) throw new Error(`${s.id}: a robot of driver "${family.id}" has no simulated twin`);
      const { runtime, host, view, sim, close } = startTwin(family.twin, s, o.clock, hubs.get(s.id));
      await robot.attach(runtime);
      await greet(robot, family.screen, o.log);
      twins.set(s.id, { host, view, body: family.twin.body });
      if (close) closers.push(close);
      sims.set(s.id, sim);
      robots.push(robot);
    } else {
      const a = await driverById(drivers, s.source).attach(s, {
        robot: (connect) => make({ connect }),
        lent: last(hubs.get(s.id)),
        log: o.log,
        reconnectMs: o.reconnectMs,
        port: o.port ?? config.port,
        page: o.page,
      });
      if (a.end) enders.push(a.end);
      closers.push(a.close);
      if (a.bridge) bridge = a.bridge;
      if (a.notice !== undefined) notices.push(a.notice);
      robots.push(a.robot);
    }
  }

  for (const r of robots) byId.set(r.id, r);
  return {
    robots,
    twins,
    sims,
    bridge,
    notices,
    pages,
    lan: lan ?? null,
    hubs,
    clock: o.clock ? "virtual" : "real",
    async shutdown() {
      // every robot refuses calls before the first stop is issued
      for (const end of enders) end();
      for (const r of robots) r.beginShutdown();
      const out = await Promise.all(robots.map(async (r) => ({ robot_id: r.id, motors_stopped: await r.shutdown() })));
      for (const close of closers) await Promise.resolve(close()).catch(() => {});
      return out;
    },
  };
}
