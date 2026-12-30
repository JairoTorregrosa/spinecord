// The EV3 family (CONTRACT §3, `driver: "ev3"`, the default): its robot file, and its twin, a simulated brick driven by
// the real Ev3Provider. Both ways to reach a real EV3 (ev3.ts, ev3dev.ts) are of this family.
import { Ev3Provider } from "../../../../packages/driver-ev3/provider";
import { parseRobotFile, type RobotFile } from "../../../../packages/driver-ev3/robot-file";
import rolling from "../../../../packages/lego-parts/data/rolling.json";
import type { RobotFileBase } from "../../../../packages/protocol/robot-file";
import type { Limits } from "../../../../packages/protocol/types";
import {
  LARGE_DEG_S,
  MEDIUM_DEG_S,
  SIM_BRICK_LOOP_RATE_HZ,
  SimBrick,
  drivetrainFromProfile,
  type SensorPeek,
} from "../../../../packages/sim-ev3/brick";
import { parseBrickPorts, type BrickPorts } from "../../../../packages/sim-ev3/ports";
import type { PhysicalDrive } from "../../../../packages/sim-world/physical-drive";
import {
  DEFAULT_BODY,
  ULTRASONIC_MAX_CM,
  ULTRASONIC_NO_ECHO_CM,
  World,
  parseWorld,
} from "../../../../packages/sim-world/world";
import type { MotorState, RobotMeta, SensorState } from "../../../twin-view/src/messages";
import { placeIn } from "../../../twin-view/src/place";
import {
  distancePort,
  eyeOfPlace,
  POSE_FIELDS,
  poseOfBody,
  resolveDistancePose,
} from "../../../twin-view/src/sensor-pose";
import { isObj } from "../inputs";
import { moduleCm, sensorEye } from "../sensor-eyes";
import { asTwinField, BODY_MOVES, type TwinBuild } from "../twin-build";
import type { FamilyTwin, RobotFamily, TwinSource, TwinView } from "./driver";

const PORTS = ["A", "B", "C", "D", "S1", "S2", "S3", "S4"] as const;
/** The words of `twin.unconfirmed` that change how an EV3 moves. */
export const MOVES = [...PORTS, ...BODY_MOVES] as const;

// What the registry hands this family was parsed by it (`parse` below), so a RobotFileBase here is a RobotFile.

/**
 * The world with its distance sensor's pose in `body`: what the body states, and what the look's place for that
 * sensor says of its eye (distance_sensor_x_cm, _y_cm, _z_cm, _yaw_deg) written in where the body is silent (apps/twin-view/src/sensor-pose.ts). The physics reads from that pose and the page draws the sensor there,
 * so the two cannot part. Throws when the body and the place disagree on a side or a direction.
 */
function withSensorPose(
  world: Record<string, unknown>,
  ports: BrickPorts,
  where: { file: string; at: "twin" | "" },
): Record<string, unknown> {
  const pre = where.at ? "twin." : "";
  const look = lookEye(world, ports, `${where.file}: ${pre}${where.at ? "view" : "extensions.view"}`);
  if (!look) return world;
  const { eye, body } = look;
  const placeAt = `${where.file}: ${pre}${where.at ? "view" : "extensions.view"}.sensors.${look.port}`;
  const pose = resolveDistancePose(body, eye, poseOfBody(DEFAULT_BODY), {
    body: `${where.file}: ${pre}body`,
    place: placeAt,
  });
  // only what the place settles is written in: a body that states it all, or a look that places nothing, stays as it is
  const value = { x: pose.x_cm, y: pose.y_cm, z: pose.z_cm, yaw: pose.yaw_deg };
  const added: Record<string, number> = {};
  for (const [k, field] of Object.entries(POSE_FIELDS) as [keyof typeof POSE_FIELDS, string][])
    if (body[field] === undefined && eye?.[k] != null) added[field] = value[k];
  const back = body.back_cm ?? DEFAULT_BODY.back_cm;
  if (added.distance_sensor_x_cm !== undefined && added.distance_sensor_x_cm < -back)
    throw new Error(
      `${placeAt} puts the distance sensor's eye ${-added.distance_sensor_x_cm} cm behind the axle, past the back of the body (${pre}body.back_cm ${back}${body.back_cm === undefined ? ", the default" : ""}): move the sensor forward in the look, or write how far the body reaches behind the axle in ${pre}body.back_cm`,
    );
  const front = body.front_cm ?? DEFAULT_BODY.front_cm;
  if (added.distance_sensor_x_cm !== undefined && added.distance_sensor_x_cm > front)
    throw new Error(
      `${placeAt} puts the distance sensor's eye ${added.distance_sensor_x_cm} cm ahead of the axle, past the front of the body (${pre}body.front_cm ${front}${body.front_cm === undefined ? ", the default" : ""}): move the sensor back in the look, or write how far the body reaches ahead of the axle in ${pre}body.front_cm`,
    );
  const half = body.half_width_cm ?? DEFAULT_BODY.half_width_cm;
  const y = added.distance_sensor_y_cm;
  if (y !== undefined && Math.abs(y) > half)
    throw new Error(
      `${placeAt} puts the distance sensor's eye ${Math.abs(y)} cm to the ${y < 0 ? "right" : "left"} of the centre line, past the side of the body (${pre}body.half_width_cm ${half}${body.half_width_cm === undefined ? ", the default" : ""}): move the sensor in in the look, or write how wide the body is in ${pre}body.half_width_cm`,
    );
  return Object.keys(added).length ? { ...world, body: { ...body, ...added } } : world;
}

