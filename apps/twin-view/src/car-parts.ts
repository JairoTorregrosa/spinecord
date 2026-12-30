// The parts of a two-wheeled ESP32 car, each built once from plain geometry: the acrylic plate, the gear motors with
// their wheels and slotted discs, the caster, and the boards and packs that ride on the plate. Sizes are the real
// parts', in cm; car.ts says where each goes and how large the robot is.
//
// Axes are three.js's inside the robot group: x ahead, y up, z to the right. A part's origin is named by its function.
import * as THREE from "three";
import { RoundedBoxGeometry } from "three/addons/geometries/RoundedBoxGeometry.js";
import type { Kit } from "./parts";

const TAU = Math.PI * 2;
type Extra = THREE.MeshPhysicalMaterialParameters;
/** Colour, roughness, metalness, and what else makes the material. */
const LOOK = {
  plastic: [0x1b1d22, 0.38, 0],
  rubber: [0x1c1d21, 0.84, 0],
  ivory: [0xe9e6da, 0.45, 0],
  white: [0xf5f5f1, 0.4, 0],
  bank: [0xf4f6fb, 0.3, 0, { clearcoat: 0.5 }],
  yellow: [0xffbf0a, 0.36, 0, { clearcoat: 0.35, clearcoatRoughness: 0.3 }],
  steel: [0xc9ced6, 0.28, 0.95],
  shield: [0xc3bfb4, 0.34, 0.95],
  tin: [0xdfe3e8, 0.24, 0.9],
  gold: [0xe6b34a, 0.28, 0.95],
  brass: [0xd6a645, 0.3, 0.9],
  copper: [0xd9742c, 0.3, 0.9],
  mesh: [0x4a4f59, 0.55, 0.7],
  pcbBlack: [0x0f1116, 0.6, 0, { envMapIntensity: 0.7 }],
  pcbBlue: [0x0f52b4, 0.6, 0, { envMapIntensity: 0.7 }],
  pcbTeal: [0x0a6a8e, 0.6, 0, { envMapIntensity: 0.7 }],
  tan: [0xc08a54, 0.5, 0],
  tantal: [0xf0a21c, 0.4, 0],
  cell: [0x20242c, 0.3, 0.3],
  cellTop: [0xff8a1f, 0.3, 0.25],
  hole: [0x2a2c31, 0.9, 0],
  railRed: [0xd3231a, 0.5, 0],
  railBlue: [0x2563c9, 0.5, 0],
  silk: [0xe8ebf0, 0.6, 0],
  ledRed: [0xff4a3c, 0.4, 0, { emissive: 0xff2a1c, emissiveIntensity: 1.6 }],
  ledGreen: [0x4be396, 0.4, 0, { emissive: 0x20d070, emissiveIntensity: 1.2 }],
  acrylic: [0xf2a02c, 0.12, 0, { clearcoat: 1, clearcoatRoughness: 0.08, transparent: true, opacity: 0.82 }],
  acrylicEdge: [0xffb340, 0.25, 0, { emissive: 0xff7a00, emissiveIntensity: 0.45, clearcoat: 0.6 }],
  wireRed: [0xd3231a, 0.42, 0],
  wireBlack: [0x23262d, 0.42, 0],
  wireYellow: [0xf6c21c, 0.42, 0],
  wireGreen: [0x2fa35a, 0.42, 0],
  wireBlue: [0x2f6fe0, 0.42, 0],
  wireOrange: [0xf07a1c, 0.42, 0],
  wireWhite: [0xe9ebee, 0.42, 0],
} satisfies Record<string, [number, number, number, Extra?]>;
export type Look = keyof typeof LOOK;
type V3 = [number, number, number];

