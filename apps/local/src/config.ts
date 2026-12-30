// Inputs of the local server: command line, or one config file. Everything is checked here, before anything is
// built, and every failure names the flag or the field. A relative path on the command line is taken from the
// repository root, one in a config file from that file's folder: the working directory of the process (the folder
// an MCP client was started in) decides nothing.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseArgs, type ParseArgsConfig } from "node:util";
import { DEFAULT_FAMILY, type RobotFileBase } from "../../../packages/protocol/robot-file";
import type { RobotProfile } from "../../../packages/protocol/types";
import { parseWorld, WORLD_SCHEMA } from "../../../packages/sim-world/world";
import { DRIVERS, type DriverSource } from "./drivers";
import {
  driverById,
  familiesOf,
  familyOf,
  flagList,
  type Driver,
  type HardwareSource,
  type OptionsContext,
  type Registry,
  type RobotFamily,
  type TwinSource,
} from "./drivers/driver";
import { DEFAULT_PORT, EXAMPLE_ROBOT, fromRepo, int, isObj, pathFrom, REPO } from "./inputs";
import type { LanConfig } from "./lan";
import { DEFAULT_PAGE_PORT } from "./pages";
import { readBuild, withBuild, type TwinBuild } from "./twin-build";

export { DEFAULT_PORT, pathFrom, REPO, type PathRules } from "./inputs";

/** Port of the 3D view of the twins (`--view`), on 127.0.0.1. */
export const DEFAULT_VIEW_PORT = 8769;
/** `--chat` (experimental, CONTRACT §6): the model and the budget of the process, US dollars. */
export const DEFAULT_CHAT_MODEL = "claude-haiku-5-5";
export const DEFAULT_CHAT_USD = 1;
export interface ChatConfig {
  model: string;
  usd: number;
}
/** A model id as the API names them: letters, digits, dots and dashes. */
const MODEL_ID = /^[a-z0-9][a-z0-9.-]{2,63}$/;
function chatConfig(where: string, model: unknown, usd: unknown): ChatConfig {
  const m = model === undefined ? DEFAULT_CHAT_MODEL : model;
  if (typeof m !== "string" || !MODEL_ID.test(m))
    throw new Error(
      `${where}: the chat model must be a model id such as ${DEFAULT_CHAT_MODEL}, got ${JSON.stringify(model)}`,
    );
  const n = usd === undefined ? DEFAULT_CHAT_USD : typeof usd === "string" && usd.trim() !== "" ? Number(usd) : usd;
  if (typeof n !== "number" || !Number.isFinite(n) || n <= 0 || n > 100)
    throw new Error(
      `${where}: the chat budget must be a number of US dollars above 0 and up to 100, got ${JSON.stringify(usd)}`,
    );
  return { model: m, usd: n };
}

/** What a bare `bun apps/local/main.ts` runs: the example robot's twin in an empty walled room. */
export const EXAMPLE = {
  robot: EXAMPLE_ROBOT,
  /** The robot of `--pages` without a file: no body, only the devices of the pages that join it. */
  pages: join(REPO, "deployments", "example", "robots", "pages.json"),
  world: join(import.meta.dir, "..", "examples", "room.json"),
};