/** The distance sensor's port, what its look's place says of its eye (null: no place), and the world's raw body. */
function lookEye(
  world: Record<string, unknown>,
  ports: BrickPorts,
  viewAt = "the look",
): {
  port: string;
  eye: ReturnType<typeof eyeOfPlace> | null;
  centre: { x: number | null; z: number | null } | null;
  body: Record<string, number>;
} | null {
  const d = distancePort(ports.sensors);
  if (!d) return null;
  const ext = isObj(world.extensions) ? world.extensions : {};
  const view = isObj(ext.view) ? ext.view : {};
  const raw = isObj(view.sensors) ? view.sensors[d.port] : undefined;
  const body = (isObj(world.body) ? world.body : {}) as Record<string, number>;
  if (!isObj(raw)) return { port: d.port, eye: null, centre: null, body };
  const p = placeIn(raw, moduleCm());
  const eyeOrRefuse = <T>(f: () => T): T => {
    try {
      return f();
    } catch (e) {
      throw new Error(`${viewAt}.sensors.${d.port} ${(e as Error).message}`, { cause: e });
    }
  };
  return {
    port: d.port,
    eye: eyeOrRefuse(() =>
      eyeOfPlace(sensorEye(d.kind), p, { facing: p.facing !== null, yaw: typeof raw.yaw_deg === "number" }),
    ),
    centre: { x: p.x, z: p.z },
    body,
  };
}

/** How far (cm) a look's place may put the distance sensor from the body's x or z before `--doctor` says so: past a
 *  photo's estimate on the half-module grid and the few cm between a part's centre and its eye. */
export const POSE_CLASH_CM = 2;

/**
 * For `--doctor`: a look's place for the distance sensor grossly elsewhere than the body's x or z says (more than
 * POSE_CLASH_CM from both the place's number and the eye it puts there, or the eye on the other side of the axle).
 * The body's numbers win, in the reading and the drawing, so a place near them, or one that copies them, says
 * nothing; null then, and when only one of them gives the number.
 */