/** What the parts are made with: shapes in three.js axes, one geometry per shape and one material per look. */
export interface Shop {
  kit: Kit;
  mat(look: Look): THREE.Material;
  /** A group at `at`, turned about the vertical by `yaw` rad (counter-clockwise from above). */
  group(parent: THREE.Object3D, at: V3, yaw?: number): THREE.Group;
  /** The same, for what turns or moves: never merged with the rest. */
  moving(parent: THREE.Object3D, at: V3): THREE.Group;
  box(parent: THREE.Object3D, look: Look, size: V3, at: V3, round?: number): THREE.Mesh;
  cyl(
    parent: THREE.Object3D,
    look: Look,
    r: number,
    h: number,
    at: V3,
    axis?: "x" | "y" | "z",
    sides?: number,
  ): THREE.Mesh;
  /** A profile of [radius, height] turned about the vertical, or about z. */
  lathe(
    parent: THREE.Object3D,
    look: Look,
    profile: [number, number][],
    at: V3,
    axis?: "y" | "z",
    sides?: number,
  ): void;
  /** An outline [x, z] seen from above with round corners, `h` thick from `at` up, its edges bevelled. */
  slab(parent: THREE.Object3D, look: Look, w: number, d: number, h: number, at: V3, corner: number, holes?: V3[]): void;
  /** An outline in x and y pushed `depth` along z, centred on `at`. */
  push(parent: THREE.Object3D, look: Look, key: string, shape: () => THREE.Shape, depth: number, at: V3): THREE.Mesh;
}

export function shop(kit: Kit): Shop {
  const mats = new Map<Look, THREE.Material>();
  const v = (a: V3) => new THREE.Vector3(...a);
  const key = (...n: (number | string)[]) => n.map((x) => (typeof x === "number" ? Math.round(x * 1000) : x)).join(" ");
  const bevel = 0.02;
  const s: Shop = {
    kit,
    mat(look) {
      let m = mats.get(look);
      if (!m) {
        const [color, roughness, metalness, extra] = LOOK[look] as [number, number, number, Extra?];
        const p = { color, roughness, metalness, ...extra };
        m = kit.keep(extra?.clearcoat ? new THREE.MeshPhysicalMaterial(p) : new THREE.MeshStandardMaterial(p));
        mats.set(look, m);
      }
      return m;
    },
    group(parent, at, yaw = 0) {
      const g = new THREE.Group();
      g.position.set(...at);
      g.rotation.y = yaw;
      parent.add(g);
      return g;
    },
    moving: (parent, at) => kit.live(s.group(parent, at)),
    box(parent, look, [w, h, d], at, round = 0.03) {
      const r = Math.min(round, w * 0.49, h * 0.49, d * 0.49);
      const geo = kit.cached(key("cbox", w, h, d, r), () =>
        r > 0.008 ? new RoundedBoxGeometry(w, h, d, r >= 0.3 ? 4 : 1, r) : new THREE.BoxGeometry(w, h, d),
      );
      return kit.add(geo, s.mat(look), v(at), parent);
    },
    cyl(parent, look, r, h, at, axis = "y", sides = 20) {
      const geo = kit.cached(key("ccyl", r, h, axis, sides), () => {
        const g = new THREE.CylinderGeometry(r, r, h, sides);
        return axis === "x" ? g.rotateZ(Math.PI / 2) : axis === "z" ? g.rotateX(Math.PI / 2) : g;
      });
      return kit.add(geo, s.mat(look), v(at), parent);
    },
    lathe(parent, look, profile, at, axis = "y", sides = 32) {
      const geo = kit.cached(key("lathe", axis, sides, ...profile.flat()), () => {
        const g = new THREE.LatheGeometry(
          profile.map((p) => new THREE.Vector2(...p)),
          sides,
        );
        return axis === "z" ? g.rotateX(Math.PI / 2) : g;
      });
      kit.add(geo, s.mat(look), v(at), parent);
    },
    slab(parent, look, w, d, h, at, corner, holes = []) {
      const geo = kit.cached(key("slab", w, d, h, corner, ...holes.flat()), () => {
        const [a, b] = [w / 2 - bevel, d / 2 - bevel];
        const o = new THREE.Shape();
        o.moveTo(-a + corner, -b);
        o.lineTo(a - corner, -b).quadraticCurveTo(a, -b, a, -b + corner);
        o.lineTo(a, b - corner).quadraticCurveTo(a, b, a - corner, b);
        o.lineTo(-a + corner, b).quadraticCurveTo(-a, b, -a, b - corner);
        o.lineTo(-a, -b + corner).quadraticCurveTo(-a, -b, -a + corner, -b);
        for (const [x, z, r] of holes) o.holes.push(circle(x, -z, r));
        return extrude(o, h, 10)
          .rotateX(-Math.PI / 2)
          .translate(0, h / 2, 0);
      });
      kit.add(geo, s.mat(look), v(at), parent);
    },
    push(parent, look, name, shape, depth, at) {
      const geo = kit.cached(`push ${name} ${key(depth)}`, () => extrude(shape(), depth, 12));
      return kit.add(geo, s.mat(look), v(at), parent);
    },
  };
  return s;
}
/** `shape` `depth` thick, centred, its edges bevelled. */
export function extrude(shape: THREE.Shape, depth: number, curveSegments: number): THREE.ExtrudeGeometry {
  const bevel = Math.min(0.02, depth / 4);
  return new THREE.ExtrudeGeometry(shape, {
    depth: depth - 2 * bevel,
    bevelEnabled: true,
    bevelSize: bevel,
    bevelThickness: bevel,
    bevelSegments: 1,
    curveSegments,
  }).translate(0, 0, -(depth - 2 * bevel) / 2);
}
export function circle(x: number, y: number, r: number): THREE.Path {
  const p = new THREE.Path();
  p.absarc(x, y, r, 0, TAU, true);
  return p;
}

