// The body of a two-wheeled car with an ESP32: an acrylic plate on two gear motors and a caster, with the boards and
// packs that make it work. What the physics uses is drawn at its size and place: the wheels (diameter, track), the
// footprint (nothing sticks out of it), and the distance sensor, whose two faces are where its rays start. The rest is
// laid out on the plate, and drawn smaller on a robot too small for it. Only the sensors the robot has are drawn.
//
// The parts are in car-parts.ts. Axes: three.js's inside the robot group, x ahead, y up, z to the right, the origin on
// the floor under the middle of the axle.
import * as THREE from "three";
import type { RobotBody, RobotModel } from "./bodies";
import {
  batteryBox,
  breadboard,
  caster,
  circle,
  driverBoard,
  encoderDisc,
  encoderReader,
  esp32Board,
  extrude,
  gearMotor,
  gyroBoard,
  holeAt,
  PITCH,
  powerBank,
  screw,
  shop,
  SONAR,
  sonar,
  wheel,
  type Look,
  type Shop,
} from "./car-parts";
import { contactShadow, footprintPatch } from "./contact-shadow";
import type { RobotMeta, SensorKind } from "./messages";
import { disposeKit, makeKit, mergeKit } from "./parts";
import { poseOfBody } from "./sensor-pose";

const DEG = Math.PI / 180;
type V3 = [number, number, number];

/** The plate is this thick, and its middle this far above the axle: the gear box fits under it. */
const PLATE = 0.24,
  PLATE_UP = 1.5;
/** A tyre of a 6.5 cm wheel is this wide; others in proportion, as far as the footprint lets them. */
const TYRE = 2.58 / 6.5;
/** What the deck's layout is drawn for: how long, how wide between the wheels and behind them, and the packs' length. */
const DECK = { back: 13, long: 21, between: 5.36, behind: 6.9, packs: 8.4 };
/** Smaller than this, a pack is left out rather than drawn as a toy. */
const LEAST_PACKS = 0.4;

/** Where everything goes on a car of these sizes, cm. Pure numbers: the tests read them. */
export function carLayout(m: RobotMeta) {
  const { front_cm: F, back_cm: B, half_width_cm: H } = m.world.body;
  const d = m.drivetrain;
  const R = d ? d.wheel_diameter_cm / 2 : 2.75;
  const T = d ? d.axle_track_cm : 2 * H;
  const tyre = d ? Math.max(0.6, Math.min(TYRE * 2 * R, 2 * (H - T / 2))) : 0;
  // clear of the tyres at both sides of the axle, as wide as the footprint lets it elsewhere
  const between = d ? Math.max(1, T / 2 - tyre / 2 - 0.25) : H;
  const arch = d ? R + 0.35 : 0;
  const behind = Math.max(between, Math.min(H, T / 2 + 0.1));
  const deck = R + PLATE_UP;
  // the gear boxes: their real size where they fit between the discs and the tyres, over the floor and inside the back
  const motor = Math.min(1, (T / 2 - tyre / 2 - 1.12) / 2.49, R / 1.3, B / 6.2);
  // the deck's things keep their real size on a plate as large as the one they are laid out for
  const room = Math.min(1, (F + B) / DECK.long, between / DECK.between, behind / DECK.behind);
  const packs = Math.min(room, (B - arch) / DECK.packs);
  const small = Math.max(LEAST_PACKS, packs >= LEAST_PACKS ? packs : room);
  return {
    F,
    B,
    H,
    R,
    T,
    tyre,
    between,
    behind,
    arch,
    deck,
    motor: Math.max(0.3, motor),
    small,
    packs: packs >= LEAST_PACKS,
  };
}
type Layout = ReturnType<typeof carLayout>;

