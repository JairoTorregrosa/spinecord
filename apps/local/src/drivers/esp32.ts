// The ESP32 family (CONTRACT §3, `driver: "esp32"`) and the one way to reach it, `--esp32`: a robot whose board runs
// firmware/esp32, over Wi-Fi. The robot starts offline and is connected in the background, at start and each time the
// link closes, until a link holds; only the first of these links takes the board from another server. Its twin is the emulated board of packages/sim-esp32 behind the same provider.
import {
  parseAddress,
  parseEsp32File,
  showAddress,
  boardConfig,
  ESP32,
  DEFAULT_PORT,
  type BoardAddress,
  type Esp32RobotFile,
} from "../../../../packages/driver-esp32/src/robot-file";
import { Esp32Provider } from "../../../../packages/driver-esp32/src/provider";
import { TcpLineTransport } from "../../../../packages/driver-esp32/src/tcp";
import { readToken, TOKEN_ENV, type BoardToken } from "../../../../packages/driver-esp32/src/token";
import { RuntimeError } from "../../../../packages/protocol/types";
import { createRuntime } from "../../../../packages/runtime/runtime";
import { realClock } from "../../../../packages/runtime/clock";
import { checkTwinnable, ECHO_CM, SimEsp32 } from "../../../../packages/sim-esp32/sim";
import { parseWorld, World } from "../../../../packages/sim-world/world";
import { keepAttached } from "../attach";
import type { SensorKind } from "../../../twin-view/src/messages";
import { isObj } from "../inputs";
import type { Driver, FamilyTwin, HardwareSource, OptionsContext, RobotFamily, TwinSource, TwinView } from "./driver";

export interface Esp32Source extends HardwareSource {
  source: "esp32";
  robot: Esp32RobotFile;
  address: BoardAddress;
  /** Prints as where it was read, never as itself. */
  token: BoardToken;
}
/**
 * A token the board refused is not shown to it again for this long: five wrong ones in a row and the board refuses
 * everybody for 10 s, whoever has the right one included.
 */
const REFUSED_PAUSE_MS = 60_000;

/** What the page shows of each type of sensor. A twin has no analog one (checkTwinnable). */
const SENSOR_KIND = { "hc-sr04": "ultrasonic", mpu6050: "gyro", digital: "touch" } as const;

/** The emulated robot as the 3D view shows it: its wheels as they really are, not as the profile believes them. */
function viewOf(
  { hardware, pair, profile }: Esp32RobotFile,
  sim: SimEsp32,
  real: NonNullable<TwinSource["build"]>["drive"] = {},
): TwinView {
  const id = (name: string) => `${ESP32}.${name}`;
  const by = <V, W>(o: Record<string, V>, to: (v: V, name: string) => W): Record<string, W> =>
    Object.fromEntries(Object.entries(o).map(([name, v]) => [id(name), to(v, name)]));
  const d = profile.drivetrain;
  const sensors = by(hardware.sensors, (s): SensorKind => SENSOR_KIND[s.type as keyof typeof SENSOR_KIND]);
  return {
    meta: () => ({
      drivetrain: d
        ? {
            left: id(pair!.left),
            right: id(pair!.right),
            wheel_diameter_cm: real.wheel_diameter_cm ?? d.wheel_diameter_cm,
            axle_track_cm: real.axle_track_cm ?? d.axle_track_cm,
            forward_sign: 1, // the board counts forward as positive, whatever `invert` says
          }
        : null,
      motors: by(hardware.motors, ({ rated_deg_s, encoder: e }) => ({
        kind: "gear",
        max_deg_s: rated_deg_s,
        // two channels come from a chip on the motor's own shaft: no disc to see
        ...("pin" in e && { slots: e.counts_per_rev }),
      })),
      sensors,
    }),
    peek() {
      const p = sim.peek();
      return {
        motors: by(p.motors, (m, name) => ({
          kind: "gear",
          tacho_deg: m.deg,
          speed_pct: (100 * m.speed_deg_s) / hardware.motors[name]!.rated_deg_s,
          blocked: m.held,
          coasting: m.coasting,
        })),
        sensors: by(p.sensors, (readings, name) => ({ kind: sensors[id(name)]!, readings })),
        ...(p.battery_v !== null && { battery: { v: p.battery_v } }),
      };
    },
    echo_cm: ECHO_CM.max,
  };
}