// ---------------------------------------------------------------- what every board repeats

/** The pitch of a pin header, cm. */
export const PITCH = 0.254;
/** A gold pin through a board whose top is at `y`, with its solder. */
function pin(s: Shop, g: THREE.Object3D, x: number, y: number, z: number, up = 0.18): void {
  s.box(g, "gold", [0.064, up + 0.5, 0.064], [x, y + up / 2 - 0.25, z], 0);
  s.lathe(
    g,
    "tin",
    [
      [0.085, 0],
      [0.07, 0.02],
      [0.04, 0.07],
      [0, 0.08],
    ],
    [x, y, z],
    "y",
    8,
  );
}
/** `n` pins along x or z centred at (x, z), on the black block they come in under the board. */
function pinRow(s: Shop, g: THREE.Object3D, n: number, along: "x" | "z", x: number, y: number, z: number): void {
  for (let i = 0; i < n; i++) {
    const o = (i - (n - 1) / 2) * PITCH;
    pin(s, g, x + (along === "x" ? o : 0), y, z + (along === "z" ? o : 0));
  }
  const long = n * PITCH;
  s.box(g, "plastic", along === "x" ? [long, 0.25, 0.25] : [0.25, 0.25, long], [x, y - 0.29, z], 0.03);
}
/** A black chip on a board whose top is at `y`, `n` legs on each long side. */
function chip(s: Shop, g: THREE.Object3D, at: V3, w: number, d: number, n: number, h = 0.12): void {
  const [x, y, z] = at;
  s.box(g, "plastic", [w, h, d], [x, y + h / 2 + 0.02, z], 0.02);
  const pitch = (w * 0.88) / Math.max(1, n - 1);
  for (let i = 0; i < n; i++)
    s.box(g, "tin", [pitch * 0.45, 0.04, d + 0.18], [x + (i - (n - 1) / 2) * pitch, y + 0.022, z], 0);
}
/** A resistor or a capacitor with its tinned ends, along x. */
function chipPart(s: Shop, g: THREE.Object3D, look: "plastic" | "tan", x: number, y: number, z: number): void {
  s.box(g, look, [0.1, 0.06, 0.1], [x, y + 0.032, z], 0.01);
  s.box(g, "tin", [0.19, 0.045, 0.095], [x, y + 0.024, z], 0);
}
function led(s: Shop, g: THREE.Object3D, look: "ledRed" | "ledGreen", x: number, y: number, z: number): void {
  s.box(g, "silk", [0.18, 0.05, 0.1], [x, y + 0.025, z], 0);
  s.box(g, look, [0.09, 0.05, 0.08], [x, y + 0.06, z], 0.02);
}
/** A domed screw head, looking up. */
export function screw(s: Shop, g: THREE.Object3D, at: V3, axis: "y" | "z" = "y"): void {
  s.lathe(
    g,
    "steel",
    [
      [0.2, -0.02],
      [0.2, 0.05],
      [0.15, 0.1],
      [0, 0.125],
    ],
    at,
    axis,
    14,
  );
}

// ---------------------------------------------------------------- the boards and packs, standing on y = 0