/** The plate's outline seen from above (x ahead, y left): wide behind the wheels, narrow between them, a round nose. */
function plateShape(l: Layout): THREE.Shape {
  const { F, B, between: n, behind: w, arch: a } = l;
  const s = new THREE.Shape();
  const c = Math.min(1.2, w / 3); // the back corners
  const step = w > n + 0.3 && B > a + 1.5;
  const back = step ? w : n;
  const nose = F > a + 1 ? a : F * 0.4;
  s.moveTo(-B + c, -back);
  if (step) {
    s.lineTo(-a - 0.3, -w)
      .lineTo(-a, -w + 0.3)
      .lineTo(-a, -n - 0.3)
      .quadraticCurveTo(-a, -n, -a + 0.3, -n);
  }
  s.lineTo(nose, -n);
  s.bezierCurveTo(nose + (F - nose) * 0.6, -n * 0.92, F, -n * 0.6, F, 0);
  s.bezierCurveTo(F, n * 0.6, nose + (F - nose) * 0.6, n * 0.92, nose, n);
  if (step) {
    s.lineTo(-a + 0.3, n)
      .quadraticCurveTo(-a, n, -a, n + 0.3)
      .lineTo(-a, w - 0.3)
      .lineTo(-a - 0.3, w);
  }
  s.lineTo(-B + c, back);
  s.absarc(-B + c, back - c, c, Math.PI / 2, Math.PI, false);
  s.lineTo(-B, -back + c);
  s.absarc(-B + c, -back + c, c, Math.PI, 1.5 * Math.PI, false);
  return s;
}
/** A slot w × h (x × y) with round ends across its short side. */
function slot(x: number, y: number, w: number, h: number): THREE.Path {
  const r = (Math.min(w, h) / 2) * 0.98,
    a = w / 2,
    b = h / 2;
  const p = new THREE.Path();
  p.moveTo(x - a, y - b + r).lineTo(x - a, y + b - r);
  p.absarc(x - a + r, y + b - r, r, Math.PI, Math.PI / 2, true);
  p.absarc(x + a - r, y + b - r, r, Math.PI / 2, 0, true);
  p.absarc(x + a - r, y - b + r, r, 0, -Math.PI / 2, true);
  p.absarc(x - a + r, y - b + r, r, -Math.PI / 2, -Math.PI, true);
  return p;
}

const role = (m: RobotMeta) => (device: string) =>
  device === m.drivetrain?.left ? "rueda izq." : device === m.drivetrain?.right ? "rueda der." : "";
const has = (m: RobotMeta, kind: SensorKind) => Object.values(m.sensors).includes(kind);

export const carBody: RobotBody = {
  words: { kind: "Carro ESP32", panel: "Robot", camera: "Vista desde el robot", sound: "voz del altavoz simulado" },
  port: () => null,
  build: buildCar,
};

