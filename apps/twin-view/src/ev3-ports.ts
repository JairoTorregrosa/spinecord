// The EV3 body's own view of a robot: by the port each device is plugged into, as the brick prints it (`1`..`4` of the
// sensors, `A`..`D` of the motors), read off the device ids the tools use (`ev3.S1`, `ev3.B`).
import type { MotorMeta, RobotMeta, SensorKind } from "./messages";

export type MotorPort = "A" | "B" | "C" | "D";
export type SensorPort = "1" | "2" | "3" | "4";

export interface Ev3Meta extends Pick<RobotMeta, "id" | "world"> {
  drivetrain:
    | (Omit<NonNullable<RobotMeta["drivetrain"]>, "left" | "right"> & Record<"left" | "right", MotorPort>)
    | null;
  ports: {
    motors: Partial<Record<MotorPort, Exclude<MotorMeta["kind"], "gear">>>;
    sensors: Partial<Record<SensorPort, SensorKind>>;
  };
}

/** The port in a device id; throws for a device no EV3 has. */
export function portOf(device: string): string {
  const port = /^ev3\.(?:([A-D])|S([1-4]))$/.exec(device);
  if (!port) throw new Error(`the EV3's body has no place for ${device}: its devices are ev3.A..D and ev3.S1..S4`);
  return port[1] ?? port[2]!;
}
/** `o` by port. */
export const byPort = <V>(o: Record<string, V>): Record<string, V> =>
  Object.fromEntries(Object.entries(o).map(([device, v]) => [portOf(device), v]));

export function ev3Meta(m: RobotMeta): Ev3Meta {
  const d = m.drivetrain;
  const motors: Ev3Meta["ports"]["motors"] = {};
  for (const [port, { kind }] of Object.entries(byPort(m.motors))) {
    if (kind === "gear") throw new Error(`the EV3's body has no gear motor (port ${port})`);
    motors[port as MotorPort] = kind;
  }
  return {
    id: m.id,
    world: m.world,
    drivetrain: d && { ...d, left: portOf(d.left) as MotorPort, right: portOf(d.right) as MotorPort },
    ports: { motors, sensors: byPort(m.sensors) },
  };
}
