// A robot's build, as its twin needs it (CONTRACT §3, `twin`): the footprint, what the robot has and how it looks,
// carried by the robot file so that the twin is that robot in any world. The packages read these as world sections
// (`body`, `extensions.<the family's section>`, `extensions.view`), so the build is merged into the world's JSON
// here, before anything is built: the simulated device, the physics, `load_world` by name and the 3D view then all
// see the robot's own build. What only one family knows (its section, its ports, its look) is its `FamilyTwin`
// (drivers/driver.ts). Pure: no I/O.
import type { RobotFileBase } from "../../../packages/protocol/robot-file";
import { TREAD_GRIP, type PhysicalDrive, type Tread } from "../../../packages/sim-world/physical-drive";
import { parseWorld } from "../../../packages/sim-world/world";
import type { FamilyTwin, RobotFamily } from "./drivers/driver";
import { isObj } from "./inputs";

/** The top-level keys of every robot file; its family adds its own. Anything else is a typo that would go unnoticed. */
const FILE_KEYS = ["description", "name", "driver", "profile", "twin"];
const DRIVE_KEYS = ["wheel_diameter_cm", "axle_track_cm", "turn_scrub", "mass_g", "grip", "tread"] as const;
const NUMERIC_DRIVE_KEYS = ["wheel_diameter_cm", "axle_track_cm", "turn_scrub", "mass_g", "grip"] as const;

/**
 * What of a build nobody confirmed (CONTRACT §3, `twin.unconfirmed`): the family's own words (its ports) and these.
 * The ones that change how the robot moves first.
 */
export const BODY_MOVES = ["left_right", "front", "drive", "wheel_diameter", "axle_track"] as const;
const BODY_WORDS: readonly string[] = [...BODY_MOVES, "footprint", "places"];

export interface TwinBuild {
  body?: unknown;
  view?: unknown;
  /** The drivetrain as the robot physically is (CONTRACT §3, `twin.drive`), checked; absent fields are the profile's. */
  drive?: PhysicalDrive;
  unconfirmed?: string[];
  /** The family's own section, by its name (`FamilyTwin.section`). */
  [section: string]: unknown;
}

/**
 * The top-level keys of a robot file and its `twin` section, checked on every read of a robot file (any source).
 * The section's fields are checked by `withBuild`, against the world they go into. `where` prefixes every message.
 */
export function readBuild(raw: unknown, where: string, family: RobotFamily): TwinBuild | null {
  if (!isObj(raw)) return null; // the family's parser says what is wrong with it
  const fileKeys = [...FILE_KEYS, ...family.keys];
  for (const k of Object.keys(raw))
    if (!fileKeys.includes(k)) throw new Error(`${where}: ${k} is not a part of a robot file (${fileKeys.join(", ")})`);
  if (raw.twin === undefined) return null;
  const kind = family.twin;
  if (!kind)
    throw new Error(
      `${where}: twin describes a simulated twin, and a robot of driver "${family.id}" has none: remove it`,
    );
  const twinKeys = ["body", kind.section, "view", "drive", "unconfirmed"];
  if (!isObj(raw.twin))
    throw new Error(
      `${where}: twin must be an object {body?, ${kind.section}?, view?}, got ${JSON.stringify(raw.twin)}`,
    );
  for (const k of Object.keys(raw.twin))
    if (!twinKeys.includes(k)) throw new Error(`${where}: twin.${k} is not a part of twin (${twinKeys.join(", ")})`);
  const t = raw.twin;
  if (t.view !== undefined && !isObj(t.view))
    throw new Error(
      `${where}: twin.view must be an object (how the twin looks; see the header of apps/twin-view/src/look.ts)`,
    );
  // the fields, without a world: a twin's file and a robot on hardware fail on the same bad field
  checkBody(t.body, where);
  kind.check(t, where);
  if (isObj(t.view) && "unconfirmed" in t.view)
    throw new Error(
      `${where}: twin.view.unconfirmed is not a field of the look: list what is unconfirmed in twin.unconfirmed, the page receives it from there`,
    );
  const profile = isObj(raw.profile) ? raw.profile : {};
  const unconfirmed = readUnconfirmed(t.unconfirmed, where, [...kind.parts, ...BODY_WORDS], {
    // a family whose files have no pair knows its sides in another way
    pair: raw.pair !== undefined || !family.keys.includes("pair"),
    drivetrain: profile.drivetrain !== undefined,
  });
  const drive = readDrive(t.drive, where, profile.drivetrain !== undefined);
  return {
    ...t,
    ...(drive === undefined ? {} : { drive }),
    ...(unconfirmed === undefined ? {} : { unconfirmed }),
  } as TwinBuild;
}

/**
 * `twin.drive`: what the drivetrain physically is, where it differs from what the profile believes. The twin rolls
 * on these and the runtime plans with the profile, so correcting the profile corrects the twin as it does the robot.
 */
