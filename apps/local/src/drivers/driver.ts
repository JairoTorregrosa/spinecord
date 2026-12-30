// What a robot family and its drivers tell the server. config.ts, sources.ts, doctor.ts, print-add.ts and
// twin-build.ts know robots only through these interfaces and the registry (index.ts): a new family is its driver
// package, one adapter file next to this one, and one line in the registry. An adapter imports ../inputs and
// ../attach, never ../config or ../sources (they import the registry).
import { familyId, type RobotFileBase } from "../../../../packages/protocol/robot-file";
import type { Limits, Provider } from "../../../../packages/protocol/types";
import type { WorldHost } from "../../../../packages/sim-world/world-provider";
import type { BodyName, PanelState, RobotMeta, RobotState } from "../../../twin-view/src/messages";
import type { Log } from "../attach";
import type { BridgePageFiles, BridgeServer } from "../hid-bridge";
import { isObj } from "../inputs";
import type { LocalRobot } from "../robot";
import type { TwinBuild } from "../twin-build";

/** What every robot source has. `name`: what the person calls the robot, null when nothing. */
interface AnySource {
  id: string;
  /** The robot file as its family parsed it. */
  robot: RobotFileBase;
  name: string | null;
}
/** A robot on hardware: `source` is its driver's id. An adapter's own source type adds what it needs to attach. */
export interface HardwareSource extends AnySource {
  source: string;
}
/** A simulated twin, whatever its family. */
export interface TwinSource extends AnySource {
  source: "twin";
  /** The world's JSON with the robot's build (its file's `twin`) in place, checked against the profile. */
  world: unknown;
  seed: number;
  /** true when the build came from the robot file's `twin`, false when from the world. */
  ownBuild?: boolean;
  /** What of the build nobody confirmed (its file's `twin.unconfirmed`); empty for a twin that is not a draft. */
  unconfirmed?: string[];
  /**
   * The robot file's `twin`, checked (null without one): its `drive` is what the drivetrain physically is, and
   * every world `load_world` takes gets its build, like the one the twin started in.
   */
  build?: TwinBuild | null;
  /**
   * Every world of the folder its world file is in, its own included, by file name without `.json` (their
   * JSON as read, checked against the schema, not yet against this robot): the rooms `load_world` takes by name.
   */
  worlds?: Record<string, unknown>;
}

/** The simulated body of a twin. */
export interface TwinBody {
  /** Holds the world and runs its physics; `sim.world` is made on it. */
  host: WorldHost;
  /** The family's real provider(s) on the simulated device. */
  providers: (Provider | ((limits: Limits) => Provider))[];
  /** What the 3D view shows of it; a family with `FamilyTwin.body` gives it. */
  view?: TwinView;
  /** Ends what the body runs by itself, after the robot was stopped. Absent: it runs nothing. */
  close?(): Promise<void>;
}
/** One tone a twin played: Hz, ms, percent. */
export interface Tone {
  hz: number;
  ms: number;
  volume: number;
}
/**
 * A twin as the 3D view sees it, besides the world it is in: what it has, and what of it moves or reads something.
 * Watching changes nothing: no call here spends the world's noise or alters what the robot reads.
 */
export interface TwinView {
  /** What it has now (a world loaded later may plug other devices in). */
  meta(): Pick<RobotMeta, "drivetrain" | "motors" | "sensors">;
  /** Runs the physics up to the clock, and says what every device does. */
  peek(): Pick<RobotState, "motors" | "sensors" | "battery">;
  /** From how far its distance sensor hears an echo, cm. */
  echo_cm: number;
  /** Its screen, buttons and status light, when it has them. */
  panel?: { peek(): PanelState; press(button: number, down: boolean): void };
  /** The tones it played: how many since it was made, and the newest of them. Absent: it has nothing that beeps. */
  tones?(): { count: number; newest: Tone[] };
}
/** `--doctor`: something doubtful about a robot, a `warn` line named `<check> <robot id>`. */
export interface Doubt {
  check: string;
  reason: string;
  next: string;
}
export interface FamilyTwin {
  /** The family's own key in `twin`, and the world extension it is merged into (`extensions.<section>`). */
  section: string;
  /** The words of `twin.unconfirmed` that are this family's (its ports); each changes how the robot moves. */
  parts: readonly string[];
  /** The model the 3D page draws this family's twins with. Absent: it has none, and `--view` refuses them. */
  body?: BodyName;
  /**
   * Checks `twin.<section>`, and what `twin.view` holds when a bad look must end the start. Throws
   * `<where>: twin.<field> ...`.
   */
  check(twin: Record<string, unknown>, where: string): void;
  /**
   * The world a twin of `robot` lives in, its build already in place: checks it against the robot, throws naming the
   * file and the field, and returns it with whatever only both together settle. `build`: the robot file has `twin`.
   */
  fit(
    world: Record<string, unknown>,
    robot: RobotFileBase,
    at: { build: boolean; robot: string; world: string },
  ): Record<string, unknown>;
  /** `time`: the twin's clock when it does not run on real time. */
  build(s: TwinSource, time?: { now(): number; sleep(ms: number): Promise<void> }): TwinBody;
  /** `--doctor`: one line of what the twin will have, for a person to compare with the robot on the table. */
  describe(s: TwinSource): string;
  /** `--doctor`: what of the build is doubtful. */
  warnings(s: TwinSource): Doubt[];
}