const twin: FamilyTwin = {
  section: ESP32,
  parts: [],
  body: "esp32-car",
  check(t, where) {
    const no = (field: string, why: string) => {
      throw new Error(`${where}: twin.${field} ${why}: remove it`);
    };
    const own = t[ESP32];
    if (own !== undefined) {
      const dead = isObj(own) && Object.keys(own).join() === "dead_duty_pct" ? own.dead_duty_pct : undefined;
      if (typeof dead !== "number" || !(dead >= 0 && dead <= 100))
        throw new Error(
          `${where}: twin.${ESP32} must be {dead_duty_pct}, the power under which the motors really do not turn (0 to 100); what is wired is in hardware`,
        );
    }
    if (t.view !== undefined)
      no("view", "is how the 3D page puts an EV3 together, and this robot is drawn from the rest of its file");
    const drive = isObj(t.drive) ? t.drive : {};
    for (const k of ["mass_g", "grip", "tread"])
      if (drive[k] !== undefined) no(`drive.${k}`, "decides whether wheels slip at a wall, and this twin stalls there");
  },
  fit(world, robot, at) {
    try {
      checkTwinnable((robot as Esp32RobotFile).hardware, parseWorld(world));
    } catch (e) {
      const m = (e as Error).message;
      throw new Error(`${m.startsWith("hardware") ? at.robot : at.world}: ${m}`, { cause: e });
    }
    return world;
  },
  build(s, time = { now: () => performance.now(), sleep: (ms) => realClock.sleep(ms) }) {
    const robot = s.robot as Esp32RobotFile;
    const { dead_duty_pct } = (s.build?.[ESP32] ?? {}) as { dead_duty_pct?: number };
    const sim = new SimEsp32({
      world: new World(parseWorld(s.world), s.seed),
      robot,
      drive: s.build?.drive,
      dead_duty_pct,
      ...time,
    });
    const { config, token } = sim;
    const provider = new Esp32Provider(sim.link(), { config, token, roles: robot.profile.roles, ...time });
    // a board's time goes on while somebody is connected
    return {
      host: sim,
      view: viewOf(robot, sim, s.build?.drive),
      providers: [provider],
      close: () => provider.close(),
    };
  },
  describe(s) {
    const { hardware, pair, profile } = s.robot as Esp32RobotFile;
    const roleOf = new Map(Object.entries(profile.roles).map(([role, device]) => [device, role]));
    const named = (name: string, what: string) => {
      const role = roleOf.get(`${ESP32}.${name}`);
      return `${name} ${what}${role && role !== name ? ` (${role})` : ""}`;
    };
    const d = profile.drivetrain,
      real = s.build?.drive ?? {},
      b = parseWorld(s.world).body;
    const really = (k: "wheel_diameter_cm" | "axle_track_cm") =>
      real[k] !== undefined && real[k] !== d?.[k] ? ` (really ${real[k]} cm)` : "";
    return [
      [
        ...Object.keys(hardware.motors).map((n) => named(n, "motor")),
        ...Object.entries(hardware.sensors).map(([n, x]) => named(n, x.type)),
        ...(hardware.battery ? ["battery"] : []),
      ].join(", ") || "nothing wired",
      d
        ? `pair ${pair!.left}+${pair!.right}, wheel ${d.wheel_diameter_cm} cm${really("wheel_diameter_cm")}, axle track ${d.axle_track_cm} cm${really("axle_track_cm")}, heading from ${d.heading ? `${d.heading.device}.${d.heading.channel}` : "the wheel encoders"}`
        : "no drivetrain",
      `footprint ${b.front_cm} cm ahead of the axle, ${b.back_cm} behind, ${2 * b.half_width_cm} wide`,
      s.ownBuild ? "footprint from the robot file's twin" : "footprint from the world (the robot file has no twin)",
    ].join("; ");
  },
  warnings(s) {
    const d = s.robot.profile.drivetrain;
    const width = 2 * parseWorld(s.world).body.half_width_cm;
    return d && d.axle_track_cm > width
      ? [
          {
            check: "footprint",
            reason: `axle track ${d.axle_track_cm} cm is wider than the footprint (${width} cm wide)`,
            next: "write how wide the robot is, wheels included, as twin.body.half_width_cm (half of it)",
          },
        ]
      : [];
  },
};