export function sensorPoseClash(world: unknown, ownBuild: boolean): { reason: string; next: string } | null {
  const w = (isObj(world) ? world : {}) as Record<string, unknown>;
  const ev3 = isObj(w.extensions) ? w.extensions.ev3 : undefined;
  let ports: BrickPorts;
  try {
    ports = ev3 === undefined ? { motors: {}, sensors: {} } : parseBrickPorts(ev3);
  } catch {
    return null; // the world was refused already, naming the field
  }
  const look = lookEye(w, ports);
  if (!look?.eye || !look.centre) return null;
  const pre = ownBuild ? "twin." : "";
  const r1 = (v: number) => Math.round(v * 10) / 10;
  const ahead = (v: number) => (v < 0 ? `${r1(-v)} cm behind the axle` : `${r1(v)} cm ahead of the axle`);
  const out: string[] = [];
  const fields: string[] = [];
  for (const k of ["x", "z"] as const) {
    const v = look.eye[k],
      c = look.centre[k],
      b = look.body[POSE_FIELDS[k]];
    if (v === null || c === null || b === undefined) continue;
    const far = Math.min(Math.abs(v - b), Math.abs(c - b)) > POSE_CLASH_CM;
    const across = k === "x" && Math.sign(v) !== Math.sign(b) && Math.min(Math.abs(v), Math.abs(b)) >= 1;
    if (!far && !across) continue;
    fields.push(k);
    out.push(
      k === "x"
        ? `${ahead(v)}, where ${pre}body.${POSE_FIELDS.x} says ${ahead(b)}`
        : `${r1(v)} cm above the floor, where ${pre}body.${POSE_FIELDS.z} says ${b}`,
    );
  }
  if (!out.length) return null;
  const at = `${pre}${ownBuild ? "view" : "extensions.view"}.sensors.${look.port}`;
  return {
    reason: `${at} puts the distance sensor's eye ${out.join(", and ")}: the twin reads from and draws it at the body's numbers`,
    next: `if the sensor really sits where the look puts it, write its eye's ${fields.join(" and ")} in ${pre}body; if the body is right, take ${fields.map((f) => `${f}_cm`).join(" and ")} out of ${at}`,
  };
}

/** Roles, heading and pair against the ports the twin has. */
function checkPorts(
  robot: RobotFile,
  ports: BrickPorts,
  at: { build: boolean; from: string; robot: string; world: string },
): void {
  const where = at.build
    ? `${at.from} (in the robot file)`
    : `${at.from} (in the world: this robot file has no twin section, so its twin takes the world's ports)`;
  const fix = (field: string, plug: string) =>
    at.build
      ? `add ${plug} to twin.ev3 of ${at.robot}, or change ${field}`
      : `add a twin section to ${at.robot} with ${plug} in twin.ev3 (what is plugged into this robot), or change ${field}`;
  const list = (o: object) =>
    Object.entries(o)
      .map(([p, k]) => `${p} ${k}`)
      .join(", ") || "nothing";
  const plugged = `motors: ${list(ports.motors)}; sensors: ${list(ports.sensors)}`;
  const need = (field: string, device: string) => {
    if (device === "ev3.pair" && !robot.pair)
      throw new Error(
        `${at.robot}: ${field} names ev3.pair, and the file has no pair: add "pair": {"left": <port>, "right": <port>} with the two drive motors, or change ${field}`,
      );
    const m = /^ev3\.([A-D])$/.exec(device);
    if (m && !ports.motors[m[1] as keyof BrickPorts["motors"]])
      throw new Error(
        `${at.robot}: ${field} names ${device}, and the twin has no motor on port ${m[1]} (${where} has ${plugged}): ${fix(field, `"motors": {"${m[1]}": "large"} (or "medium")`)}`,
      );
    const s = /^ev3\.S([1-4])$/.exec(device);
    if (s && !ports.sensors[s[1] as keyof BrickPorts["sensors"]])
      throw new Error(
        `${at.robot}: ${field} names ${device}, and the twin has no sensor on port ${s[1]} (${where} has ${plugged}): ${fix(field, `"sensors": {"${s[1]}": "<touch|color|ultrasonic|gyro|ir>"}`)}`,
      );
  };
  const { profile, pair } = robot;
  for (const [role, device] of Object.entries(profile.roles)) need(`profile.roles.${role}`, device);
  const d = profile.drivetrain;
  if (d?.heading && !(d.heading.device in profile.roles)) need("profile.drivetrain.heading.device", d.heading.device);
  if (d && d.pair_device.startsWith("ev3.") && d.pair_device !== "ev3.pair")
    throw new Error(
      `${at.robot}: profile.drivetrain.pair_device must be "ev3.pair" (the synced pair of the ports in pair), got ${JSON.stringify(d.pair_device)}`,
    );
  if (pair)
    for (const side of ["left", "right"] as const)
      if (!ports.motors[pair[side]])
        throw new Error(
          `${at.robot}: pair.${side} is port ${pair[side]}, and the twin has no motor there (${where} has ${plugged}): ${fix(`pair.${side}`, `"motors": {"${pair[side]}": "large"}`)}`,
        );
}