/** The ESP32 board, 30 pins, its USB socket towards -x. */
export function esp32Board(s: Shop, g: THREE.Object3D): void {
  const top = 1.01;
  const holes: V3[] = [];
  for (const x of [-2.55, 2.55]) for (const z of [-1.2, 1.2]) holes.push([x, z, 0.13]);
  s.slab(g, "pcbBlack", 5.5, 2.8, 0.16, [0, 0.85, 0], 0.14, holes);
  for (const z of [-1.27, 1.27]) {
    for (let i = 0; i < 15; i++) pin(s, g, (7 - i) * PITCH, top, z, 0.03);
    s.box(g, "plastic", [3.82, 0.85, 0.25], [0, 0.425, z], 0.04);
  }
  // the radio module: its shield, and the antenna's zigzag on the bare end
  s.box(g, "pcbBlack", [2.55, 0.08, 1.8], [1.05, top + 0.04, 0], 0.01);
  s.box(g, "shield", [1.78, 0.24, 1.58], [0.72, top + 0.2, 0], 0.05);
  for (let i = 0; i < 6; i++) {
    const z = -0.72 + i * 0.25;
    s.box(g, "gold", [0.44, 0.012, 0.045], [1.98, top + 0.09, z], 0);
    if (i < 5) s.box(g, "gold", [0.045, 0.012, 0.25], [i % 2 ? 1.78 : 2.18, top + 0.09, z + 0.125], 0);
  }
  for (let i = 0; i < 14; i++) s.box(g, "tin", [0.05, 0.05, 1.92], [-0.02 + i * 0.125, top + 0.02, 0], 0);
  // the USB socket, the two buttons, the serial chip and the regulator
  s.box(g, "steel", [0.62, 0.28, 0.78], [-2.54, top + 0.14, 0], 0.07);
  s.box(g, "plastic", [0.05, 0.15, 0.6], [-2.84, top + 0.14, 0], 0);
  for (const z of [-0.82, 0.82]) {
    s.box(g, "steel", [0.32, 0.12, 0.36], [-2.4, top + 0.06, z], 0.03);
    s.cyl(g, "plastic", 0.085, 0.1, [-2.4, top + 0.16, z], "y", 12);
  }
  chip(s, g, [-1.62, top, 0.12], 0.46, 0.42, 6, 0.09);
  chip(s, g, [-1.05, top, -0.52], 0.4, 0.3, 3, 0.13);
  s.box(g, "tantal", [0.2, 0.15, 0.32], [-0.85, top + 0.08, 0.25], 0.025);
  led(s, g, "ledRed", -1.75, top, -0.6);
  for (const [x, z] of [
    [-2.05, -0.45],
    [-1.25, 0.6],
    [-1.9, 0.75],
  ] as const)
    chipPart(s, g, "plastic", x, top, z);
  for (const [x, z] of [
    [-2, 0.5],
    [-0.55, -0.75],
  ] as const)
    chipPart(s, g, "tan", x, top, z);
}

/** The two-channel motor driver. */
export function driverBoard(s: Shop, g: THREE.Object3D): void {
  const top = 0.44;
  s.slab(g, "pcbBlack", 1.6, 1.85, 0.16, [0, 0.28, 0], 0.05);
  for (const z of [-0.79, 0.79]) pinRow(s, g, 6, "x", 0, top, z);
  chip(s, g, [0, top, 0], 0.62, 0.5, 8);
  s.box(g, "tantal", [0.2, 0.15, 0.32], [-0.6, top + 0.08, 0.18], 0.025);
  chipPart(s, g, "plastic", -0.6, top, -0.32);
  chipPart(s, g, "tan", 0.6, top, -0.3);
  chipPart(s, g, "tan", 0.6, top, 0.05);
  led(s, g, "ledGreen", 0.5, top, 0.42);
}

/** The gyro's board, flat. */
export function gyroBoard(s: Shop, g: THREE.Object3D): void {
  const top = 0.44;
  s.slab(g, "pcbBlue", 1.5, 2, 0.16, [0, 0.28, 0], 0.06, [
    [0.55, -0.82, 0.14],
    [0.55, 0.82, 0.14],
  ]);
  pinRow(s, g, 8, "z", -0.6, top, 0);
  for (const z of [-0.82, 0.82]) s.cyl(g, "ivory", 0.18, 0.28, [0.55, 0.14, z], "y", 14);
  chip(s, g, [0.14, top, 0], 0.42, 0.42, 6, 0.09);
  chip(s, g, [0.2, top, -0.6], 0.26, 0.16, 3, 0.09);
  chipPart(s, g, "plastic", 0.02, top, 0.42);
  chipPart(s, g, "tan", 0.45, top, 0.3);
  led(s, g, "ledGreen", 0, top, 0.78);
}

