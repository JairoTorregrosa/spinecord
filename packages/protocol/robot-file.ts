// The part of a robot file (deployments/<name>/robots/<robot>.json, CONTRACT §3) that every robot family shares: its
// `driver` and its `profile`. The family's own part (`hardware`, `pair`) is parsed by the family's driver package, with
// the same readers. Pure: no I/O.
import type { Limits, RobotProfile } from "./types";

/** What every robot file holds, whatever its family; a driver package extends it with its own part. */
export interface RobotFileBase {
  /** The robot's family (CONTRACT §3). Absent: DEFAULT_FAMILY. */
  driver?: string;
  profile: RobotProfile;
}
/** The family of a robot file that names none. */
export const DEFAULT_FAMILY = "ev3";

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Readers of a robot file's fields. Each throws `<where>: <field> <why>`. */
export function fieldReaders(where: string) {
  const fail = (field: string, why: string): never => {
    throw new Error(`${where}: ${field} ${why}`);
  };
  return {
    fail,
    obj: (v: unknown, field: string): Record<string, unknown> => (isObj(v) ? v : fail(field, "must be an object")),
    positive: (v: unknown, field: string): number =>
      typeof v === "number" && Number.isFinite(v) && v > 0
        ? v
        : fail(field, `must be a number > 0, got ${JSON.stringify(v)}`),
    text: (v: unknown, field: string): string =>
      typeof v === "string" && v !== "" ? v : fail(field, `must be a non-empty string, got ${JSON.stringify(v)}`),
  };
}

/** The family a robot file's JSON (or a parsed file) names. Whether a driver takes it is the caller's to check. */
export function familyId(file: unknown, where: string): string {
  const raw = isObj(file) ? file.driver : undefined;
  return raw === undefined ? DEFAULT_FAMILY : fieldReaders(where).text(raw, "driver");
}

/**
 * Validates `profile`. `pair`: the file declares a synced motor pair, which a drivetrain needs. `device`: a device
 * id of the family, the example a message shows.
 */
export function parseProfile(raw: unknown, where: string, o: { pair: boolean; device: string }): RobotProfile {
  const { fail, obj, positive, text } = fieldReaders(where);
  const p = obj(raw, "profile");
  const roles = obj(p.roles, "profile.roles");
  for (const [role, device] of Object.entries(roles)) text(device, `profile.roles.${role}`);
  const lim = obj(p.limits, "profile.limits");
  const limits: Limits = {
    max_speed_pct: positive(lim.max_speed_pct, "profile.limits.max_speed_pct"),
    max_command_ms: positive(lim.max_command_ms, "profile.limits.max_command_ms"),
    max_program_ms: positive(lim.max_program_ms, "profile.limits.max_program_ms"),
    max_loop_ms: positive(lim.max_loop_ms, "profile.limits.max_loop_ms"),
  };
  if (!Array.isArray(p.notes) || p.notes.some((n) => typeof n !== "string"))
    fail("profile.notes", "must be an array of strings");
  const profile: RobotProfile = {
    id: text(p.id, "profile.id"),
    roles: roles as Record<string, string>,
    limits,
    notes: p.notes as string[],
  };
  if (p.drivetrain !== undefined) {
    const d = obj(p.drivetrain, "profile.drivetrain");
    if (!o.pair)
      fail(
        "profile.drivetrain",
        "needs `pair` ({left, right} motor ports) in the same file: the drivetrain's pair_device is announced only for a declared pair. A robot without wheels has neither",
      );
    if (d.type !== "differential")
      fail("profile.drivetrain.type", `must be "differential", got ${JSON.stringify(d.type)}`);
    if (d.forward_sign !== 1 && d.forward_sign !== -1)
      fail("profile.drivetrain.forward_sign", `must be 1 or -1, got ${JSON.stringify(d.forward_sign)}`);
    profile.drivetrain = {
      type: "differential",
      pair_device: text(d.pair_device, "profile.drivetrain.pair_device"),
      wheel_diameter_cm: positive(d.wheel_diameter_cm, "profile.drivetrain.wheel_diameter_cm"),
      axle_track_cm: positive(d.axle_track_cm, "profile.drivetrain.axle_track_cm"),
      forward_sign: d.forward_sign as 1 | -1,
      max_drive_cm: positive(d.max_drive_cm, "profile.drivetrain.max_drive_cm"),
      max_turn_deg: positive(d.max_turn_deg, "profile.drivetrain.max_turn_deg"),
    };
    if (d.heading !== undefined) {
      const h = obj(d.heading, "profile.drivetrain.heading");
      // a role of this profile, or a device id `<provider>.<local>`: a mistyped role is caught here
      if (typeof h.device === "string" && !(h.device in roles) && !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(h.device))
        fail(
          "profile.drivetrain.heading.device",
          `must be a role of profile.roles (${Object.keys(roles).join(", ") || "none"}) or a device id like "${o.device}", got ${JSON.stringify(h.device)}`,
        );
      profile.drivetrain.heading = {
        device: text(h.device, "profile.drivetrain.heading.device"),
        channel: text(h.channel, "profile.drivetrain.heading.channel"),
      };
    }
  }
  return profile;
}