function buildCar(m: RobotMeta): RobotModel {
  const group = new THREE.Group();
  group.name = `robot ${m.id}`;
  const kit = makeKit(group);
  const s = shop(kit);
  const l = carLayout(m);
  const { F, B, R, T, deck, small } = l;
  const top = deck + PLATE / 2;

  // ---------------------------------------------------------------- the plate
  /** A point of the deck as it is laid out (x from the axle, y from the plate's top), on this plate. */
  const on = (x: number, y: number, z: number): V3 => [-B + (x + DECK.back) * small, top + y * small, z * small];
  /** Where the motors' wires come up, and the encoders'. */
  const slotAt = { motors: on(-2.65, 0, 0), front: on(4.35, 0, 0) };
  const plate = plateShape(l);
  plate.holes.push(slot(slotAt.motors[0], 0, 1.1 * small, 2.6 * small));
  if (F > slotAt.front[0] + 1)
    for (const y of [-2.6, 2.6]) plate.holes.push(slot(slotAt.front[0], y * small, 0.5 * small, 1.5 * small));
  for (const y of [-1, 1]) {
    plate.holes.push(circle(-B + 0.7, (y * l.behind) / 2, 0.17));
    plate.holes.push(circle(F - 0.9, y * 0.35 * l.between, 0.17));
  }
  const sheet = extrude(plate, PLATE, 16).rotateX(-Math.PI / 2);
  // its faces are clear and its cut edges glow: two meshes, one for each group of the extrusion
  for (const [i, look] of (["acrylic", "acrylicEdge"] as const).entries())
    kit.add(kit.keep(groupOf(sheet, i)), s.mat(look), new THREE.Vector3(0, deck, 0));
  sheet.dispose();

  // ---------------------------------------------------------------- what it rolls on
  const spinning: { device: string; parts: THREE.Group[] }[] = [];
  let free: (ReturnType<typeof caster> & { x: number }) | null = null;
  const d = m.drivetrain;
  const k = l.motor;
  const motorZ = T / 2 - l.tyre / 2 - 0.52 - 0.98 * k,
    discZ = motorZ - 1.55 * k;
  if (d) {
    for (const [device, side] of [
      [d.left, -1],
      [d.right, 1],
    ] as const) {
      const w = s.moving(group, [0, R, (side * T) / 2]);
      // built with its spokes to +z: the left one is the same wheel turned round
      wheel(s, side < 0 ? s.group(w, [0, 0, 0], Math.PI) : w, R, l.tyre);
      const parts = [w];
      const g = s.group(group, [0, R, side * motorZ]);
      g.scale.setScalar(k);
      gearMotor(s, g, side);
      // two brackets hang the gear box from the plate
      for (const z of [-1.12, 1.12]) {
        const drop = (PLATE_UP - PLATE / 2) / k;
        s.box(g, "acrylicEdge", [1.4, drop + 1.7, 0.2], [-0.35, (drop - 1.7) / 2, z], 0.04);
        screw(s, g, [-0.35, -1.2, z + 0.1 * Math.sign(z)], "z");
      }
      const slots = m.motors[device]?.slots;
      if (slots !== undefined) {
        const at = s.moving(group, [0, R, side * discZ]);
        at.scale.setScalar(k);
        encoderDisc(s, at, slots);
        parts.push(at);
        const reader = s.group(group, [0, R, side * discZ]);
        reader.scale.setScalar(k);
        encoderReader(s, reader, (PLATE_UP - PLATE / 2) / k);
      }
      spinning.push({ device, parts });
    }
    // the third point of support, at the longer end
    const end = B >= F ? -1 : 1;
    const tall = deck - PLATE / 2;
    const reach = 1.75 * (tall / 4.6) + 0.2;
    const x = end < 0 ? -B + reach : F - reach;
    free = { ...caster(s, s.group(group, [x, 0, 0]), tall), x };
  } else {
    // no pair moves this one: the plate stands on four posts
    for (const x of [-B + 1.2, F - 1.6])
      for (const z of [-1, 1]) {
        const at: V3 = [x, (deck - PLATE / 2) / 2, z * l.between * 0.55];
        s.cyl(group, "brass", 0.3, deck - PLATE / 2, at, "y", 6);
        screw(s, group, [at[0], top, at[2]]);
      }
  }

  // ---------------------------------------------------------------- what rides on it
  const ride = (x: number, z: number) => {
    const g = s.group(group, on(x, 0, z));
    g.scale.setScalar(small);
    return g;
  };
  const AT = {
    battery: [-9, 3.5],
    bank: [-8.7, -3.7],
    esp: [1.05, -3.8],
    board: [0.95, -0.15],
    driver: [-0.3, 3.55],
    gyro: [2.4, 3.4],
  } as const;
  esp32Board(s, ride(...AT.esp));
  breadboard(s, ride(...AT.board));
  driverBoard(s, ride(...AT.driver));
  if (l.packs) {
    batteryBox(s, ride(...AT.battery));
    powerBank(s, ride(...AT.bank));
  }
  const gyro = has(m, "gyro");
  if (gyro) gyroBoard(s, ride(...AT.gyro));

  const eye = has(m, "ultrasonic") ? poseOfBody(m.world.body) : null;
  /** A point of the distance sensor's own frame (x where it looks, y up, z to its right). */
  let ofSonar: ((x: number, y: number, z: number) => V3) | null = null;
  if (eye) {
    const g = s.group(group, [eye.x_cm, eye.z_cm, -eye.y_cm], eye.yaw_deg * DEG);
    sonar(s, g);
    // two angles hold it from behind: down to the plate, or up to it where it hangs under
    const post = -SONAR.deep - 0.12;
    const above = eye.z_cm >= deck;
    const face = (above ? top : deck - PLATE / 2) - eye.z_cm; // the plate's face it stands on, from the eye
    for (const z of [-1.55, 1.55]) {
      const [lo, hi] = above ? [Math.min(face, -0.4), 0.5] : [-0.5, Math.max(face, 0.4)];
      s.box(g, "acrylicEdge", [0.16, hi - lo, 0.8], [post, (lo + hi) / 2, z], 0.03);
      s.box(g, "acrylicEdge", [0.9, 0.14, 0.8], [post - 0.37, face + (above ? 0.07 : -0.07), z], 0.03);
      if (above) screw(s, g, [post - 0.5, face + 0.14, z]);
    }
    const q = new THREE.Vector3();
    ofSonar = (x, y, z) => {
      q.set(x, y, z).applyAxisAngle(new THREE.Vector3(0, 1, 0), eye.yaw_deg * DEG);
      return [q.x + eye.x_cm, q.y + eye.z_cm, q.z - eye.y_cm];
    };
  }
  // a digital input is a bumper across the front, which gives when it is pressed
  let bumper: THREE.Group | null = null;
  if (has(m, "touch")) {
    const y = Math.max(1, deck - 1.3);
    bumper = s.moving(group, [F - 0.2, y, 0]);
    s.box(bumper, "plastic", [0.4, 0.8, 1.7 * l.between], [0, 0, 0], 0.15);
    for (const z of [-1, 1]) {
      s.box(group, "steel", [1.2, 0.1, 0.5], [F - 1.1, y, z * 0.3 * l.between], 0.02);
      s.box(group, "steel", [0.1, deck - y, 0.5], [F - 1.7, (deck + y) / 2 - 0.05, z * 0.3 * l.between], 0.02);
    }
  }

  // ---------------------------------------------------------------- the wires
  const from = (part: readonly [number, number], x: number, y: number, z: number) => on(part[0] + x, y, part[1] + z);
  const hole = (c: number, side: 1 | -1, row: number) => {
    const [x, y, z] = holeAt(c, side, row);
    return from(AT.board, x, y, z);
  };
  /** A pin of the ESP32's row beside the breadboard (1) or at the edge (-1), counted from the front. */
  const espPin = (row: 1 | -1, i: number) => from(AT.esp, (7 - i) * PITCH, 1.12, row * 1.27);
  const drv = (row: 1 | -1, i: number) => from(AT.driver, (i - 2.5) * PITCH, 0.6, row * 0.79);
  const plug = (look: Look, a: V3, b: V3, lift: number) => jumper(s, group, look, a, b, lift * small, small);
  const control = ["wireOrange", "wireYellow", "wireGreen", "wireBlue"] as const;
  control.forEach((look, i) => plug(look, espPin(1, 7 + i), drv(-1, [0, 1, 4, 5][i]!), 1.5 + 0.12 * i));
  plug("wireRed", espPin(1, 14), hole(1, -1, 3), 0.7);
  plug("wireBlack", espPin(1, 13), hole(6, -1, 3), 0.8);
  plug("wireBlack", drv(-1, 2), hole(6, 1, 3), 0.7);
  if (gyro) {
    const pin = (i: number) => from(AT.gyro, -0.6, 0.6, (i - 3.5) * 0.24);
    plug("wireRed", hole(11, 1, 3), pin(0), 0.7);
    plug("wireBlack", hole(8, 1, 2), pin(1), 0.8);
    plug("wireBlue", espPin(1, 1), pin(2), 1.5);
    plug("wireGreen", espPin(1, 4), pin(3), 1.65);
  }
  const tube = (look: Look, r: number, ...pts: V3[]) => wire(s, group, look, r, pts);
  if (ofSonar) {
    // its four pins look back, over the plate
    const pin = (i: number, x: number) => ofSonar!(-SONAR.deep - x, -0.95, (1.5 - i) * PITCH);
    for (const [i, look, to] of [
      [0, "wireRed", hole(15, -1, 1)],
      [1, "wireYellow", espPin(1, 0)],
      [2, "wireGreen", espPin(1, 2)],
      [3, "wireBlack", hole(15, 1, 1)],
    ] as const) {
      const a = pin(i, -0.24);
      const out = pin(i, 0.7);
      const up: V3 = [to[0], to[1] + 0.55 * small, to[2]];
      tube(
        look,
        0.065,
        a,
        out,
        [(out[0] + up[0]) / 2, Math.max(out[1], up[1]) + 0.7 * small, (out[2] + up[2]) / 2],
        up,
        to,
      );
      cap(s, group, to, small);
    }
  }
  if (l.packs) {
    // the cells feed the driver, the power bank the ESP32
    for (const [look, z, pin] of [
      ["wireRed", 1.3, 3],
      ["wireBlack", 0.8, 0],
    ] as const) {
      const a = from(AT.battery, 3.1, 0.8, z);
      const b = drv(pin === 3 ? -1 : 1, pin === 3 ? 3 : 0);
      const up: V3 = [b[0], b[1] + 0.6 * small, b[2]];
      tube(look, 0.075, a, from(AT.battery, 3.9, 0.95, z), from(AT.battery, 5.4, 2.2, z), up, b);
      cap(s, group, b, small);
    }
    const [a, b] = [from(AT.bank, 4.1, 0.65, -0.1), from(AT.esp, -2.85, 1.15, 0)];
    const reach = (p: V3, by: number): V3 => [p[0] + by * small, p[1], p[2]];
    s.box(group, "plastic", [0.9 * small, 0.42 * small, 1.05 * small], reach(a, 0.45), 0.06);
    s.box(group, "plastic", [0.7 * small, 0.36 * small, 0.72 * small], reach(b, -0.35), 0.06);
    const mid: V3 = [(a[0] + b[0]) / 2 + 0.1, Math.max(a[1], b[1]) + 0.25 * small, (a[2] + b[2]) / 2];
    tube("plastic", 0.17, reach(a, 0.7), reach(a, 1), mid, reach(b, -0.9), reach(b, -0.5));
  }
  if (d)
    for (const side of [-1, 1] as const) {
      // the motor's two wires go up through the slot to the driver's outputs
      for (const [i, look] of (["wireRed", "wireBlack"] as const).entries()) {
        const y = (i ? -0.45 : 0.45) * k;
        const b = drv(1, side < 0 ? 1 + i : 4 + i);
        const [sx, , sz] = [slotAt.motors[0] + (i - 0.5) * 0.3 * small, 0, side * (0.75 + 0.2 * i) * small];
        tube(
          look,
          0.065,
          [-5.8 * k, R + y, side * (motorZ - 0.5 * k)],
          [-6 * k, R + y * 0.6, side * (motorZ - 1.3 * k)],
          [sx - 0.8 * small, deck - 0.9, sz],
          [sx, deck, sz],
          [sx, top + 1.6 * small, sz + (b[2] - sz) * 0.4],
          [b[0], b[1] + 0.8 * small, b[2]],
          b,
        );
        cap(s, group, b, small);
      }
      // the encoder's three go up in front of the axle
      if (m.motors[side < 0 ? d.left : d.right]?.slots === undefined || F <= slotAt.front[0] + 1) continue;
      for (const [i, look] of (["wireRed", "wireBlack", "wireWhite"] as const).entries()) {
        const z = side * discZ + (i - 1) * PITCH * k;
        const up = side * 2.6 * small + (i - 1) * 0.22 * small;
        const to = i === 2 ? espPin(1, side < 0 ? 5 : 6) : hole(i ? 9 : 14, side, i ? 4 : 3);
        tube(
          look,
          0.065,
          [2.7 * k, R - 0.85 * k, z],
          [3.4 * k, R - 0.6 * k, z],
          [slotAt.front[0], deck - 0.7, up],
          [slotAt.front[0], top + 0.7 * small, up],
          [to[0] + 0.3 * small, to[1] + 0.9 * small, to[2] + (up - to[2]) * 0.2],
          to,
        );
        cap(s, group, to, small);
      }
    }

  // the body's, and a darker one where each tyre and the caster stand
  const tyres = d ? [T / 2, -T / 2] : [];
  contactShadow(kit, [
    footprintPatch(m.world.body),
    ...tyres.map((y) => ({ x: 0, y, long: 1.5 * R, wide: 1.7 * l.tyre, dark: 0.75 })),
    // its wheel trails the pin it turns on
    ...(free ? [{ x: free.x - 0.36 * free.r, y: 0, long: 2 * free.r, wide: 1.6 * free.r, dark: 0.75 }] : []),
  ]);
  mergeKit(kit);
  // nothing else is on its way: the model is whole
  performance.mark("twin:meshes");

  const height = Math.max(top + 2.8 * small, eye ? eye.z_cm + SONAR.tall / 2 : 0);
  const touch = Object.keys(m.sensors).find((id) => m.sensors[id] === "touch");
  return {
    group,
    // its own view: over the front edge, a little down
    eye: { pos: new THREE.Vector3(F + 0.5, height + 0.5, 0), look: new THREE.Vector3(F + 40, 2, 0) },
    azimuth: -140,
    role: role(m),
    height,
    update(state, turned) {
      for (const w of spinning) for (const p of w.parts) p.rotation.z = -(turned[w.device] ?? 0) * DEG;
      if (free && d)
        free.wheel.rotation.z = (-((turned[d.left] ?? 0) + (turned[d.right] ?? 0)) / 2) * DEG * (R / free.r);
      if (bumper) bumper.position.x = F - 0.2 - (state.sensors[touch!]?.readings.pressed === 1 ? 0.15 : 0);
    },
    dispose: () => disposeKit(kit),
  };
}