/** Longest robot name: one line of the EV3's screen (22 characters), where the robot shows it. */
export const MAX_NAME = 22;
const NAME_CHARS = /^[\p{L}\p{M}\p{N} '.-]+$/u;
const NAME_RULE = `1 to ${MAX_NAME} letters (accents too), digits, spaces, ' . or -`;
export const usage = (
  drivers: Registry = DRIVERS,
): string => `usage: bun apps/local/main.ts [robots...]        MCP server over stdio; logs on stderr

  --help                         this text
  --print-add [robots...]        print the "claude mcp add" command that registers this server with those
                                 robots, with absolute paths, quoted for this computer's shells (on Windows:
                                 PowerShell and cmd.exe); starts nothing
  --doctor [robots...]           check this computer for those robots, read-only: bun, Chrome or Edge, the
                                 Claude Code registration, the ports, the robot files, --lan's address and
                                 firewall; one line per check with the next command, last line "doctor: ok"
                                 or "doctor: <n> to fix" (exit 1); starts nothing
    --assistant                  also check who pays for examples/assistant (names of variables, never values)
    --files-only                 check only the robot files those flags name, nothing of this computer: the
                                 robots, twin and draft lines; exit 1 only when a file is refused

  (no arguments)                 the example robot's twin (deployments/example/robots/r1.json) in
                                 apps/local/examples/room.json
  --robot <robot.json>           the robot of that file, with the first driver of the family its "driver" names
                                 (${families(drivers)}; absent: ${DEFAULT_FAMILY}); it takes that driver's flags below
  --twin [robot.json]            a simulated twin of that robot, id "<profile.id>-sim"
    --world <world.json>         its world, schema spinecord/world@1 (default apps/local/examples/room.json);
                                 every world of that file's folder is a map sim.world use_map (and load_world)
                                 takes by its file name
    --seed <n>                   seed of the world's noise (default 1)
${drivers.map((d) => `${d.help.flags}\n`).join("")}  --pages [robot.json]           a robot with no body (default deployments/example/robots/pages.json),
                                 id "<profile.id>", whose devices are lent by browser pages; with it
                                 every robot of the process takes pages
    --page-port <n>              port of the page listener on 127.0.0.1 (default ${DEFAULT_PAGE_PORT}; 0 takes
                                 a free port, and list_robots' join names it)
    --lan                        also listen on this computer's private network address (HTTPS, port
                                 --page-port + 1) so a phone on the same network joins; the join link and
                                 its QR code are on stderr and on http://127.0.0.1:<page-port>/console. The
                                 certificate is the public one of local-ip.sh, fetched at start (cached)
      --lan-interface <name|ip>  the interface to listen on (default: the only private one, else the one of
                                 the default route)
      --lan-cert <cert> <key>    a certificate of your own (PEM files, e.g. from mkcert);
                                 local-ip.sh's is then not fetched
      --lan-host <name>          the name that certificate is for, when it does not name the address itself
    --page-origin <https url>    the origin of a tunnel you run yourself (cloudflared, pinggy): pages join through
                                 it at a listener on 127.0.0.1, port --page-port + 2
    --page-ext <folder>          serve the .js files of this folder next to the page, which loads each after its
                                 kit: devices of your own (deployments/example/page-ext)
  --view                         a 3D view of every twin on http://127.0.0.1:<view-port>/ in a browser: the
                                 robot, its motors, sensors, LED, screen, tones and speech move live with
                                 the MCP calls, and the person there can pick the robot up, set boxes down
                                 and press the brick's buttons (needs a twin)
    --view-port <n>              its port (default ${DEFAULT_VIEW_PORT}; 0 takes a free port)
    --chat                       experimental: a chat with Claude in the view, typed or spoken, as the first
                                 twin; Claude Code's login of this computer pays (ANTHROPIC_PROFILE selects
                                 an ant profile)
      --chat-model <id>          its model (default ${DEFAULT_CHAT_MODEL})
      --chat-usd <n>             its budget for this process, US dollars (default ${DEFAULT_CHAT_USD})
  --name <text>                  the name the person gave the robot: every robot of this command line takes it,
                                 over the "name" of its file (${NAME_RULE})
  --log-file <path>              also append every JSON log line of stderr to this file; its folder is
                                 created, and a file that cannot be opened ends the start
  --config <file.json>           the robots and the port as a file, for more than one robot of a kind:
                                 {"port"?: n, "view"?: true | {"port"?: n},
                                   "pages"?: {"port"?: n, "lan"?: true | {"interface"?: s,
                                   "cert"?: path, "key"?: path, "host"?: s}, "origin"?: url, "ext"?: path},
                                   "robots": [
                                   {"source": "twin", "robot": path, "world": path, "seed"?: n, "id"?: s},
                                   {"source": "robot", "robot": path, "id"?: s, <the fields of its driver>},
${drivers.map((d) => `                                   ${d.help.config},\n`).join("")}                                   {"source": "pages", "robot": path, "id"?: s}]}
                                 "pages" or a robot of source "pages" makes every robot take pages

${fileShapes(drivers)}
${flagList(["twin", ...drivers.filter((d) => d.example === EXAMPLE.robot).map((d) => d.id)])} without a file use the example robot, deployments/example/robots/r1.json.

Paths: an absolute path is used as it is, and a leading ~ is the home folder. A relative path on the command line is taken from the repository
root, a relative path inside a --config file from that file's folder. The folder the server is started in
decides nothing. A file that is not there ends the start with its absolute path. The repository root is
  ${REPO}`;
function families(drivers: Registry): string {
  return familiesOf(drivers)
    .map((f) => f.id)
    .join(", ");
}
/** The robot file of each family: the default one first, which needs no `driver`. */
function fileShapes(drivers: Registry): string {
  return familiesOf(drivers)
    .map(
      ({ id, help }, i) =>
        `A robot file${id === DEFAULT_FAMILY ? "" : ` of driver "${id}"`} is ${help.shape}${i === 0 ? "; one for --pages is {profile, description?, name?}" : ""}. ${help.notes}`,
    )
    .join("\n");
}
export const USAGE = usage();

/** --help: main.ts prints the usage and exits 0. */
export class HelpAsked extends Error {}

/** A robot with no body: the devices of the pages that join it. */
export interface PagesSource {
  source: "pages";
  id: string;
  profile: RobotProfile;
  name: string | null;
}
export type RobotSource = TwinSource | PagesSource | DriverSource;
export interface LocalConfig {
  robots: RobotSource[];
  /** Port of the page a driver lends its robot through. Bound only for a robot of a driver with one (`Driver.page`). */
  port: number;
  /** `--log-file`, absolute: the file that gets every JSON log line of stderr too. */
  logFile?: string;
  /** Peripheral pages (CONTRACT §2.4): null when off. On, every robot gets a page hub, and the page listener binds this port. */
  pages?: PagesConfig | null;
  /** `--view`: the 3D view of the twins on 127.0.0.1, at this port. Null or absent when off. */
  view?: { port: number; chat?: ChatConfig | null } | null;
}

export interface PagesConfig {
  port: number;
  /** `--lan`: the network listener. Absent when off. */
  lan?: LanConfig;
  /** `--page-origin`: the origin of the person's tunnel. Absent when off. */
  origin?: string;
  /** `--page-ext`: the absolute folder whose `.js` files the page loads after its kit. Absent when off. */
  ext?: string;
}

const ROBOT_ID = /^[a-z0-9][a-z0-9_-]{0,47}$/;
/**
 * The name a person gave a robot (CONTRACT §3, `name`), trimmed and in NFC. Refused, naming `field`, when it is
 * not a string, empty, longer than MAX_NAME, or holds anything but letters, digits, spaces, ' . and - (so no
 * control character, line break, quote or shell character: it travels on command lines and onto the brick).
 */
export function parseRobotName(raw: unknown, field: string): string {
  if (typeof raw !== "string") throw new Error(`${field} must be a string (${NAME_RULE}), got ${JSON.stringify(raw)}`);
  const name = raw.normalize("NFC").trim();
  if (name === "") throw new Error(`${field} is empty: ${NAME_RULE}; leave it out for a robot with no name`);
  const length = [...name].length;
  if (length > MAX_NAME)
    throw new Error(`${field} has ${length} characters, at most ${MAX_NAME}: ${JSON.stringify(name)}`);
  if (!NAME_CHARS.test(name)) {
    const bad = [...name].find((c) => !NAME_CHARS.test(c))!;
    throw new Error(
      `${field} holds ${JSON.stringify(bad)} (U+${bad.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}): ${NAME_RULE}`,
    );
  }
  return name;
}
/** The `name` of a robot file's JSON, or null when it has none. */
function nameOf(raw: unknown, where: string): string | null {
  if (!isObj(raw) || raw.name === undefined) return null;
  return parseRobotName(raw.name, `${where}: name`);
}
function readJson(where: string, path: string): unknown {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    throw new Error(`${where}: cannot read ${path}: ${(e as Error).message}`, { cause: e });
  }
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new Error(`${where}: ${path} is not valid JSON: ${(e as Error).message}`, { cause: e });
  }
}
/** `--page-origin`: an https origin and nothing else (no path, query or fragment). */
export function parseOrigin(where: string, raw: string): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error(`${where} must be an https origin such as https://name.example, got ${raw}`);
  }
  if (
    u.protocol !== "https:" ||
    u.username ||
    u.password ||
    u.search ||
    u.hash ||
    (u.pathname !== "/" && u.pathname !== "")
  )
    throw new Error(`${where} must be an https origin such as https://name.example (no path), got ${raw}`);
  // the join link (origin + "/#t=<22>&robot=<48>") must fit the QR code the person scans (qr.ts: 213 bytes)
  const most = 213 - "/#t=&robot=".length - 22 - 48;
  if (u.origin.length > most)
    throw new Error(`${where} is ${u.origin.length} characters; its join link must fit a QR code: at most ${most}`);
  return u.origin;
}
/** A certificate and its key of the person's own, read at start: a file that is not there ends the start. */
function ownCert(where: string, certPath: string, keyPath: string): NonNullable<LanConfig["own"]> {
  const read = (path: string) => {
    try {
      return readFileSync(path, "utf8");
    } catch (e) {
      throw new Error(`${where}: cannot read ${path}: ${(e as Error).message}`, { cause: e });
    }
  };
  return { cert: read(certPath), key: read(keyPath), certPath, keyPath };
}