function readDrive(v: unknown, where: string, hasDrivetrain: boolean): PhysicalDrive | undefined {
  if (v === undefined) return undefined;
  const at = `${where}: twin.drive`;
  if (!isObj(v)) throw new Error(`${at} must be an object {${DRIVE_KEYS.join("?, ")}?}, got ${JSON.stringify(v)}`);
  if (!hasDrivetrain)
    throw new Error(
      `${at} is how the drivetrain physically is, and this file has no profile.drivetrain: remove twin.drive`,
    );
  const out: PhysicalDrive = {};
  for (const [k, x] of Object.entries(v)) {
    if (!(DRIVE_KEYS as readonly string[]).includes(k))
      throw new Error(`${at}.${k} is not a part of twin.drive (${DRIVE_KEYS.join(", ")})`);
    if (k === "tread") {
      // the kind of tread names its grip (TREAD_GRIP); a measured grip says it more precisely, so not both
      if (typeof x !== "string" || !(x in TREAD_GRIP))
        throw new Error(`${at}.tread must be one of ${Object.keys(TREAD_GRIP).join(", ")}, got ${JSON.stringify(x)}`);
      if ("grip" in v)
        throw new Error(`${at}: give tread or grip, not both (tread ${x} means grip ${TREAD_GRIP[x as Tread]})`);
      out.grip = TREAD_GRIP[x as Tread];
      continue;
    }
    const scrub = k === "turn_scrub";
    const what = scrub
      ? "a number from 0 up to (not including) 1, the share of a turn lost"
      : k === "mass_g"
        ? "a number > 0 (what the robot weighs, in grams)"
        : k === "grip"
          ? "a number > 0 (the friction coefficient of its tread on the floor)"
          : "a number > 0 (cm)";
    if (typeof x !== "number" || !Number.isFinite(x) || (scrub ? !(x >= 0 && x < 1) : !(x > 0)))
      throw new Error(`${at}.${k} must be ${what}, got ${JSON.stringify(x)}`);
    out[k as (typeof NUMERIC_DRIVE_KEYS)[number]] = x;
  }
  if ((out.mass_g === undefined) !== (out.grip === undefined))
    throw new Error(
      `${at}: mass_g and grip (or tread) go together (the tread's traction is grip x weight): give both, or neither for the default push and no slip`,
    );
  return out;
}

function readUnconfirmed(
  v: unknown,
  where: string,
  words: readonly string[],
  has: { pair: boolean; drivetrain: boolean },
): string[] | undefined {
  if (v === undefined) return undefined;
  const at = `${where}: twin.unconfirmed`;
  if (!Array.isArray(v))
    throw new Error(
      `${at} must be a list of what nobody confirmed, from ${words.join(", ")}; got ${JSON.stringify(v)}`,
    );
  const seen = new Set<string>();
  for (const x of v) {
    if (typeof x !== "string" || !words.includes(x))
      throw new Error(`${at}: ${JSON.stringify(x)} is not one of ${words.join(", ")}`);
    if (seen.has(x)) throw new Error(`${at}: ${x} is listed twice`);
    seen.add(x);
    if (x === "left_right" && !has.pair)
      throw new Error(
        `${at}: left_right needs a pair (which of its two ports drives the left side); this file has no pair: remove left_right`,
      );
    if ((x === "wheel_diameter" || x === "axle_track") && !has.drivetrain)
      throw new Error(`${at}: ${x} needs profile.drivetrain, and this file has none: remove ${x}`);
  }
  return v as string[];
}

/** The draft line of `--doctor`: `ports B, C, S4; front; wheel diameter`, the family's words first. */
export function describeUnconfirmed(list: readonly string[]): string {
  const ports = list.filter((u) => !BODY_WORDS.includes(u)).sort();
  const rest = BODY_WORDS.filter((u) => list.includes(u));
  const moves = ports.length + rest.filter((u) => (BODY_MOVES as readonly string[]).includes(u)).length;
  const words = rest.map((u) => (u === "left_right" ? "left/right" : u.replace("_", " ")));
  return `${list.length} unconfirmed (${moves} change how it moves): ${[...(ports.length ? [`port${ports.length > 1 ? "s" : ""} ${ports.join(", ")}`] : []), ...words].join("; ")}`;
}

/** Runs a package's own check of a world section, its errors named `twin.<field>` of the robot file. */
export function asTwinField(where: string, section: string, field: string, check: () => void): void {
  try {
    check();
  } catch (e) {
    const m = (e as Error).message.replace(`world file: ${section}`, `twin.${field}`);
    throw new Error(`${where}: ${m}`, { cause: e });
  }
}
function checkBody(body: unknown, where: string): void {
  if (body !== undefined) asTwinField(where, "body", "body", () => void parseWorld({ ...EMPTY_WORLD, body }));
}
/** The smallest world: only so that `body` goes through the one body validator there is. */
const EMPTY_WORLD = {
  schema: "spinecord/world@1",
  name: "twin",
  arena: { width_cm: 1, height_cm: 1 },
  start: { x: 0, y: 0, heading_deg: 0 },
};

/**
 * The world JSON a twin runs in: the room, with the robot's build in place of the world's when the robot file has
 * `twin` (the whole build: a section it leaves out takes the package default, never another robot's). Then the
 * family fits it to the robot. Throws naming the file and the field.
 */
export function withBuild(
  world: unknown,
  build: TwinBuild | null,
  robot: RobotFileBase,
  names: { robot: string; world: string },
  kind: FamilyTwin,
): unknown {
  const w = world as Record<string, unknown>;
  let out = w;
  if (build) {
    const ext = isObj(w.extensions) ? { ...w.extensions } : {};
    delete ext[kind.section];
    delete ext.view;
    if (build[kind.section] !== undefined) ext[kind.section] = build[kind.section];
    if (build.view !== undefined) ext.view = build.view;
    // the page reads only extensions.view, so the draft list rides there
    if (build.unconfirmed?.length)
      ext.view = { ...(isObj(build.view) ? build.view : {}), unconfirmed: build.unconfirmed };
    out = { ...w, extensions: ext };
    delete out.body;
    if (build.body !== undefined) out.body = build.body;
  }
  parseWorld(out); // the world itself was checked when it was read, the build by readBuild
  return kind.fit(out, robot, { build: build !== null, ...names });
}
