// The messages between apps/local's view listener (src/view.ts) and this page: one JSON object per WebSocket
// text frame. Units as in sim-world: cm and ms, degrees at the edges; x to the right, y up, headings
// counter-clockwise from +x seen from above.
import type { ChatServerMessage, ChatStatus } from "./chat-messages";
import type { SensorPose } from "./sensor-pose";

export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}
/** A box on the floor as the world holds it (sim-world's Obstacle): a page names it by `id`, never by its place. */
export interface Obstacle extends Box {
  id: string;
  /** Its height (cm); absent: higher than any sensor looks over. */
  height_cm?: number;
  /** Its mass (g): the robot can push it. Absent: fixed in place. */
  mass_g?: number;
  /** Infrared light it sends back, relative to a white wall (absent: 1). */
  ir_reflectivity?: number;
}

/** The bodies the page can draw a robot with (src/bodies.ts has one model for each); a robot's family names its own. */
export const BODY_NAMES = ["ev3", "esp32-car"] as const;
export type BodyName = (typeof BODY_NAMES)[number];

/** How a body looks: the `extensions.view` section of a world file, read by the page (src/look.ts). */
export type LookSection = Record<string, unknown> | null;

export interface WorldShape {
  name: string;
  width: number;
  height: number;
  boxes: Obstacle[];
  /** Coloured floor zones; `color` is the colour id of contract §2.2 (1 black … 7 brown). */
  zones: (Box & { color: number; label?: string })[];
  lines: { points: [number, number][]; width: number; closed: boolean }[];
  points: { label: string; x: number; y: number; radius: number }[];
  /** The footprint and where the sensors sit, measured from the centre of the wheel axle. */
  body: {
    front_cm: number;
    back_cm: number;
    half_width_cm: number;
    color_sensor_x_cm: number;
    color_spot_radius_cm: number;
    /** The distance sensor's eye: ahead, to the left, up (cm), and its heading (degrees counter-clockwise from
     *  ahead): the one pose it reads from and is drawn at (src/sensor-pose.ts). */
    distance_sensor_x_cm: number;
    distance_sensor_y_cm: number;
    distance_sensor_z_cm: number;
    distance_sensor_yaw_deg: number;
  };
  start: { x: number; y: number; heading_deg: number };
  look: LookSection;
  /** Platforms and ramps (sim-world terrain.ts); absent: a flat floor. */
  terrain?: TerrainPiece[];
}

/** A piece of terrain: a platform (`low_cm` = `high_cm`) or a ramp rising toward `rises`. */
export interface TerrainPiece extends Box {
  id: string;
  kind: "platform" | "ramp";
  low_cm: number;
  high_cm: number;
  rises?: "east" | "west" | "north" | "south";
}

export type SensorKind = "touch" | "color" | "ultrasonic" | "gyro" | "ir";
/** A motor of a robot. `gear`: a small brushed gear motor. */
export interface MotorMeta {
  kind: "large" | "medium" | "gear";
  /** How fast it turns with nothing to carry at full power, deg/s: what `speed_pct` is a share of. */
  max_deg_s: number;
  /** Slots of the encoder disc on its shaft, when it has one a person can see. */
  slots?: number;
}
export interface RobotMeta {
  id: string;
  /** Which model draws it. */
  body: BodyName;
  /** The name the person gave the robot (its robot file's `name`, or --name); null when none. */
  name: string | null;
  /** The drive as the twin physically rolls; `left` and `right` are device ids of `motors`. */
  drivetrain: {
    left: string;
    right: string;
    wheel_diameter_cm: number;
    axle_track_cm: number;
    forward_sign: 1 | -1;
  } | null;
  /** What it has, by device id as the tools name it (`ev3.B`, `esp32.left`). */
  motors: Record<string, MotorMeta>;
  sensors: Record<string, SensorKind>;
  /** It has a screen, buttons and a status light (RobotState `panel`). */
  panel: boolean;
  world: WorldShape;
}