export const ESP32_FAMILY: RobotFamily = {
  id: ESP32,
  provider: ESP32,
  keys: ["hardware", "pair", "address"],
  hardware: ["motors", "sensors", "battery"],
  help: {
    shape: `{driver: "${ESP32}", hardware, profile, pair?, address?, twin?, description?, name?}`,
    notes: `Its
hardware says which pin of the board does what (firmware/esp32/README.md; deployments/example/robots/car.json is
one); the board's token is never in the file.`,
  },
  parse: parseEsp32File,
  twin,
};

function whereItIs(value: unknown, name: string, c: OptionsContext): BoardAddress {
  if (value !== undefined) return parseAddress(value, c.at(name));
  const { address } = c.robot as Esp32RobotFile;
  if (address) return address;
  throw new Error(`${c.where}: where is the board? Give ${c.at(name)} <host[:port]>, or address in the robot file`);
}

export const esp32: Driver<Esp32Source> = {
  id: ESP32,
  family: ESP32_FAMILY,
  help: {
    flags: `\
  --esp32 <robot.json>           a robot whose ESP32 runs firmware/esp32, over Wi-Fi; a board that is off or out of
                                 reach is listed offline and connected as soon as it answers
    --address <host[:port]>      where it is (default: address in the robot file; port ${DEFAULT_PORT})
    --token-file <file>          a file that holds the board's token and nothing else (default: the environment
                                 variable ${TOKEN_ENV}, where the client that starts this server passes it on)`,
    config: `{"source": "esp32", "robot": path, "id"?: s, "address"?: s, "token_file"?: path}`,
  },
  flags: { address: { type: "string" }, "token-file": { type: "string", path: true } },
  fromFlags(flags, c) {
    const file = flags["token-file"];
    return {
      address: whereItIs(flags.address, "address", c),
      token: readToken(file === undefined ? undefined : c.path(file, "token-file"), c.at("token-file")),
    };
  },
  fields: ["address", "token_file"],
  fromEntry({ address, token_file }, c) {
    return {
      address: whereItIs(address, "address", c),
      token: readToken(token_file === undefined ? undefined : c.path(token_file, "token_file"), c.at("token_file")),
    };
  },
  warnings({ token: { file } }, mode) {
    const bits = file === undefined ? null : mode(file);
    return bits !== null && bits & 0o077
      ? [
          {
            check: "token file",
            reason: `other users of this computer can open ${file} (mode ${(bits & 0o777).toString(8)}), and whoever has the token can drive the robot`,
            next: `chmod 600 "${file}"`,
          },
        ]
      : [];
  },
  attach(s, c) {
    const at = showAddress(s.address);
    const robot = c.robot(
      `Check that the board is on, provisioned and on this computer's network (${at}), and that its token is the one of ${s.token.from}; this server keeps trying by itself.`,
    );
    const { robot: file } = s;
    const profile = { ...file.profile, id: s.id };
    const config = boardConfig(file, profile);
    // a server started now takes the robot from one that drives it; from then on it only takes a robot that is free
    let taking = true;
    let refused: { until: number; error: RuntimeError } | null = null;
    const link = keepAttached(
      robot,
      () => {
        if (refused && performance.now() < refused.until) throw refused.error;
        let down!: (reason: string) => void;
        const closed = new Promise<string>((resolve) => (down = resolve));
        const provider = new Esp32Provider(new TcpLineTransport(s.address), {
          config,
          token: s.token,
          roles: profile.roles,
          takeOver: () => {
            const first = taking;
            taking = false;
            return first;
          },
          onDown: down,
          onRefused: (error) => (refused = { until: performance.now() + REFUSED_PAUSE_MS, error }),
        });
        return {
          runtime: createRuntime({ profile, providers: [provider, ...c.lent] }),
          onClose: (cb) => void closed.then(cb),
          taken: () => provider.taken,
          close: () => provider.close(),
        };
      },
      { log: (ev, fields) => c.log(`esp32_${ev}`, { robot_id: s.id, ...fields }), reconnectMs: c.reconnectMs },
    );
    link.start();
    return { robot, end: link.end, close: link.close };
  },
};