/** A breadboard of 17 columns: its holes, its trough, and the columns that carry the supplies. */
export function breadboard(s: Shop, g: THREE.Object3D): void {
  s.box(g, "white", [4.7, 0.85, 3.5], [0, 0.425, 0], 0.07);
  s.box(g, "hole", [4.5, 0.012, 0.1], [0, 0.852, 0], 0);
  const square = s.kit.cached("breadboard hole", () => new THREE.PlaneGeometry(0.11, 0.11).rotateX(-Math.PI / 2));
  for (let c = 0; c < 17; c++)
    for (const side of [-1, 1])
      for (let r = 0; r < 5; r++)
        s.kit.add(square, s.mat("hole"), new THREE.Vector3((c - 8) * PITCH, 0.862, side * (0.38 + r * PITCH)), g);
  for (const [c, look] of [
    [2, "railRed"],
    [7, "railBlue"],
    [12, "railRed"],
  ] as const)
    for (const side of [-1, 1]) s.box(g, look, [0.03, 0.012, 1.25], [(c - 8.5) * PITCH, 0.852, side * 0.888], 0);
}
/** The top of a breadboard's hole: column 0..16, side -1 or 1, row 0..4 from the trough. */
export const holeAt = (c: number, side: 1 | -1, row: number): V3 => [
  (c - 8) * PITCH,
  0.85,
  side * (0.38 + row * PITCH),
];

/** Four AA cells in their holder, lying along x. */
export function batteryBox(s: Shop, g: THREE.Object3D): void {
  s.box(g, "plastic", [6.2, 0.16, 6.3], [0, 0.08, 0], 0.05);
  for (const x of [-1, 1]) s.box(g, "plastic", [0.16, 1.35, 6.3], [x * 3.02, 0.67, 0], 0.05);
  for (const z of [-1, 1]) s.box(g, "plastic", [6.2, 1.05, 0.14], [0, 0.53, z * 3.08], 0.05);
  for (const z of [-1.54, 0, 1.54]) s.box(g, "plastic", [5.8, 0.6, 0.08], [0, 0.45, z], 0.02);
  for (let i = 0; i < 4; i++) {
    const c = s.group(g, [0, 0.88, (i - 1.5) * 1.52], i % 2 ? 0 : Math.PI);
    s.cyl(c, "cell", 0.7, 3.4, [-0.75, 0, 0], "x", 28);
    s.cyl(c, "cellTop", 0.7, 1.4, [1.66, 0, 0], "x", 28);
    s.cyl(c, "steel", 0.66, 4.96, [0, 0, 0], "x", 28);
    s.cyl(c, "steel", 0.28, 0.24, [2.56, 0, 0], "x", 14);
    // the spring behind the flat end
    s.cyl(c, "tin", 0.24, 0.4, [-2.68, 0, 0], "x", 10);
    s.box(c, "tin", [0.05, 0.7, 0.8], [2.86, 0, 0], 0.02);
  }
}

/** A slim power bank, its USB socket towards +x. */
export function powerBank(s: Shop, g: THREE.Object3D): void {
  s.box(g, "bank", [8.2, 1.3, 5.4], [0, 0.65, 0], 0.42);
  s.box(g, "steel", [0.1, 0.55, 1.4], [4.07, 0.65, -0.1], 0.03);
  s.box(g, "plastic", [0.06, 0.42, 1.24], [4.105, 0.65, -0.1], 0.02);
  for (let i = 0; i < 4; i++) s.cyl(g, i < 3 ? "railBlue" : "silk", 0.075, 0.02, [2.1 + i * 0.3, 1.302, 1.7], "y", 10);
}

/** How far the faces of the distance sensor's two cans are ahead of its board's back, and the board's size. */
export const SONAR = { deep: 1.36, wide: 4.5, tall: 2 };
/**
 * An HC-SR04 looking along +x, the middle of its two faces at the origin: that point is where the simulated sensor
 * hears from.
 */