export interface MotorState {
  /** null: a port with nothing on it. */
  kind: MotorMeta["kind"] | null;
  /** How far its shaft has turned, positive as the tools count it. */
  tacho_deg: number;
  speed_pct: number;
  blocked: boolean;
  coasting: boolean;
}
export interface SensorState {
  /** null: a port with nothing on it. */
  kind: SensorKind | null;
  /**
   * What it measures now, without noise, by the channels its tools read (a gyro counter-clockwise positive; true is
   * 1). null: nothing came back, whatever its tools say then (an EV3 ultrasonic: 255). {}: it gives nothing.
   */
  readings: Record<string, number | number[] | null>;
}
/** The face of a robot that has a screen and buttons. */
export interface PanelState {
  /** Pattern of the status light, 0..9: off, green, red, orange, then the flashing and pulsing ones. */
  led: number;
  lcd: string[];
  /** Buttons held down (1 up, 2 enter, 3 down, 4 right, 5 left, 6 back). */
  buttons: number[];
}
export interface RobotState {
  id: string;
  pose: { x: number; y: number; heading_deg: number };
  /** The last physics step was blocked by a wall or obstacle. */
  stalled: boolean;
  /**
   * On terrain only: how the body lies (height of the axle on the surface in cm, nose-up pitch and left-up roll in
   * degrees), what stopped it (`block`: a step too high, a slope too steep), and how it fell (null: upright).
   */
  tilt?: { z_cm: number; pitch_deg: number; roll_deg: number };
  block?: { by: "step"; with: string; rise_cm: number } | { by: "steep"; slope_deg: number } | null;
  fallen?: { from: string; drop_cm: number; tilt_deg: number } | null;
  link: string;
  activity: string;
  /** By device id, in the order a person sees them on the robot. */
  motors: Record<string, MotorState>;
  sensors: Record<string, SensorState>;
  /** Only of a robot with one (RobotMeta `panel`). */
  panel?: PanelState;
  /** Only of a robot that measures it; `pct` when it knows how full that is. */
  battery?: { v: number; pct?: number };
  /** What the simulated sensors cast now, as the physics casts it (absent sensors: null). */
  rays: SensorRays;
  /** Simulated time of the world, ms. */
  t_ms: number;
}

/**
 * The rays of the simulated sensors, in the robot's frame: bearings in degrees from the distance sensor's heading
 * (counter-clockwise, left positive), lengths in cm from its eye (capped at RAY_MAX_CM).
 */
export interface SensorRays {
  /** The distance sensor's eye and heading, the physics' pose (src/sensor-pose.ts): every ray starts there. */
  from: SensorPose;
  /**
   * The ultrasonic's cone: its even rays (`echo`: that ray meets a surface square enough to send sound back), and
   * the echo the reading comes from, null when none comes back.
   */
  ultrasonic: { rays: { deg: number; cm: number; echo: boolean }[]; echo: { deg: number; cm: number } | null } | null;
  /** The infrared's beam: each ray with its share of the light that comes back (the shares sum to 1). */
  ir: { rays: { deg: number; cm: number; share: number }[] } | null;
  /** The colour sensor's spot on the mat: cm ahead of the axle centre, its radius. */
  color: { ahead_cm: number; r_cm: number } | null;
}
/** Longest ray a page is sent (cm), unless its sensor hears farther: past the EV3 ultrasonic's 255 nothing reads. */
export const RAY_MAX_CM = 300;

/** One event of a twin's world (sim-world's WorldEvent, sim.world `events`): `kind` and its own fields. */
export interface WorldEventMsg {
  n: number;
  /** World time, ms. */
  t_ms: number;
  kind: string;
  with?: string;
  box?: string;
  moved_cm?: number;
  change?: "added" | "moved" | "removed";
  how?: "reset" | "carried";
  why?: string;
  cm?: number;
  rise_cm?: number;
  slope_deg?: number;
  from?: string;
  drop_cm?: number;
  tilt_deg?: number;
}

