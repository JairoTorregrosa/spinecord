// An ESP32's part of a robot file (CONTRACT §3, `driver: "esp32"`): which pin does what, the drive wheels, and where the
// board is. Pure: no I/O. The board's token is not in it (token.ts).
import { fieldReaders, parseProfile, type RobotFileBase } from "../../protocol/robot-file";
import type { RobotProfile } from "../../protocol/types";
import { MAX_OP_MS, readBoardConfig, type BoardConfig, type Esp32Hardware } from "./board-config";

/** The family of these files and the provider id of their devices. */
export const ESP32 = "esp32";
export const DEFAULT_PORT = 8770;
/** What the board takes in one line, bytes. */
export const MAX_LINE_IN = 2048;

export interface BoardAddress {
  host: string;
  port: number;
}
export interface Esp32RobotFile extends RobotFileBase {
  hardware: Esp32Hardware;
  /** Names of the two drive motors. */
  pair?: { left: string; right: string };
  /** Where the board is, unless the command line says otherwise. */
  address?: BoardAddress;
}

/** `host`, `host:port` or `[ipv6]:port`. Throws `<where> ...`. */
export function parseAddress(value: unknown, where: string): BoardAddress {
  const m =
    typeof value === "string" ? value.match(/^(?:\[([0-9a-fA-F:.%\w]+)\]|([A-Za-z0-9._-]+))(?::(\d+))?$/) : null;
  const port = m?.[3] === undefined ? DEFAULT_PORT : Number(m[3]);
  if (!m || port < 1 || port > 65535)
    throw new Error(
      `${where} must be <host> or <host>:<port>, like "car.local" or "192.168.1.40:${DEFAULT_PORT}", got ${JSON.stringify(value)}`,
    );
  return { host: (m[1] ?? m[2])!, port };
}
export const showAddress = ({ host, port }: BoardAddress): string =>
  `${host.includes(":") ? `[${host}]` : host}:${port}`;

/** What the hello of this robot tells the board. `profile`: with the limits the server holds it to. */
export function boardConfig(file: Pick<Esp32RobotFile, "hardware" | "pair">, profile: RobotProfile): BoardConfig {
  const { limits, drivetrain, roles } = profile;
  const h = drivetrain?.heading;
  const heading = h && (roles[h.device] ?? h.device);
  return {
    bounds: { max_speed_pct: limits.max_speed_pct, max_op_ms: Math.floor(Math.min(MAX_OP_MS, limits.max_command_ms)) },
    hardware: file.hardware,
    ...(file.pair ? { pair: file.pair } : {}),
    ...(heading?.startsWith(`${ESP32}.`) ? { heading: heading.slice(ESP32.length + 1) } : {}),
  };
}

/** Validates an ESP32's robot file whole. Every message is `<where>: <field> ...`. */
export function parseEsp32File(raw: unknown, where: string): Esp32RobotFile {
  const { fail, obj } = fieldReaders(where);
  const root = obj(raw, "the file");
  const profile = parseProfile(root.profile, where, { pair: root.pair !== undefined, device: `${ESP32}.gyro` });
  const file = { hardware: root.hardware, pair: root.pair } as Pick<Esp32RobotFile, "hardware" | "pair">;
  if (profile.limits.max_speed_pct > 100 || profile.limits.max_speed_pct < 1)
    fail("profile.limits.max_speed_pct", `must be 1 to 100, got ${profile.limits.max_speed_pct}`);
  if (profile.limits.max_command_ms < 1) fail("profile.limits.max_command_ms", "must be 1 or more");

  // the pins, the names and the pair, by the board's own rules
  const config = boardConfig(file, profile);
  const { heading, ...rest } = config;
  try {
    readBoardConfig(rest, { serial: false });
  } catch (e) {
    throw new Error(`${where}: ${(e as Error).message}`, { cause: e });
  }
  const { motors, sensors, battery } = file.hardware;
  for (const [group, names] of Object.entries({ motors, sensors }))
    for (const name of Object.keys(names))
      if (name.includes("-"))
        fail(`hardware.${group}`, `names a device "${name}": a device id holds letters, digits and "_"`);

  const devices = [
    ...Object.keys(motors),
    ...Object.keys(sensors),
    ...(file.pair ? ["pair"] : []),
    ...(battery ? ["battery"] : []),
  ];
  const known = (field: string, device: string) => {
    if (device.startsWith(`${ESP32}.`) && !devices.includes(device.slice(ESP32.length + 1)))
      fail(
        field,
        `names ${device}, and the robot has ${devices.map((d) => `${ESP32}.${d}`).join(", ") || "no devices"}`,
      );
  };
  for (const [role, device] of Object.entries(profile.roles)) known(`profile.roles.${role}`, device);
  const d = profile.drivetrain;
  if (d) {
    if (d.pair_device !== `${ESP32}.pair`)
      fail("profile.drivetrain.pair_device", `must be "${ESP32}.pair", got ${JSON.stringify(d.pair_device)}`);
    if (d.forward_sign !== 1)
      fail(
        "profile.drivetrain.forward_sign",
        "must be 1: the board turns by its gyro with both motors' forward driving the robot forward. For a motor mounted the other way set its invert",
      );
  }
  if (d?.heading && heading !== undefined) {
    known("profile.drivetrain.heading.device", `${ESP32}.${heading}`);
    if (sensors[heading]?.type !== "mpu6050" || d.heading.channel !== "angle_deg")
      fail("profile.drivetrain.heading", `must be channel "angle_deg" of an mpu6050 of this robot`);
  }
  // the hello goes in one line, with the longest id and the answer to the nonce beside the configuration
  const line = JSON.stringify({ op: "hello", id: Number.MAX_SAFE_INTEGER, mac: "0".repeat(64), config });
  if (Buffer.byteLength(line) > MAX_LINE_IN)
    fail(
      "hardware",
      `is ${Buffer.byteLength(line)} bytes as the board reads it, over its ${MAX_LINE_IN}: use shorter names`,
    );
  return {
    hardware: file.hardware,
    profile,
    ...(file.pair ? { pair: file.pair } : {}),
    ...(root.address === undefined ? {} : { address: parseAddress(root.address, `${where}: address`) }),
  };
}