/** The file of a robot of source "pages": {profile: {id, roles, limits, notes}}, with no hardware, pair or drivetrain. */
export function parsePagesRobot(json: unknown, where: string): RobotProfile {
  const fail = (field: string, why: string): never => {
    throw new Error(`${where}: ${field} ${why}`);
  };
  if (!isObj(json)) return fail("the file", "must be an object {profile}");
  const extra = Object.keys(json).filter((k) => !["profile", "description", "name"].includes(k));
  if (extra.length)
    fail(extra.join(", "), "is not part of a robot without a body: its file is {profile, description?, name?}");
  const p = isObj(json.profile) ? json.profile : fail("profile", "must be an object");
  const known = ["id", "roles", "limits", "notes"];
  const more = Object.keys(p).filter((k) => !known.includes(k));
  if (more.length)
    fail(`profile.${more[0]}`, `is not part of a robot without a body; its profile is {${known.join(", ")}}`);
  if (typeof p.id !== "string" || p.id === "") fail("profile.id", "must be a non-empty string");
  const roles = isObj(p.roles) ? p.roles : fail("profile.roles", "must be an object");
  for (const [role, device] of Object.entries(roles))
    if (typeof device !== "string" || device === "") fail(`profile.roles.${role}`, "must be a device id");
  const lim = isObj(p.limits) ? p.limits : fail("profile.limits", "must be an object");
  const positive = (k: string): number => {
    const v = lim[k];
    return typeof v === "number" && Number.isFinite(v) && v > 0
      ? v
      : fail(`profile.limits.${k}`, "must be a number > 0");
  };
  if (!Array.isArray(p.notes) || p.notes.some((n) => typeof n !== "string"))
    fail("profile.notes", "must be an array of strings");
  return {
    id: p.id as string,
    roles: roles as Record<string, string>,
    limits: {
      max_speed_pct: positive("max_speed_pct"),
      max_command_ms: positive("max_command_ms"),
      max_program_ms: positive("max_program_ms"),
      max_loop_ms: positive("max_loop_ms"),
    },
    notes: p.notes as string[],
  };
}