export interface CallStart {
  t: "call_start";
  n: number;
  /** When it began, ms since the epoch (the page and the process share a clock: both run on this computer). */
  at: number;
  tool: string;
  robot_id: string | null;
  /** The call's arguments as JSON, cut. */
  args: string;
}
export interface CallEnd {
  t: "call_end";
  n: number;
  /** When it ended, ms since the epoch. */
  at: number;
  tool: string;
  robot_id: string | null;
  ok: boolean;
  code: string | null;
  summary: string;
  ms: number;
}

export type ServerMessage =
  | {
      t: "hello";
      robots: RobotMeta[];
      rate_hz: number;
      calls: (CallStart | CallEnd)[];
      /** The last world events of each twin, oldest first, for a page that opens late. */
      events: { id: string; events: WorldEventMsg[] }[];
      /** Only with --chat (chat-messages.ts): its status and what a page that opens late missed. */
      chat?: { status: ChatStatus; history: ChatServerMessage[] };
    }
  /** The world of a twin was replaced (sim.world load_world): rebuild everything of that robot. */
  | { t: "robot"; robot: RobotMeta }
  /** Only the obstacles changed (`rev`: the world's obstacles_rev): a push, a page, or sim.world. */
  | { t: "boxes"; id: string; rev: number; boxes: Obstacle[] }
  | { t: "state"; robots: RobotState[] }
  /** What happened in a twin's world since the last frame (pushes, contacts, box changes), oldest first. */
  | { t: "events"; id: string; events: WorldEventMsg[] }
  | { t: "tone"; id: string; hz: number; ms: number; volume: number }
  | { t: "speak"; id: string; text: string }
  | CallStart
  | CallEnd
  | ChatServerMessage
  /** An action done; a restore adds the activity the robot is left in (a fault stays). */
  | { t: "reply"; req: number; ok: true; activity?: string }
  /** An action refused, changing nothing: `code` says why for the page's own words, `error` in English. */
  | { t: "reply"; req: number; ok: false; code: RefusalCode; error: string };

/**
 * Why an action of the page was refused. does_not_fit: the robot would overlap a wall or a box there;
 * box_on_robot: the box would sit on the robot; outside: a box not inside the arena; no_such_box: that box is
 * gone (another page took it); too_fast: more actions than a hand makes; invalid: a malformed action;
 * on_terrain: a box would stand on a ramp or a platform (boxes stand on the flat floor); unstable: the robot would
 * rest tilted across an edge there and fall;
 * internal: a fault of the view itself (the process logs it as view_error).
 */
export type RefusalCode =
  | "does_not_fit"
  | "box_on_robot"
  | "outside"
  | "no_such_box"
  | "too_fast"
  | "invalid"
  | "internal"
  | "on_terrain"
  | "unstable";

export type PageMessage =
  /** A person picks the robot up and sets it down (the gyro feels the turn). */
  | { t: "carry"; req: number; id: string; x: number; y: number; heading_deg: number }
  | { t: "box_add"; req: number; id: string; x: number; y: number; w: number; h: number }
  /** Box `box` (its id) taken away. */
  | { t: "box_remove"; req: number; id: string; box: string }
  /** Box `box` (its id) lifted and set down as `x, y, w, h`, keeping its id, height and mass. */
  | { t: "box_move"; req: number; id: string; box: string; x: number; y: number; w: number; h: number }
  /**
   * The whole room as the twin started in it (sim.world restore): every box, zone, floor line and named point of its
   * world file, the robot at that file's start pose. Answered with the activity the robot is left in.
   */
  | { t: "restore"; req: number; id: string }
  /** A button of the robot's panel (1 up, 2 enter, 3 down, 4 right, 5 left, 6 back) goes down or up. */
  | { t: "button"; req: number; id: string; button: number; down: boolean };