/** Robots whose files have one shape and whose twins are one kind (CONTRACT §3, `driver`). Drivers may share it. */
export interface RobotFamily {
  /** The value of `driver` in a robot file. */
  id: string;
  /** The provider id of its devices (`<provider>.<local>`): no page takes it as its name. */
  provider: string;
  /** Top-level keys of its robot file, besides the ones every family has. */
  keys: readonly string[];
  /** Fields of its `hardware`: they tell whose file one without `driver` is. */
  hardware: readonly string[];
  /** For `--help`: the shape of its robot file, and what to know about it. */
  help: { shape: string; notes: string };
  /** Validates a whole robot file. `where` prefixes every message. */
  parse(raw: unknown, where: string): RobotFileBase;
  /** The device whose command `text` shows the robot's name once it is online. */
  screen?: string;
  /** Absent: this family has no simulated twin. */
  twin?: FamilyTwin;
}

/** A flag of a driver's own, valid only beside a robot of that driver. */
export interface FlagSpec {
  type: "string" | "boolean";
  /** Its value is a file: `--print-add` writes it absolute. */
  path?: true;
}
/** Where a driver's options come from: the command line, or one entry of a config file's `robots`. */
export interface OptionsContext {
  /** The robot file, parsed and as JSON, and the prefix of messages about it. */
  robot: RobotFileBase;
  raw: unknown;
  where: string;
  /** A flag or a field as messages name it: `--ssh`, or `--config <file>: robots[0].ssh`. */
  at(name: string): string;
  /** A path the person wrote in `name`, absolute; throws when it is not one. */
  path(value: unknown, name: string): string;
}
export interface AttachContext {
  /** Makes the robot, offline. `connect`: what the person must do for it to come online. */
  robot(connect: string): LocalRobot;
  /** Goes after the driver's own providers: the pages' devices, when pages are on. */
  lent: Provider[];
  log: Log;
  /** Pause between attempts of a link that is opened again, ms. */
  reconnectMs?: number;
  /** The port, and in tests the files, of the page of a driver with `page`. */
  port: number;
  page?: BridgePageFiles;
}
/** A robot on hardware, listed at once and online when its hardware answers. */
export interface Attached {
  robot: LocalRobot;
  /** Runs before any robot is stopped at shutdown: stop bringing this one back. */
  end?(): void;
  /** Closes the link, after the robot was stopped. */
  close(): Promise<void> | void;
  bridge?: BridgeServer;
  /** What the person at the terminal reads once the server is ready. */
  notice?: string;
}

/** One way to reach the robots of a family. `S`: its source, the common part plus its own options. */
export interface Driver<S extends HardwareSource = HardwareSource> {
  /** Its flag (`--<id> [robot.json]`), its `source` in a config file, and in the log. */
  id: string;
  family: RobotFamily;
  /** Its block of `--help`, and its line of the config file's. */
  help: { flags: string; config: string };
  /** The robot file of `--<id>` without one, absolute. Absent: the file is required. */
  example?: string;
  flags: Record<string, FlagSpec>;
  fromFlags(flags: Record<string, unknown>, c: OptionsContext): Omit<S, keyof HardwareSource>;
  /** Its own fields in an entry of a config file; any other besides source, robot and id ends the start. */
  fields: readonly string[];
  fromEntry(entry: Record<string, unknown>, c: OptionsContext): Omit<S, keyof HardwareSource>;
  /** Why one process drives only one robot of this driver. Absent: any number. */
  single?: string;
  /** It serves a page on 127.0.0.1 at `--port`; `what` is that port in `--doctor`. */
  page?: { what: string };
  /** `--doctor`: why it needs Chrome or Edge. Absent: it needs none. */
  browser?: string;
  /** `--doctor`: what of the source is doubtful on this computer. `mode`: a file's POSIX permission bits, null on Windows. */
  warnings?(s: S, mode: (path: string) => number | null): Doubt[];
  attach(s: S, c: AttachContext): Attached | Promise<Attached>;
}
export type Registry = readonly Driver[];
/** The source type of a driver. */
export type SourceOf<D> = D extends Driver<infer S> ? S : never;

export const familiesOf = (drivers: Registry): RobotFamily[] => [...new Set(drivers.map((d) => d.family))];

/** The family of a robot file, by its `driver`. Throws when it names none and its hardware is another family's. */
export function familyOf(drivers: Registry, file: unknown, where: string): RobotFamily {
  const id = familyId(file, where);
  const families = familiesOf(drivers);
  const family = families.find((f) => f.id === id);
  if (family && isObj(file) && file.driver === undefined && isObj(file.hardware)) {
    const has = Object.keys(file.hardware);
    const holds = (f: RobotFamily) => has.some((k) => f.hardware.includes(k));
    const its = holds(family) ? undefined : families.find(holds);
    if (its)
      throw new Error(
        `${where}: driver is missing, and its hardware (${has.join(", ")}) is that of a robot of the family "${its.id}": add "driver": "${its.id}" to the file`,
      );
  }
  if (family) return family;
  const way = drivers.find((d) => d.id === id);
  throw new Error(
    `${where}: driver ${JSON.stringify(id)} is not a robot family of this server (${families.map((f) => f.id).join(", ")})` +
      (way ? `: it is a way to reach the family "${way.family.id}", chosen with --${way.id}` : ""),
  );
}
export function driverById(drivers: Registry, id: string): Driver {
  const d = drivers.find((x) => x.id === id);
  if (!d) throw new Error(`no driver is named ${JSON.stringify(id)} (${drivers.map((x) => x.id).join(", ")})`);
  return d;
}
/** `--a, --b and --c`. */
export const flagList = (ids: readonly string[]): string =>
  ids
    .map((id) => `--${id}`)
    .reduce((a, b, i) => (i === 0 ? b : i === ids.length - 1 ? `${a} and ${b}` : `${a}, ${b}`), "");