interface ReadRobot {
  file: RobotFileBase;
  raw: unknown;
  name: string | null;
  build: TwinBuild | null;
  family: RobotFamily;
  path: string;
  /** Prefix of messages about this file. */
  where: string;
}
function robotFile(drivers: Registry, flag: string, path: string): ReadRobot {
  const raw = readJson(flag, path);
  const where = `${flag} ${path}`;
  const family = familyOf(drivers, raw, where);
  const parsed = family.parse(raw, where);
  // `driver` stays in the parsed file when the file has it: a twin's source says its family there
  const file = isObj(raw) && raw.driver !== undefined ? { ...parsed, driver: family.id } : parsed;
  return { file, raw, build: readBuild(raw, where, family), family, path, where, name: nameOf(raw, where) };
}
/** The twin of `r` in the room read from `path`, with the robot's build in place. */
function twinSource(r: ReadRobot, where: string, path: string, seed: number, id?: string): TwinSource {
  const kind = r.family.twin;
  if (!kind) throw new Error(`${r.where}: a robot of driver "${r.family.id}" has no simulated twin`);
  return {
    source: "twin",
    id: id ?? twinId(r.file.profile.id),
    robot: r.file,
    world: withBuild(world(where, path), r.build, r.file, { robot: r.path, world: `${where} ${path}` }, kind),
    worlds: siblingWorlds(where, path),
    build: r.build,
    ownBuild: r.build !== null,
    unconfirmed: r.build?.unconfirmed ?? [],
    seed,
    name: r.name,
  };
}
/** The robot `r` on hardware, reached by `d`. */
function hardwareSource(
  d: Driver,
  r: ReadRobot,
  options: (c: OptionsContext) => object,
  c: Pick<OptionsContext, "at" | "path">,
  id?: string,
): RobotSource {
  if (d.family.id !== r.family.id)
    throw new Error(
      `${r.where}: this file is of driver "${r.family.id}", and ${d.id} drives robots of "${d.family.id}": start it with --robot ${r.path} (source "robot" in a config file), or, if it is a robot of "${d.family.id}", correct "driver" in the file`,
    );
  const s: HardwareSource = {
    source: d.id,
    id: id ?? r.file.profile.id,
    robot: r.file,
    name: r.name,
    ...options({ robot: r.file, raw: r.raw, where: r.where, ...c }),
  };
  // the registry's drivers make exactly the sources of DriverSource
  return s as DriverSource;
}
/** The driver `--robot` and source "robot" take: the first of the file's family. */
const driverFor = (drivers: Registry, r: ReadRobot): Driver => drivers.find((d) => d.family.id === r.family.id)!;
/** `--page-ext`: a folder that is there. Its files are listed at each request, so an edit shows on a reload. */
function extFolder(where: string, path: string): string {
  let dir: boolean;
  try {
    dir = statSync(path).isDirectory();
  } catch (e) {
    throw new Error(`${where}: cannot read the folder ${path}: ${(e as Error).message}`, { cause: e });
  }
  if (!dir) throw new Error(`${where}: ${path} is not a folder`);
  return path;
}
function world(where: string, path: string): unknown {
  const json = readJson(where, path);
  try {
    parseWorld(json);
  } catch (e) {
    throw new Error(`${where} ${path}: ${(e as Error).message}`, { cause: e });
  }
  return json;
}
/** Largest file read as a possible world next to `--world` (a world file is a few kB). */
export const MAX_SIBLING_WORLD_BYTES = 1_000_000;
const DECLARES_WORLD = /"schema"\s*:\s*"spinecord\/world@1"/;
/**
 * The worlds of `path`'s folder by file name without its extension, in Unicode NFC (a name typed matches a file a
 * zip wrote decomposed); a folder cannot hold two files of one name. The key is the file name, which may differ from
 * the `name` inside the file that `measured.world` reports: `mapNameMismatches` lists those, for a warning at start.
 * Each `.json` file there (the extension in any case) that is a regular file, or a link to one (links are followed,
 * a dangling link is skipped), up to MAX_SIBLING_WORLD_BYTES, and declares `"schema": "spinecord/world@1"`, is a
 * map. Anything else there is not a world and is left alone: a folder, a dangling link, a bigger file, JSON of
 * another kind, a file that is not JSON and does not declare the schema. One that declares the schema and does not
 * parse ends the start. Whether this robot fits in each is checked when it is loaded, so a room another robot
 * cannot use never stops this one from starting.
 */