export function sonar(s: Shop, g: THREE.Object3D): void {
  const back = -SONAR.deep;
  // the board stands: drawn lying, its long side across, then turned up
  const b = s.group(g, [back, 0, 0]);
  b.rotation.z = -Math.PI / 2; // local x down, y ahead
  const corners: V3[] = [];
  for (const x of [-0.86, 0.86]) for (const z of [-2.1, 2.1]) corners.push([x, z, 0.1]);
  s.slab(b, "pcbBlue", SONAR.tall, SONAR.wide, 0.16, [0, 0, 0], 0.08, corners);
  for (const z of [-1.3, 1.3]) {
    s.lathe(
      b,
      "steel",
      [
        [0.8, 0],
        [0.83, 0.02],
        [0.83, 0.1],
        [0.8, 0.14],
        [0.8, 1.1],
        [0.77, 1.17],
        [0.7, 1.2],
        [0.66, 1.17],
        [0.66, 1.02],
      ],
      [0, 0.16, z],
      "y",
      36,
    );
    s.cyl(b, "mesh", 0.67, 0.04, [0, 1.18, z], "y", 28);
    // the grille over it
    for (let i = -4; i <= 4; i++) {
      const half = Math.sqrt(0.65 ** 2 - (i * 0.14) ** 2);
      s.box(b, "tin", [0.022, 0.012, 2 * half], [i * 0.14, 1.206, z], 0);
      s.box(b, "tin", [2 * half, 0.012, 0.022], [0, 1.206, z + i * 0.14], 0);
    }
  }
  s.box(b, "steel", [0.36, 0.3, 0.9], [-0.6, 0.31, 0], 0.13);
  chip(s, b, [0.2, 0.16, 0], 0.3, 0.55, 3, 0.1);
  for (let i = 0; i < 4; i++) s.box(b, "gold", [0.7, 0.064, 0.064], [0.95, 0.24, (1.5 - i) * PITCH], 0);
  s.box(b, "plastic", [0.25, 0.25, 4 * PITCH], [0.86, 0.29, 0], 0.03);
}

// ---------------------------------------------------------------- the drive

/** A yellow gear motor: its output shaft along z through the origin, its body running back; `side` 1 on the right. */
export function gearMotor(s: Shop, g: THREE.Object3D, side: 1 | -1): void {
  const outline = () => {
    const o = new THREE.Shape();
    o.moveTo(-3.7, -1.06).lineTo(0.7, -1.06).quadraticCurveTo(1.06, -1.06, 1.06, -0.7);
    o.lineTo(1.06, 0.7).quadraticCurveTo(1.06, 1.06, 0.7, 1.06).lineTo(-3.7, 1.06).lineTo(-3.7, -1.06);
    return o;
  };
  // two halves with their seam between them
  for (const z of [-0.475, 0.475]) s.push(g, "yellow", "gear box", outline, 0.93, [0, 0, z]);
  s.cyl(g, "ivory", 0.42, 1.98, [0, 0, 0], "z", 24);
  s.cyl(g, "ivory", 0.27, 3.9, [0, 0, side * 0.3], "z", 20);
  for (const [x, y] of [
    [0.6, 0.72],
    [0.6, -0.72],
    [-2, 0.72],
    [-2, -0.72],
  ] as const)
    s.cyl(g, "steel", 0.11, 1.96, [x, y, 0], "z", 10);
  for (let k = 0; k < 5; k++) s.box(g, "yellow", [0.08, 1.2, 1.96], [-1 - k * 0.34, 0, 0], 0.02);
  // the motor's own can, flat on two sides, with its strap and its two terminals
  const can = () => {
    const o = new THREE.Shape();
    o.absarc(0, 0, 0.97, -0.8, 0.8);
    o.absarc(0, 0, 0.97, Math.PI - 0.8, Math.PI + 0.8);
    o.closePath();
    return o;
  };
  s.push(g, "steel", "motor can", can, 1.85, [-4.6, 0, 0]).rotation.set(0, Math.PI / 2, Math.PI / 2, "YXZ");
  s.cyl(g, "ivory", 0.62, 0.3, [-5.62, 0, 0], "x", 24);
  s.cyl(g, "steel", 0.14, 0.14, [-5.82, 0, 0], "x", 12);
  s.box(g, "yellow", [0.24, 2.1, 1.5], [-4.6, 0, 0], 0.04);
  for (const y of [-0.45, 0.45]) s.box(g, "copper", [0.34, 0.24, 0.05], [-5.75, y, -side * 0.5], 0.015);
}

