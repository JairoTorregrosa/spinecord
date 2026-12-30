// A robot family no package has: a toy base in memory, registered through the same interface as the real ones. Its
// driver is named apart from its family, as `ev3dev` is from `ev3`.
import { fieldReaders, parseProfile, type RobotFileBase } from "../../../packages/protocol/robot-file";
import { realClock } from "../../../packages/runtime/clock";
import { MockProvider } from "../../../packages/runtime/mock";
import { createRuntime } from "../../../packages/runtime/runtime";
import { World, parseWorld } from "../../../packages/sim-world/world";
import { keepAttached } from "../src/attach";
import type { Driver, HardwareSource, Registry, RobotFamily } from "../src/drivers/driver";
import { ev3 } from "../src/drivers/ev3";
import { ev3dev } from "../src/drivers/ev3dev";

interface ToyFile extends RobotFileBase {
  hardware: { wheels: number };
}
export interface ToySource extends HardwareSource {
  source: "toy-wire";
  address: string;
  key?: string;
}

const lights = (v: unknown, where: string): number =>
  fieldReaders(where).positive(fieldReaders(where).obj(v, "twin.toy").lights, "twin.toy.lights");

const family: RobotFamily = {
  id: "toy",
  provider: "toy",
  keys: ["hardware", "pair"],
  hardware: ["wheels"],
  help: { shape: "{driver, hardware: {wheels}, profile, pair}", notes: "It exists in tests only." },
  parse(raw, where): ToyFile {
    const { obj, positive } = fieldReaders(where);
    const root = obj(raw, "the file");
    return {
      hardware: { wheels: positive(obj(root.hardware, "hardware").wheels, "hardware.wheels") },
      profile: parseProfile(root.profile, where, { pair: root.pair !== undefined, device: "toy.gyro" }),
    };
  },
  twin: {
    section: "toy",
    parts: ["left_motor", "right_motor"],
    view: false,
    check: (twin, where) => void (twin.toy !== undefined && lights(twin.toy, where)),
    fit(world, _robot, at) {
      if ((world.extensions as Record<string, unknown> | undefined)?.toy === undefined)
        throw new Error(`${at.robot}: a toy's twin needs twin.toy`);
      return world;
    },
    build(s, time) {
      let world = new World(parseWorld(s.world), s.seed);
      const clock = time ? { ...realClock, ...time } : realClock;
      return {
        host: {
          get world() {
            return world;
          },
          tick() {},
          setWorld: (w) => void (world = w),
        },
        providers: [(limits) => new MockProvider({ id: "toy", clock, max_speed_pct: limits.max_speed_pct })],
      };
    },
    describe: (s) => `a toy with ${lights(parseWorld(s.world).extensions.toy, s.id)} lights`,
    warnings: () => [{ check: "lights", reason: "they are bright", next: "wear sunglasses" }],
  },
};

const toy: Driver<ToySource> = {
  id: "toy-wire",
  family,
  help: {
    flags: "  --toy-wire <robot.json>        a toy on a wire\n    --wire <where>               where it is",
    config: '{"source": "toy-wire", "robot": path, "address": s}',
  },
  flags: { wire: { type: "string" }, "toy-key": { type: "string", path: true } },
  fromFlags(flags, c) {
    if (flags.wire === undefined) throw new Error("a toy needs --wire <where>");
    const key = flags["toy-key"];
    return { address: String(flags.wire), ...(key === undefined ? {} : { key: c.path(key, "toy-key") }) };
  },
  fields: ["address"],
  fromEntry({ address }, c) {
    if (typeof address !== "string") throw new Error(`${c.at("address")} must be a string`);
    return { address };
  },
  attach(s, c) {
    const robot = c.robot(`Switch on the toy at ${s.address}.`);
    const link = keepAttached(
      robot,
      () => ({
        runtime: createRuntime({
          profile: { ...s.robot.profile, id: s.id },
          providers: [new MockProvider({ id: "toy", clock: realClock, backend: "toy-stock" }), ...c.lent],
        }),
        onClose: () => {},
        close: async () => {},
      }),
      { log: c.log, reconnectMs: c.reconnectMs },
    );
    link.start();
    return { robot, end: link.end, close: link.close, notice: `the toy is at ${s.address}` };
  },
};

/** The toy beside one real family: a fixed list, so that a new family of the server changes nothing here. */
export const WITH_TOY: Registry = [ev3, ev3dev, toy];
export const TOY_FILE = {
  driver: "toy",
  name: "Trompo",
  hardware: { wheels: 2 },
  pair: { left: "left_motor", right: "right_motor" },
  profile: {
    id: "spinner",
    roles: { wheels: "toy.pair" },
    limits: { max_speed_pct: 80, max_command_ms: 10_000, max_program_ms: 60_000, max_loop_ms: 60_000 },
    notes: [],
    drivetrain: {
      type: "differential",
      pair_device: "toy.pair",
      wheel_diameter_cm: 6,
      axle_track_cm: 12,
      forward_sign: 1,
      max_drive_cm: 100,
      max_turn_deg: 360,
    },
  },
  twin: { toy: { lights: 3 }, drive: { axle_track_cm: 13 }, unconfirmed: ["front", "right_motor"] },
};