function siblingWorlds(where: string, path: string): Record<string, unknown> {
  const dir = dirname(path);
  const out: Record<string, unknown> = {};
  for (const f of readdirSync(dir)
    .filter((n) => n.toLowerCase().endsWith(".json"))
    .sort()) {
    const file = join(dir, f);
    let text: string;
    try {
      const st = statSync(file);
      if (!st.isFile() || st.size > MAX_SIBLING_WORLD_BYTES) continue;
      text = readFileSync(file, "utf8");
    } catch {
      continue; // gone, unreadable or a dangling link: not a world of this folder
    }
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch (e) {
      if (!DECLARES_WORLD.test(text)) continue;
      throw new Error(`${where}: the world next to it ${file} is not valid JSON: ${(e as Error).message}`, {
        cause: e,
      });
    }
    if (!isObj(json) || json.schema !== WORLD_SCHEMA) continue;
    try {
      parseWorld(json);
    } catch (e) {
      throw new Error(`${where}: the world next to it ${file}: ${(e as Error).message}`, { cause: e });
    }
    out[f.slice(0, -".json".length).normalize("NFC")] = json;
  }
  return out;
}
/** The maps whose file name is not the `name` inside the file: `use_map` takes the first, `measured.world` says the second. */
export function mapNameMismatches(worlds: Record<string, unknown>): { map: string; name: string }[] {
  return Object.entries(worlds)
    .map(([map, w]) => ({ map, name: String((w as { name?: unknown }).name) }))
    .filter((m) => m.map !== m.name);
}
const twinId = (base: string): string => (base.endsWith("-sim") ? base : `${base}-sim`);

function fromFile(file: string, drivers: Registry): LocalConfig {
  const where = `--config ${file}`;
  const json = readJson("--config", file);
  if (!isObj(json)) throw new Error(`${where}: must be an object {"robots": [...]}`);
  const unknown = Object.keys(json).filter((k) => !["port", "robots", "pages", "view"].includes(k));
  if (unknown.length)
    throw new Error(`${where}: unknown field ${unknown.join(", ")}; allowed: port, pages, view, robots`);
  let view: { port: number; chat?: ChatConfig | null } | null = null;
  if (json.view !== undefined && json.view !== false) {
    const v = json.view === true ? {} : json.view;
    if (!isObj(v) || Object.keys(v).some((k) => k !== "port" && k !== "chat"))
      throw new Error(`${where}: view must be true or {"port"?: n, "chat"?: true | {"model"?, "usd"?}}`);
    view = { port: v.port === undefined ? DEFAULT_VIEW_PORT : int(`${where}: view.port`, v.port, 0, 65535) };
    if (v.chat !== undefined && v.chat !== false) {
      const c = v.chat === true ? {} : v.chat;
      if (!isObj(c) || Object.keys(c).some((k) => k !== "model" && k !== "usd"))
        throw new Error(`${where}: view.chat must be true or {"model"?: id, "usd"?: n}`);
      view.chat = chatConfig(`${where}: view.chat`, c.model, c.usd);
    }
  }
  let pages: PagesConfig | null = null;
  if (json.pages !== undefined) {
    const shape = '{"port"?: n, "lan"?: true | {"interface"?, "cert"?, "key"?, "host"?}, "origin"?: url, "ext"?: path}';
    if (!isObj(json.pages) || Object.keys(json.pages).some((k) => !["port", "lan", "origin", "ext"].includes(k)))
      throw new Error(`${where}: pages must be ${shape}`);
    const jp = json.pages;
    pages = {
      port: jp.port === undefined ? DEFAULT_PAGE_PORT : int(`${where}: pages.port`, jp.port, 1, 65535),
    };
    if (jp.lan !== undefined && jp.lan !== false) {
      const l = jp.lan === true ? {} : jp.lan;
      if (!isObj(l) || Object.keys(l).some((k) => !["interface", "cert", "key", "host"].includes(k)))
        throw new Error(
          `${where}: pages.lan must be true or {"interface"?: s, "cert"?: path, "key"?: path, "host"?: s}`,
        );
      for (const k of ["interface", "cert", "key", "host"] as const)
        if (l[k] !== undefined && (typeof l[k] !== "string" || l[k] === ""))
          throw new Error(`${where}: pages.lan.${k} must be a non-empty string`);
      if ((l.cert === undefined) !== (l.key === undefined))
        throw new Error(`${where}: pages.lan.cert and pages.lan.key go together`);
      if (l.host !== undefined && l.cert === undefined)
        throw new Error(`${where}: pages.lan.host names the host of pages.lan.cert: it needs cert and key`);
      const base = dirname(file);
      pages.lan = {
        ...(l.interface !== undefined ? { interface: l.interface as string } : {}),
        ...(l.cert !== undefined
          ? {
              own: ownCert(
                `${where}: pages.lan.cert`,
                pathFrom(base, l.cert as string),
                pathFrom(base, l.key as string),
              ),
            }
          : {}),
        ...(l.host !== undefined ? { host: l.host as string } : {}),
      };
    }
    if (jp.origin !== undefined) {
      if (typeof jp.origin !== "string") throw new Error(`${where}: pages.origin must be a string`);
      pages.origin = parseOrigin(`${where}: pages.origin`, jp.origin);
    }
    if (jp.ext !== undefined) {
      if (typeof jp.ext !== "string" || jp.ext === "") throw new Error(`${where}: pages.ext must be a path`);
      pages.ext = extFolder(`${where}: pages.ext`, pathFrom(dirname(file), jp.ext));
    }
  }
  if (!Array.isArray(json.robots) || json.robots.length === 0)
    throw new Error(`${where}: robots must be a non-empty array`);
  const at = (p: unknown, field: string): string => {
    if (typeof p !== "string" || p === "") throw new Error(`${where}: ${field} must be a path`);
    return pathFrom(dirname(file), p);
  };
  const robots = json.robots.map((r, i): RobotSource => {
    const f = `robots[${i}]`;
    if (!isObj(r)) throw new Error(`${where}: ${f} must be an object`);
    const onlyFields = (of: string, ...own: readonly string[]) => {
      const fields = ["source", "robot", "id", ...own];
      const stray = Object.keys(r).find((k) => !fields.includes(k));
      if (stray !== undefined)
        throw new Error(
          `${where}: ${f}.${stray} is not a field of a robot of ${of} (${fields.join(", ")}): remove it, or correct source`,
        );
    };
    const robotPath = at(r.robot, `${f}.robot`);
    if (r.id !== undefined && typeof r.id !== "string") throw new Error(`${where}: ${f}.id must be a string`);
    if (r.source === "pages") {
      onlyFields('source "pages"');
      const json = readJson(`${where}: ${f}.robot`, robotPath);
      const profile = parsePagesRobot(json, `${where}: ${f}.robot ${robotPath}`);
      pages ??= { port: DEFAULT_PAGE_PORT };
      return {
        source: "pages",
        id: r.id ?? profile.id,
        profile,
        name: nameOf(json, `${where}: ${f}.robot ${robotPath}`),
      };
    }
    const sources = ["twin", "robot", ...drivers.map((d) => d.id)];
    if (typeof r.source !== "string" || !sources.includes(r.source))
      throw new Error(
        `${where}: ${f}.source must be ${sources.map((s) => JSON.stringify(s)).join(", ")} or "pages", got ${JSON.stringify(r.source)}`,
      );
    const read = robotFile(drivers, `${where}: ${f}.robot`, robotPath);
    if (r.source === "twin") {
      onlyFields('source "twin"', "world", "seed");
      const room = at(r.world, `${f}.world`);
      const seed = r.seed === undefined ? 1 : int(`${where}: ${f}.seed`, r.seed, 0, 0xffffffff);
      return twinSource(read, `${where}: ${f}.world`, room, seed, r.id);
    }
    const d = r.source === "robot" ? driverFor(drivers, read) : driverById(drivers, r.source);
    onlyFields(`driver ${JSON.stringify(d.id)}`, ...d.fields);
    const c = {
      at: (name: string) => `${where}: ${f}.${name}`,
      path: (value: unknown, name: string) => at(value, `${f}.${name}`),
    };
    return hardwareSource(d, read, (o) => d.fromEntry(r, o), c, r.id);
  });
  return {
    robots,
    port: json.port === undefined ? DEFAULT_PORT : int(`${where}: port`, json.port, 1, 65535),
    pages,
    view,
  };
}