/** A wheel of radius `R` and width `W` about z, its spokes looking to +z: tyre with its tread, yellow rim. */
export function wheel(s: Shop, g: THREE.Object3D, R: number, W: number): void {
  const f = R / 3.25,
    w = W / 2.58;
  const ring = (p: [number, number][]) => p.map(([r, h]): [number, number] => [r * f, h * w]);
  s.lathe(
    g,
    "rubber",
    ring([
      [2.62, -1.22],
      [2.85, -1.29],
      [3.02, -1.27],
      [3.14, -1.12],
      [3.18, -0.9],
      [3.18, 0.9],
      [3.14, 1.12],
      [3.02, 1.27],
      [2.85, 1.29],
      [2.62, 1.22],
      [2.62, -1.22],
    ]),
    [0, 0, 0],
    "z",
    72,
  );
  // the tread: slanted bars in two rows, their tops on the rolling radius
  const n = 40;
  for (let i = 0; i < n; i++)
    for (const [row, shift, slant] of [
      [-0.62, 0, 0.42],
      [0.62, 0.5, -0.42],
    ] as const) {
      const a = ((i + shift) / n) * TAU,
        r = R - 0.055 * f;
      const bar = s.box(g, "rubber", [0.1 * f, 0.26 * f, 1.1 * w], [Math.cos(a) * r, Math.sin(a) * r, row * w], 0.01);
      bar.rotation.set(0, 0, a);
      bar.rotateX(slant);
    }
  s.lathe(
    g,
    "yellow",
    ring([
      [2.38, -1.05],
      [2.66, -1.05],
      [2.66, -0.95],
      [2.6, -0.9],
      [2.6, 0.9],
      [2.66, 0.95],
      [2.66, 1.1],
      [2.55, 1.14],
      [2.4, 1.05],
      [2.34, 0.55],
      [2.34, -0.9],
      [2.38, -1.05],
    ]),
    [0, 0, 0],
    "z",
    56,
  );
  const star = () => {
    const o = new THREE.Shape();
    for (let i = 0; i < 5; i++) {
      const at = (r: number, b: number): [number, number] => {
        const a = (i / 5) * TAU + b;
        return [Math.cos(a) * r * f, Math.sin(a) * r * f];
      };
      if (i === 0) o.moveTo(...at(0.78, -0.45));
      for (const [r, b] of [
        [0.78, -0.45],
        [1.5, -0.2],
        [2.4, -0.24],
        [2.4, 0.24],
        [1.5, 0.2],
        [0.78, 0.45],
      ] as const)
        o.lineTo(...at(r, b));
    }
    o.closePath();
    o.holes.push(circle(0, 0, 0.3 * f));
    return o;
  };
  s.push(g, "yellow", `star ${f}`, star, 0.4 * w, [0, 0, 0.55 * w]);
  s.lathe(
    g,
    "yellow",
    ring([
      [0.3, -1.28],
      [0.62, -1.28],
      [0.68, -1.2],
      [0.72, 0.7],
      [0.66, 0.88],
      [0.3, 0.88],
    ]),
    [0, 0, 0],
    "z",
    24,
  );
  s.cyl(g, "steel", 0.16 * f, 1.8 * w, [0, 0, 0], "z", 12);
}

/** The slotted disc of an encoder about z, as many slots as the file says it has. */
export function encoderDisc(s: Shop, g: THREE.Object3D, slots: number): void {
  const disc = () => {
    const o = new THREE.Shape();
    o.absarc(0, 0, 1.23, 0, TAU);
    o.holes.push(circle(0, 0, 0.24));
    const half = Math.min(0.07, (0.72 * Math.PI) / slots / 2);
    for (let i = 0; i < slots; i++) {
      const a = (i / slots) * TAU,
        [c, n] = [Math.cos(a), Math.sin(a)];
      const at = (r: number, t: number): [number, number] => [c * r - n * t, n * r + c * t];
      const q = new THREE.Path();
      q.moveTo(...at(0.72, -half * 0.7));
      q.lineTo(...at(0.72, half * 0.7));
      q.lineTo(...at(1.1, half));
      q.lineTo(...at(1.1, -half));
      q.closePath();
      o.holes.push(q);
    }
    return o;
  };
  s.push(g, "plastic", `disc ${slots}`, disc, 0.09, [0, 0, 0]);
  s.cyl(g, "plastic", 0.42, 0.2, [0, 0, 0], "z", 18);
}