/** The triangles of one material group of an extrusion. */
function groupOf(g: THREE.BufferGeometry, material: number): THREE.BufferGeometry {
  const out = new THREE.BufferGeometry();
  const parts = g.groups.filter((x) => x.materialIndex === material);
  for (const [name, a] of Object.entries(g.attributes)) {
    const n = a.itemSize;
    const values = parts.flatMap((p) => [...a.array.slice(p.start * n, (p.start + p.count) * n)]);
    out.setAttribute(name, new THREE.Float32BufferAttribute(values, n));
  }
  return out;
}

/** A round wire of radius `r` through the points. */
function wire(s: Shop, parent: THREE.Object3D, look: Look, r: number, pts: V3[]): void {
  const curve = new THREE.CatmullRomCurve3(
    pts.map((p) => new THREE.Vector3(...p)),
    false,
    "centripetal",
  );
  const n = Math.max(16, Math.round(curve.getLength() * 3));
  s.kit.add(s.kit.keep(new THREE.TubeGeometry(curve, n, r, 6)), s.mat(look), new THREE.Vector3(), parent);
}
/** The black housing at the end of a jumper that comes down on the pin at `p`. */
function cap(s: Shop, parent: THREE.Object3D, p: V3, k: number): void {
  s.box(parent, "plastic", [0.22 * k, 0.6 * k, 0.22 * k], [p[0], p[1] + 0.28 * k, p[2]], 0.03);
}
/** A jumper between two pins that look up, over what is between them. */
function jumper(s: Shop, parent: THREE.Object3D, look: Look, a: V3, b: V3, lift: number, k: number): void {
  const y = Math.max(a[1], b[1]) + lift;
  const at = (t: number, h: number): V3 => [a[0] + (b[0] - a[0]) * t, h, a[2] + (b[2] - a[2]) * t];
  wire(s, parent, look, 0.065, [
    a,
    [a[0], a[1] + 0.6 * k, a[2]],
    at(0.3, y),
    at(0.7, y),
    [b[0], b[1] + 0.6 * k, b[2]],
    b,
  ]);
  cap(s, parent, a, k);
  cap(s, parent, b, k);
}