/** A robot flag with no file after it gets its example robot, when it has one. */
function withExampleRobot(argv: string[], drivers: Registry): string[] {
  const examples = new Map([
    ["--twin", EXAMPLE.robot],
    ["--pages", EXAMPLE.pages],
    ...drivers.flatMap((d) => (d.example === undefined ? [] : [[`--${d.id}`, d.example] as const])),
  ]);
  return argv.map((arg, i) => {
    const next = argv[i + 1];
    const example = examples.get(arg);
    return example === undefined || (next !== undefined && !next.startsWith("-")) ? arg : `${arg}=${example}`;
  });
}

type Options = NonNullable<ParseArgsConfig["options"]>;
/** The server's own flags with each driver's: `--<id>` and its options. Two meanings of one flag end the start. */
function withDriverFlags<T extends Options>(own: T, drivers: Registry): T {
  const out: Options = { ...own };
  for (const d of drivers)
    for (const [flag, type] of [[d.id, "string"], ...Object.entries(d.flags).map(([k, f]) => [k, f.type])] as [
      string,
      "string" | "boolean",
    ][]) {
      if (flag in out) throw new Error(`driver ${d.id}: --${flag} is already a flag of this server`);
      out[flag] = { type };
    }
  return out as T;
}

/** `--lan-cert <cert.pem> <key.pem>` takes two files: written here as `--lan-cert=<cert> --lan-key=<key>`. */
function withLanCertPair(argv: string[]): string[] {
  const i = argv.indexOf("--lan-cert");
  if (i === -1) return argv;
  const [cert, key] = [argv[i + 1], argv[i + 2]];
  if (cert === undefined || cert.startsWith("-") || key === undefined || key.startsWith("-"))
    throw new Error("--lan-cert needs two files: --lan-cert <cert.pem> <key.pem>");
  return [...argv.slice(0, i), `--lan-cert=${cert}`, `--lan-key=${key}`, ...argv.slice(i + 3)];
}