/** The board that reads the disc: its fork round the disc's front edge, hung from the plate `drop` above the shaft. */
export function encoderReader(s: Shop, g: THREE.Object3D, drop: number): void {
  s.box(g, "plastic", [0.42, 1.1, 1.24], [1.8, 0, 0], 0.05);
  for (const z of [-1, 1]) s.box(g, "plastic", [1.12, 0.6, 0.32], [1.2, 0, z * 0.34], 0.05);
  const b = s.group(g, [2.02, 0, 0]);
  b.rotation.z = -Math.PI / 2; // local x down, y ahead
  s.slab(b, "pcbTeal", 2.3, 2, 0.16, [0, 0, 0], 0.15);
  chip(s, b, [-0.1, 0.16, 0.1], 0.5, 0.38, 4);
  led(s, b, "ledRed", 0.4, 0.16, -0.5);
  chipPart(s, b, "plastic", -0.6, 0.16, 0.4);
  chipPart(s, b, "plastic", 0.4, 0.16, 0.6);
  s.box(b, "plastic", [0.25, 0.25, 3 * PITCH], [0.85, 0.29, 0], 0.03);
  for (const z of [-1, 0, 1]) s.box(b, "gold", [0.064, 0.7, 0.064], [0.85, 0.5, z * PITCH], 0);
  for (const z of [-0.72, 0.72]) s.box(g, "steel", [0.06, drop - 0.6, 0.4], [1.96, (drop + 0.6) / 2, z], 0.02);
}

/** A swivel caster `tall` high from the floor (y = 0) to the plate; returns the wheel and its radius. */
export function caster(s: Shop, g: THREE.Object3D, tall: number): { wheel: THREE.Group; r: number } {
  const k = tall / 4.6;
  const c = s.group(g, [0, 0, 0]);
  c.scale.setScalar(k);
  for (const x of [-1.15, 1.15]) for (const z of [-1.15, 1.15]) s.cyl(c, "brass", 0.24, 1, [x, 4.1, z], "y", 6);
  s.box(c, "steel", [3, 0.16, 3], [0, 3.56, 0], 0.07);
  s.lathe(
    c,
    "steel",
    [
      [0.7, 2.96],
      [0.82, 3.06],
      [1.05, 3.2],
      [1.05, 3.38],
      [1, 3.48],
      [0, 3.48],
    ],
    [0, 0, 0],
  );
  const cheek = () => {
    const o = new THREE.Shape();
    o.moveTo(-0.75, 0).lineTo(0.6, 0).lineTo(0.05, -1.75);
    o.absarc(-0.35, -1.85, 0.4, 0, -Math.PI, true);
    o.closePath();
    return o;
  };
  for (const e of [-1, 1]) s.push(c, "steel", "cheek", cheek, 0.1, [-0.05, 2.98, e * 0.68]);
  s.box(c, "steel", [1.3, 0.09, 1.42], [-0.12, 2.97, 0], 0.03);
  s.cyl(c, "steel", 0.16, 1.62, [-0.4, 1.1, 0], "z", 12);
  const wheelGroup = s.moving(c, [-0.4, 1.1, 0]);
  s.lathe(
    wheelGroup,
    "ivory",
    [
      [0.18, -0.45],
      [0.62, -0.45],
      [0.62, -0.3],
      [0.7, -0.3],
      [0.7, -0.45],
      [1.02, -0.45],
      [1.1, -0.3],
      [1.1, 0.3],
      [1.02, 0.45],
      [0.7, 0.45],
      [0.7, 0.3],
      [0.62, 0.3],
      [0.62, 0.45],
      [0.18, 0.45],
    ],
    [0, 0, 0],
    "z",
    36,
  );
  // four holes through the web, so that it is seen to turn
  for (let i = 0; i < 4; i++) {
    const a = (i / 4) * TAU;
    s.cyl(wheelGroup, "hole", 0.12, 0.92, [Math.cos(a) * 0.4, Math.sin(a) * 0.4, 0], "z", 10);
  }
  return { wheel: wheelGroup, r: 1.1 * k };
}