/** One tyre's or track's width in cm, from the parts map: the track the look names (else the one rolling nearest the
 * wheel diameter), or the EV3 tyre nearest the wheel diameter. */
function treadWidthCm(build: TwinBuild | null | undefined, diameter: number): number {
  const part = (key: string) => {
    const p = rolling.parts.find((x) => x.key === key);
    if (!p) throw new Error(`lego-parts: no ${key} in rolling.json`);
    return { d: (p.outer_diameter_mm?.value ?? 0) / 10, w: p.width_mm.value / 10 };
  };
  const view = build?.view as { drive?: string; track?: string } | undefined;
  if (view?.drive === "tracks") {
    const kind = view.track ?? (Math.abs(diameter - 3.68) <= Math.abs(diameter - 5.52) ? "rubber" : "links");
    return part(kind === "rubber" ? "track_rubber" : "tread_link").w;
  }
  const tyres = ["tyre_56x28", "tyre_43x22", "tyre_69x36"].map(part);
  return tyres.reduce((a, b) => (Math.abs(b.d - diameter) < Math.abs(a.d - diameter) ? b : a)).w;
}

/** A build no robot can have: wheels further apart than the body is wide. Null when the file is consistent.
 * The axle track runs between the middles of the two tyres or tracks, so a footprint the file writes is at least
 * the axle track plus one tyre or track width (half of it on each side); the package's default footprint (no
 * `twin.body.half_width_cm`) only at least the axle track. */
function footprintClash(robot: RobotFile, world: unknown, build?: TwinBuild | null): string | null {
  const d = robot.profile.drivetrain;
  if (d?.axle_track_cm === undefined) return null;
  const width = 2 * parseWorld(world).body.half_width_cm;
  const written = (build?.body as { half_width_cm?: number } | undefined)?.half_width_cm !== undefined;
  if (!written)
    return d.axle_track_cm > width
      ? `axle track ${d.axle_track_cm} cm is wider than the footprint (${width} cm wide)`
      : null;
  const need = Math.round((d.axle_track_cm + treadWidthCm(build, d.wheel_diameter_cm)) * 10) / 10;
  return width < need
    ? `footprint ${width} cm wide is narrower than the axle track ${d.axle_track_cm} cm plus one tyre or track width (${need} cm)`
    : null;
}

/** One line of what a twin will have, for `--doctor`: ports, pair and drivetrain, footprint, and where they came from. */
export function describeTwin(
  file: RobotFileBase,
  world: unknown,
  ownBuild: boolean,
  physical: PhysicalDrive = {},
): string {
  const robot = file as RobotFile;
  const cfg = parseWorld(world);
  const ports = cfg.extensions.ev3 === undefined ? { motors: {}, sensors: {} } : parseBrickPorts(cfg.extensions.ev3);
  const roleOf = new Map(Object.entries(robot.profile.roles).map(([r, dev]) => [dev, r]));
  const port = (id: string, kind: string) =>
    `${id} ${kind}${roleOf.has(`ev3.${id}`) ? ` (${roleOf.get(`ev3.${id}`)})` : ""}`;
  const motors = Object.entries(ports.motors).map(([p, k]) => port(p, k));
  const sensors = Object.entries(ports.sensors).map(([p, k]) => port(`S${p}`, k));
  const d = robot.profile.drivetrain;
  // what the twin physically has, where it is not what the profile believes (the profile is what a person calibrates)
  const really = (k: "wheel_diameter_cm" | "axle_track_cm") =>
    physical[k] !== undefined && physical[k] !== d?.[k] ? ` (really ${physical[k]} cm)` : "";
  const scrub = physical.turn_scrub ? `, turns scrub ${physical.turn_scrub}` : "";
  const drive = d
    ? `pair ${robot.pair!.left}+${robot.pair!.right}, wheel ${d.wheel_diameter_cm} cm${really("wheel_diameter_cm")}, axle track ${d.axle_track_cm} cm${really("axle_track_cm")}${scrub}, forward_sign ${d.forward_sign}, heading from ${d.heading ? `${d.heading.device}.${d.heading.channel}` : "the wheel encoders"}`
    : robot.pair
      ? `pair ${robot.pair.left}+${robot.pair.right}, no drivetrain`
      : "no drivetrain";
  const b = cfg.body;
  const kinds: string[] = Object.values(ports.sensors);
  const look = cfg.extensions.view;
  return [
    `ports ${[...motors, ...sensors].join(", ") || "none"}`,
    drive,
    [
      `footprint ${b.front_cm} cm ahead of the axle, ${b.back_cm} behind, ${2 * b.half_width_cm} wide`,
      ...(kinds.includes("color") ? [`color sensor ${b.color_sensor_x_cm} cm ahead`] : []),
      ...(kinds.includes("ultrasonic") || kinds.includes("ir")
        ? [
            `distance sensor's eye ${b.distance_sensor_x_cm === 0 ? "over the axle" : b.distance_sensor_x_cm < 0 ? `${-b.distance_sensor_x_cm} cm behind` : `${b.distance_sensor_x_cm} cm ahead`}, ${b.distance_sensor_y_cm === 0 ? "on the centre line" : b.distance_sensor_y_cm < 0 ? `${-b.distance_sensor_y_cm} right` : `${b.distance_sensor_y_cm} left`}, ${b.distance_sensor_z_cm} up, looking ${b.distance_sensor_yaw_deg === 0 ? "straight ahead" : `${b.distance_sensor_yaw_deg}° from ahead`}`,
          ]
        : []),
    ].join(", "),
    `look ${
      (isObj(look)
        ? Object.keys(look)
            .filter((k) => k !== "unconfirmed")
            .join(", ")
        : "") || "default"
    }`,
    ownBuild ? "build from the robot file's twin" : "build from the world (the robot file has no twin)",
  ].join("; ");
}

