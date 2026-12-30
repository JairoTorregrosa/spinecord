// The robots this page can draw, by the name a robot's family gives its body (src/messages.ts BODY_NAMES): one model
// each, with the words that are its own. Everything else on the page is the same for all of them.
import type * as THREE from "three";
import { carBody } from "./car";
import type { BodyName, RobotMeta, RobotState } from "./messages";
import { ev3Body } from "./model";

export interface RobotModel {
  group: THREE.Group;
  /** The robot's own camera, robot frame (three.js axes inside the group): where, and a point it looks at. */
  eye: { pos: THREE.Vector3; look: THREE.Vector3 };
  /** Where the page's camera first looks at it from: degrees around it from behind, positive to its left. */
  azimuth: number;
  /** What a motor does on it, in the person's words ("rueda izq."); "" for nothing to say. */
  role(device: string): string;
  /** Height of the tallest part, cm. */
  height: number;
  /** `turned`: how far each motor's shaft is drawn, by device id, between the last state and this one. */
  update(s: RobotState, turned: Record<string, number>, timeS: number): void;
  dispose(): void;
}
export interface RobotBody {
  /** The page's words for it, in Spanish: a robot without a name, its panel, its camera, and what it sounds like. */
  words: { kind: string; panel: string; camera: string; sound: string };
  /** What is printed next to the port a device is on; null when its devices have only names. */
  port(device: string): string | null;
  /** Throws when it cannot draw this robot as the twin reads it. */
  build(m: RobotMeta): RobotModel;
}

const BODIES: Record<BodyName, RobotBody> = { ev3: ev3Body, "esp32-car": carBody };

/** The body of this name; throws, naming the known ones, for any other. */
export function bodyOf(name: string): RobotBody {
  if (!Object.hasOwn(BODIES, name))
    throw new Error(`no body named ${JSON.stringify(name)} here (${Object.keys(BODIES).join(", ")})`);
  return BODIES[name as BodyName];
}