/** parseArgs keeps the last of a flag that is given twice: here that ends the start. The message shows no value. */
function givenOnce(args: string[], options: Options): void {
  const { tokens } = parseArgs({ args, options, strict: false, tokens: true });
  const flags = tokens.flatMap((t) => (t.kind === "option" ? [t.name] : []));
  const twice = flags.find((f, i) => options[f]?.type === "string" && flags.indexOf(f) !== i);
  if (twice !== undefined && !flags.includes("help"))
    throw new Error(
      `--${twice} is given twice and takes one value. Several robots go in a config file: --config <file.json> (--help shows its shape)`,
    );
}

/** parseArgs, except that its message for a word that belongs to no flag quotes it, and the word may be a secret. */
const readFlags: typeof parseArgs = (o) => {
  givenOnce([...(o?.args ?? [])], o?.options ?? {});
  try {
    return parseArgs(o);
  } catch (e) {
    if ((e as { code?: string }).code !== "ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL") throw e;
    // oxlint-disable-next-line eslint/preserve-caught-error -- the cause quotes the word
    throw new Error("a word on the command line belongs to no flag (it is not shown here). Quote a value with spaces");
  }
};

/** Reads the command line and every file it names. Throws with a message for the person at the terminal. */
export function loadConfig(argv: string[], drivers: Registry = DRIVERS): LocalConfig {
  const { values } = readFlags({
    args: withLanCertPair(withExampleRobot(argv, drivers)),
    strict: true,
    allowPositionals: false,
    options: withDriverFlags(
      {
        help: { type: "boolean" },
        config: { type: "string" },
        robot: { type: "string" },
        twin: { type: "string" },
        world: { type: "string" },
        seed: { type: "string" },
        port: { type: "string" },
        "log-file": { type: "string" },
        pages: { type: "string" },
        "page-port": { type: "string" },
        lan: { type: "boolean" },
        "lan-interface": { type: "string" },
        "lan-cert": { type: "string" },
        "lan-key": { type: "string" },
        "lan-host": { type: "string" },
        "page-origin": { type: "string" },
        "page-ext": { type: "string" },
        view: { type: "boolean" },
        "view-port": { type: "string" },
        name: { type: "string" },
        chat: { type: "boolean" },
        "chat-model": { type: "string" },
        "chat-usd": { type: "string" },
      },
      drivers,
    ),
  });
  // the drivers' own flags are not in the type of the server's
  const flags = values as Record<string, unknown>;
  if (values.help) throw new HelpAsked();
  // --log-file says where the log goes, not which robots run: it stands beside --config and beside no robot flag
  const given = Object.keys(values).filter((k) => k !== "log-file");
  if (values["log-file"] === "") throw new Error("--log-file needs a path");
  let config: LocalConfig;
  if (values.config !== undefined) {
    if (given.length > 1)
      throw new Error(
        `--config holds everything: remove ${given
          .filter((k) => k !== "config")
          .map((k) => `--${k}`)
          .join(", ")}`,
      );
    config = fromFile(fromRepo(values.config), drivers);
  } else {
    const robots: RobotSource[] = [];
    const needs = (flag: string, owner: string, on: boolean) => {
      if (!on) throw new Error(`--${flag} needs --${owner}`);
    };
    if (values.world !== undefined) needs("world", "twin", values.twin !== undefined);
    if (values.seed !== undefined) needs("seed", "twin", values.twin !== undefined);
    // --robot is read first: its file says which driver's flags may stand beside it
    const general = values.robot === undefined ? null : robotFile(drivers, "--robot", fromRepo(values.robot));
    const generalDriver = general && driverFor(drivers, general);
    if (generalDriver && flags[generalDriver.id] !== undefined)
      throw new Error(
        `--robot ${values.robot} is a robot of the driver ${generalDriver.id}, and so is --${generalDriver.id}: their flags would hold for both; name one here, or both in a --config file`,
      );
    const used = drivers.filter((d) => flags[d.id] !== undefined || d === generalDriver);
    if (values.port !== undefined) {
      const lending = drivers.filter((d) => d.page);
      needs(
        "port",
        lending.map((d) => d.id).join(" or --"),
        lending.some((d) => used.includes(d)),
      );
    }
    if (values["page-port"] !== undefined) needs("page-port", "pages", values.pages !== undefined);
    if (values.lan !== undefined) needs("lan", "pages", values.pages !== undefined);
    if (values["page-origin"] !== undefined) needs("page-origin", "pages", values.pages !== undefined);
    if (values["page-ext"] !== undefined) needs("page-ext", "pages", values.pages !== undefined);
    if (values["view-port"] !== undefined) needs("view-port", "view", values.view === true);
    if (values.chat !== undefined) needs("chat", "view", values.view === true);
    for (const flag of ["chat-model", "chat-usd"] as const)
      if (values[flag] !== undefined) needs(flag, "chat", values.chat === true);
    for (const flag of ["lan-interface", "lan-cert", "lan-key", "lan-host"] as const)
      if (values[flag] !== undefined) needs(flag, "lan", values.lan === true);
    if ((values["lan-cert"] === undefined) !== (values["lan-key"] === undefined))
      throw new Error("--lan-cert needs two files: --lan-cert <cert.pem> <key.pem>");
    if (values["lan-host"] !== undefined && values["lan-cert"] === undefined)
      throw new Error("--lan-host names the host of a certificate of your own: it needs --lan-cert");
    for (const d of drivers)
      for (const flag of Object.keys(d.flags)) if (flags[flag] !== undefined) needs(flag, d.id, used.includes(d));
    // --view (with its chat flags, and --name) alone shows the twin a bare start runs
    if (
      given.length === 0 ||
      given.every((k) => ["view", "view-port", "chat", "chat-model", "chat-usd", "name"].includes(k))
    ) {
      robots.push(twinSource(robotFile(drivers, "example robot", EXAMPLE.robot), "example world", EXAMPLE.world, 1));
    }
    for (const d of used) {
      const read = d === generalDriver ? general! : robotFile(drivers, `--${d.id}`, fromRepo(String(flags[d.id])));
      const c = { at: (name: string) => `--${name}`, path: (value: unknown) => fromRepo(String(value)) };
      robots.push(hardwareSource(d, read, (o) => d.fromFlags(flags, o), c));
    }
    if (values.twin !== undefined)
      robots.push(
        twinSource(
          robotFile(drivers, "--twin", fromRepo(values.twin)),
          "--world",
          values.world === undefined ? EXAMPLE.world : fromRepo(values.world),
          values.seed === undefined ? 1 : int("--seed", values.seed, 0, 0xffffffff),
        ),
      );
    if (values.pages !== undefined) {
      const path = fromRepo(values.pages);
      const json = readJson("--pages", path);
      const profile = parsePagesRobot(json, `--pages ${path}`);
      robots.push({ source: "pages", id: profile.id, profile, name: nameOf(json, `--pages ${path}`) });
    }
    // the person's name for the robot wins over the files': a robot and its twin share it
    if (values.name !== undefined) {
      const name = parseRobotName(values.name, "--name");
      for (const r of robots) r.name = name;
    }
    config = {
      robots,
      port: values.port === undefined ? DEFAULT_PORT : int("--port", values.port, 1, 65535),
      view: values.view
        ? {
            port:
              values["view-port"] === undefined ? DEFAULT_VIEW_PORT : int("--view-port", values["view-port"], 0, 65535),
            ...(values.chat ? { chat: chatConfig("--chat", values["chat-model"], values["chat-usd"]) } : {}),
          }
        : null,
      pages:
        values.pages === undefined
          ? null
          : {
              port:
                values["page-port"] === undefined
                  ? DEFAULT_PAGE_PORT
                  : int("--page-port", values["page-port"], 0, 65535),
              ...(values.lan
                ? {
                    lan: {
                      ...(values["lan-interface"] !== undefined ? { interface: values["lan-interface"] } : {}),
                      ...(values["lan-cert"] !== undefined
                        ? {
                            own: ownCert(
                              "--lan-cert",
                              fromRepo(values["lan-cert"]),
                              fromRepo(values["lan-key"] as string),
                            ),
                          }
                        : {}),
                      ...(values["lan-host"] !== undefined ? { host: values["lan-host"] } : {}),
                    },
                  }
                : {}),
              ...(values["page-origin"] !== undefined
                ? { origin: parseOrigin("--page-origin", values["page-origin"]) }
                : {}),
              ...(values["page-ext"] !== undefined
                ? { ext: extFolder("--page-ext", fromRepo(values["page-ext"])) }
                : {}),
            },
    };
  }
  if (config.pages && (config.pages.lan || config.pages.origin) && config.pages.port > 65533)
    throw new Error(
      `the page port is ${config.pages.port}: --lan takes the port after it and --page-origin the one after that; pick one up to 65533`,
    );
  if (config.view && !config.robots.some((r) => r.source === "twin"))
    throw new Error(
      '--view shows the simulated twins, and there is none: add --twin (a config file: a robot of source "twin")',
    );
  if (config.view)
    for (const r of config.robots) {
      const family = r.source === "twin" ? familyOf(drivers, r.robot, r.id) : null;
      if (family && !family.twin?.view)
        throw new Error(
          `--view cannot draw ${r.id}: the 3D page has no body for a robot of driver "${family.id}"; remove --view (its tools work without it)`,
        );
    }
  const ids = config.robots.map((r) => r.id);
  for (const id of ids)
    if (!ROBOT_ID.test(id))
      throw new Error(`robot id ${JSON.stringify(id)}: lowercase letters, digits, _ and -, at most 48 characters`);
  const twice = ids.filter((id, i) => ids.indexOf(id) !== i);
  if (twice.length) throw new Error(`each robot needs its own id, got ${twice[0]} twice: set "id" in a --config file`);
  for (const d of drivers)
    if (d.single !== undefined && config.robots.filter((r) => r.source === d.id).length > 1) throw new Error(d.single);
  if (values["log-file"] !== undefined) config.logFile = fromRepo(values["log-file"]);
  return config;
}