const motorId = (port: string) => `ev3.${port}`;
const sensorId = (port: string) => `ev3.S${port}`;

/** What a sensor reads in its current mode, by the channel the tools give it (packages/driver-ev3); {} for none. */
function readingsOf({ kind, mode, values }: SensorPeek): SensorState["readings"] {
  const [a, b] = values;
  if (kind === null || a === undefined) return {};
  // the EV3 gyro counts clockwise, the contract counter-clockwise
  const ccw = (v: number) => (v === 0 ? 0 : -v);
  switch (kind) {
    case "touch":
      return mode === 0 ? { pressed: a } : { bumps: a };
    case "color":
      return mode === 0
        ? { reflected_pct: a }
        : mode === 1
          ? { ambient_pct: a }
          : mode === 2
            ? { color: a }
            : { rgb: values };
    case "ultrasonic":
      return mode === 0
        ? { distance_cm: a === ULTRASONIC_NO_ECHO_CM ? null : a }
        : mode === 1
          ? { distance_in: a }
          : { heard: a };
    case "gyro":
      return mode === 0
        ? { angle_deg: ccw(a) }
        : mode === 1
          ? { rate_deg_s: ccw(a) }
          : { angle_deg: ccw(a), rate_deg_s: ccw(b!) };
    case "ir":
      return { proximity_pct: a };
  }
}

/** The brick as the 3D view shows it: its ports, a port with nothing on it included. */
function viewOf(brick: SimBrick): TwinView {
  const keyed = <P extends string, V, W>(o: Partial<Record<P, V>>, id: (port: string) => string, to: (v: V) => W) =>
    Object.fromEntries(Object.entries(o).map(([p, v]) => [id(p), to(v as V)])) as Record<string, W>;
  return {
    meta() {
      const d = brick.drivetrain;
      const motors: RobotMeta["motors"] = keyed(brick.ports.motors, motorId, (kind) => ({
        kind,
        max_deg_s: kind === "medium" ? MEDIUM_DEG_S : LARGE_DEG_S,
      }));
      return {
        drivetrain: d && {
          left: motorId(d.left),
          right: motorId(d.right),
          wheel_diameter_cm: d.wheel_diameter_cm,
          axle_track_cm: d.axle_track_cm,
          forward_sign: d.forward_sign,
        },
        motors,
        sensors: keyed(brick.ports.sensors, sensorId, (kind) => kind),
      };
    },
    peek() {
      const p = brick.peek();
      return {
        motors: Object.fromEntries(
          p.motors.map(({ port, type, ...m }): [string, MotorState] => [motorId(port), { kind: type, ...m }]),
        ),
        sensors: Object.fromEntries(
          p.sensors.map((s): [string, SensorState] => [sensorId(s.port), { kind: s.kind, readings: readingsOf(s) }]),
        ),
        battery: { v: p.battery_v, pct: p.battery_pct },
      };
    },
    echo_cm: ULTRASONIC_MAX_CM,
    panel: {
      peek: () => ({
        led: brick.led,
        lcd: [...brick.lcd],
        buttons: [...brick.buttons].sort((a, b) => a - b),
      }),
      press: (button, down) => brick.pressButton(button, down),
    },
    tones: () => ({ count: brick.toneCount, newest: brick.tones }),
  };
}

/** The simulated brick of an EV3's twin, and the real provider on it. */
export function ev3Twin(s: TwinSource, time?: Parameters<FamilyTwin["build"]>[1]) {
  const { pair, hardware, profile } = s.robot as RobotFile;
  const brick = new SimBrick({
    world: new World(parseWorld(s.world), s.seed),
    // the brick rolls on what the robot physically is; the runtime plans with what its profile believes
    drivetrain: drivetrainFromProfile(profile, pair, s.build?.drive),
    ...(time && { now: time.now }),
  });
  return {
    host: brick,
    brick,
    view: viewOf(brick),
    providers: [
      (limits: Limits) =>
        new Ev3Provider(brick, {
          limits,
          hardware,
          pair,
          roles: profile.roles,
          // the twin's motors, each type at its own speed
          degPerSecAt100: LARGE_DEG_S,
          mediumDegPerSecAt100: MEDIUM_DEG_S,
          loopRateHz: SIM_BRICK_LOOP_RATE_HZ,
          ...time,
        }),
    ],
  };
}

const twin: FamilyTwin = {
  section: "ev3",
  parts: PORTS,
  body: "ev3",
  check({ ev3 }, where) {
    if (ev3 !== undefined) asTwinField(where, "extensions.ev3", "ev3", () => void parseBrickPorts(ev3));
  },
  fit(world, robot, at) {
    const ev3 = isObj(world.extensions) ? world.extensions.ev3 : undefined;
    const from = at.build ? `${at.robot}: twin.ev3` : `${at.world}: extensions.ev3`;
    let ports: BrickPorts = { motors: {}, sensors: {} };
    try {
      if (ev3 !== undefined) ports = parseBrickPorts(ev3);
    } catch (e) {
      // the build's own ev3 was checked when the robot file was read: this is the world's
      throw new Error(`${at.world}: ${(e as Error).message}`, { cause: e });
    }
    checkPorts(robot as RobotFile, ports, { ...at, from });
    return withSensorPose(world, ports, at.build ? { file: at.robot, at: "twin" } : { file: at.world, at: "" });
  },
  build: ev3Twin,
  describe: (s) => describeTwin(s.robot, s.world, s.ownBuild === true, s.build?.drive),
  warnings(s) {
    const out: { check: string; reason: string; next: string }[] = [];
    const clash = footprintClash(s.robot as RobotFile, s.world, s.build);
    if (clash)
      out.push({
        check: "footprint",
        reason: clash,
        next: "a measured value wins; else a recognised build's axle track wins over a footprint read from the photo unless the wheels are visibly further apart (then axle_track_cm = its width minus one wheel or track width), and a default footprint loses (half_width_cm = half of axle track plus one wheel or track width)",
      });
    const pose = sensorPoseClash(s.world, s.ownBuild === true);
    if (pose) out.push({ check: "distance sensor", ...pose });
    return out;
  },
};

export const EV3_FAMILY: RobotFamily = {
  id: "ev3",
  provider: "ev3",
  keys: ["hardware", "pair"],
  hardware: ["low_battery_v", "max_tone_ms", "tone_volume_pct", "speech_volume_pct", "ir_channel"],
  help: {
    shape: "{hardware, profile, pair?, twin?, description?, name?}",
    notes: `For --ev3dev its hardware also needs speech_volume_pct. pair and
profile.drivetrain are for a robot with a synced pair of wheels: deployments/example/robots/arm.json has neither.`,
  },
  parse: parseRobotFile,
  screen: "ev3.display",
  twin,
};
