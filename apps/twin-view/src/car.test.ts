// The car's body against what the physics uses: the wheels, the footprint and the distance sensor of the robot are
// drawn at their size and place. Real three.js geometry, no WebGL.
import { describe, expect, test } from "bun:test";
import * as THREE from "three";
import type { RobotModel } from "./bodies";
import type { MotorMeta, RobotMeta, RobotState, SensorKind } from "./messages";
import { SensorRayView } from "./rays";
import { poseOfBody } from "./sensor-pose";
import { Stillness } from "./still";

// the page's globals the body reads: its address, and a canvas that only takes the drawing of the contact shadow
const g = globalThis as Record<string, any>;
g.location ??= { search: "" };
g.document ??= {};
g.document.createElement ??= () => ({ getContext: () => new Proxy({}, { get: () => () => {}, set: () => true }) });
const { bodyOf } = await import("./bodies");
const { carLayout } = await import("./car");

const DEG = Math.PI / 180;
const gear = (slots?: number): MotorMeta => ({ kind: "gear", max_deg_s: 1200, ...(slots && { slots }) });
const BODY = {
  front_cm: 8,
  back_cm: 13,
  half_width_cm: 8.2,
  color_sensor_x_cm: 0,
  color_spot_radius_cm: 1,
  distance_sensor_x_cm: 8,
  distance_sensor_y_cm: 0,
  distance_sensor_z_cm: 6,
  distance_sensor_yaw_deg: 0,
};
interface Sizes {
  body?: Partial<typeof BODY>;
  wheel?: number;
  track?: number;
  sensors?: Record<string, SensorKind>;
  motors?: Record<string, MotorMeta>;
  pair?: boolean;
}
function meta(o: Sizes = {}): RobotMeta {
  return {
    id: "car-sim",
    body: "esp32-car",
    name: null,
    drivetrain:
      o.pair === false
        ? null
        : {
            left: "esp32.left",
            right: "esp32.right",
            wheel_diameter_cm: o.wheel ?? 6.5,
            axle_track_cm: o.track ?? 13.8,
            forward_sign: 1,
          },
    motors: o.motors ?? { "esp32.left": gear(20), "esp32.right": gear(20) },
    sensors: o.sensors ?? { "esp32.front": "ultrasonic", "esp32.gyro": "gyro" },
    panel: false,
    world: { look: null, body: { ...BODY, ...o.body } } as RobotMeta["world"],
  };
}
const build = (o?: Sizes): RobotModel => bodyOf("esp32-car").build(meta(o));
const state = (readings = {}) =>
  ({ sensors: { "esp32.bumper": { kind: "touch", readings } } }) as unknown as RobotState;

/** Every vertex of the visible parts, robot frame (x ahead, y left, z up), with the look of its material. */
function vertices(m: RobotModel): { x: number; y: number; z: number; color: number }[] {
  m.group.updateMatrixWorld(true);
  const out: { x: number; y: number; z: number; color: number }[] = [];
  m.group.traverse((o) => {
    const mesh = o as THREE.Mesh;
    if (!mesh.isMesh || (mesh.material as THREE.Material).depthWrite === false) return; // the contact shadow
    const at = mesh.geometry.attributes.position!,
      v = new THREE.Vector3();
    const color = (mesh.material as THREE.MeshStandardMaterial).color.getHex();
    for (let i = 0; i < at.count; i++) {
      v.fromBufferAttribute(at as THREE.BufferAttribute, i).applyMatrix4(mesh.matrixWorld);
      out.push({ x: v.x, y: -v.z, z: v.y, color });
    }
  });
  return out;
}
const RUBBER = 0x1c1d21,
  BLUE = 0x0f52b4,
  STEEL = 0xc9ced6;
const range = (v: number[]) => [v.reduce((a, b) => Math.min(a, b)), v.reduce((a, b) => Math.max(a, b))] as const;

const CARS: [string, Sizes][] = [
  ["the example's", {}],
  [
    "a small one",
    {
      wheel: 4.2,
      track: 9,
      body: { front_cm: 6, back_cm: 8, half_width_cm: 5.4, distance_sensor_x_cm: 5.5, distance_sensor_z_cm: 5 },
    },
  ],
  [
    "a large one",
    {
      wheel: 9,
      track: 20,
      body: { front_cm: 12, back_cm: 20, half_width_cm: 12.5, distance_sensor_x_cm: 11, distance_sensor_z_cm: 9 },
    },
  ],
  ["one with its body ahead", { body: { front_cm: 13, back_cm: 6 } }],
];

describe.each(CARS)("%s car", (_name, o) => {
  const m = meta(o);
  const { body } = m.world,
    d = m.drivetrain!;
  test("its caster stands on the floor too, in a shadow of its own", () => {
    const model = build(o);
    const sole = vertices(model).filter((v) => v.z < 0.05 && Math.abs(v.y) < 1.5);
    expect(sole.length).toBeGreaterThan(0);
    const at = sole.reduce((a, v) => a + v.x, 0) / sole.length;
    const shadows: number[] = [];
    model.group.traverse((x) => {
      if (((x as THREE.Mesh).material as THREE.Material | undefined)?.depthWrite === false && x.position.z === 0)
        shadows.push(Math.abs(x.position.x - at));
    });
    expect(Math.min(...shadows)).toBeLessThan(0.1);
  });

  test("rolls on tyres of the file's diameter, a track apart, that just touch the floor", () => {
    const tyres = vertices(build(o)).filter((v) => v.color === RUBBER);
    for (const side of [1, -1]) {
      const t = tyres.filter((v) => Math.sign(v.y) === side);
      const [y0, y1] = range(t.map((v) => v.y)),
        [z0, z1] = range(t.map((v) => v.z)),
        [x0, x1] = range(t.map((v) => v.x));
      expect((y0 + y1) / 2).toBeCloseTo((side * d.axle_track_cm) / 2, 1);
      expect(Math.abs(z0)).toBeLessThan(0.05);
      expect(z1 - z0).toBeCloseTo(d.wheel_diameter_cm, 0);
      expect(Math.abs(z1 - d.wheel_diameter_cm)).toBeLessThan(0.05);
      expect((x0 + x1) / 2).toBeCloseTo(0, 1);
    }
  });
  test("nothing sticks out of its footprint, or through the floor", () => {
    const all = vertices(build(o));
    const [x0, x1] = range(all.map((v) => v.x)),
      [y0, y1] = range(all.map((v) => v.y)),
      [z0] = range(all.map((v) => v.z));
    expect(x1).toBeLessThanOrEqual(body.front_cm + 0.1);
    expect(x0).toBeGreaterThanOrEqual(-body.back_cm - 0.1);
    expect(Math.max(-y0, y1)).toBeLessThanOrEqual(body.half_width_cm + 0.1);
    expect(z0).toBeGreaterThan(-0.05);
    // and it fills it: what the physics bumps into is where the page shows something
    expect(x1).toBeGreaterThan(body.front_cm - 0.6);
    expect(x0).toBeLessThan(-body.back_cm + 0.6);
  });
});

describe("the distance sensor", () => {
  test.each([
    [{}],
    [{ distance_sensor_x_cm: 5, distance_sensor_y_cm: 3, distance_sensor_z_cm: 9, distance_sensor_yaw_deg: 90 }],
    [{ distance_sensor_x_cm: -4, distance_sensor_y_cm: -2, distance_sensor_yaw_deg: 180 }],
    [{ distance_sensor_x_cm: 6, distance_sensor_z_cm: 2.5 }],
  ])("its faces are where the rays start, looking where they go: %p", (body) => {
    const m = meta({ body });
    const eye = poseOfBody(m.world.body); // state.rays.from
    const without = new Set(vertices(build({ body, sensors: {} })).map((v) => [v.x, v.y, v.z].join()));
    const own = vertices(build({ body, sensors: { "esp32.front": "ultrasonic" } })).filter(
      (v) => !without.has([v.x, v.y, v.z].join()),
    );
    /** Along the sensor's heading and to its left, from the eye. */
    const c = Math.cos(eye.yaw_deg * DEG),
      s = Math.sin(eye.yaw_deg * DEG);
    const ahead = (v: { x: number; y: number }) => (v.x - eye.x_cm) * c + (v.y - eye.y_cm) * s;
    const left = (v: { x: number; y: number }) => -(v.x - eye.x_cm) * s + (v.y - eye.y_cm) * c;
    expect(range(own.map(ahead))[1]).toBeCloseTo(0, 1);
    const cans = own.filter((v) => v.color === STEEL && ahead(v) > -0.3);
    const [l0, l1] = range(cans.map(left)),
      [z0, z1] = range(cans.map((v) => v.z));
    expect((l0 + l1) / 2).toBeCloseTo(0, 1);
    expect((z0 + z1) / 2).toBeCloseTo(eye.z_cm, 1);
    expect(l1 - l0).toBeCloseTo(4.2, 0); // two cans of 1.6 cm, 2.6 apart
  });
});

describe("what turns", () => {
  /** The angle (deg, forward positive) each moving group is at, by where it is across the robot. */
  const turned = (m: RobotModel, left: number, right: number) => {
    m.update(state(), { "esp32.left": left, "esp32.right": right }, 0);
    const out: Record<string, number> = {};
    m.group.children.forEach((g) => {
      if (g.rotation.z !== 0) out[(-g.position.z).toFixed(1)] = Math.round(-g.rotation.z / DEG);
    });
    return out;
  };
  test("each wheel with its own motor and its disc with it; forward rolls the top of the wheel ahead", () => {
    const m = build();
    const l = carLayout(meta());
    const disc = l.T / 2 - l.tyre / 2 - 0.52 - 0.98 - 1.55;
    expect(turned(m, 90, -30)).toEqual({
      "6.9": 90,
      "-6.9": -30,
      [disc.toFixed(1)]: 90,
      [(-disc).toFixed(1)]: -30,
    });
    const wheel = m.group.children.find((g) => Math.abs(g.position.z + 6.9) < 0.01 && g.rotation.z !== 0)!;
    const top = new THREE.Vector3(0, 1, 0).applyEuler(wheel.rotation); // a quarter turn forward
    expect(top.x).toBeCloseTo(1, 6);
  });
  test("the caster rolls as far as the wheels, the same way", () => {
    const m = build();
    const angles = () => {
      const out = new Map<THREE.Object3D, number>();
      for (const child of m.group.children)
        child.traverse((x) => void (x.parent !== m.group && out.set(x, x.rotation.z)));
      return out;
    };
    const before = angles();
    m.update(state(), { "esp32.left": 80, "esp32.right": 100 }, 0);
    m.group.updateMatrixWorld(true);
    const rolled = [...angles()].filter(([x, z]) => z !== before.get(x));
    expect(rolled).toHaveLength(1);
    const [wheel, z] = rolled[0]!;
    const radius = wheel.getWorldPosition(new THREE.Vector3()).y; // it stands on the floor
    expect(-z * radius).toBeCloseTo(90 * DEG * 3.25, 2);
  });
  test("a disc has the slots the file counts, and a motor without a disc has none", () => {
    const own = (slots?: number) => {
      const motors = { "esp32.left": gear(slots), "esp32.right": gear(slots) };
      const m = build({ motors });
      m.update(state(), { "esp32.left": 10, "esp32.right": 10 }, 0);
      return m.group.children.filter((g) => g.rotation.z !== 0).length;
    };
    expect(own(20)).toBe(4);
    expect(own()).toBe(2); // the wheels only
    const sides = (slots: number) =>
      vertices(build({ motors: { "esp32.left": gear(slots), "esp32.right": gear(slots) } })).length;
    expect(sides(40)).toBeGreaterThan(sides(20));
  });
});

describe("what the file does not have", () => {
  test("is not drawn: no distance sensor, no gyro", () => {
    const all = vertices(build());
    const bare = vertices(build({ sensors: {} }));
    expect(all.filter((v) => v.color === BLUE).length).toBeGreaterThan(0);
    expect(bare.filter((v) => v.color === BLUE)).toEqual([]);
    const gyro = vertices(build({ sensors: { "esp32.gyro": "gyro" } })).filter((v) => v.color === BLUE);
    expect(range(gyro.map((v) => v.z))[1]).toBeLessThan(5.6); // it lies on the plate
  });
  test("a file with no pair, or with other motors too, is drawn all the same", () => {
    const plain = build({ pair: false, motors: { "esp32.arm": gear() } });
    const all = vertices(plain);
    expect(all.filter((v) => v.color === RUBBER)).toEqual([]);
    expect(Math.abs(range(all.map((v) => v.z))[0])).toBeLessThan(0.05); // it stands on the floor
    expect(plain.role("esp32.arm")).toBe("");
    const three = build({
      motors: { "esp32.left": gear(20), "esp32.right": gear(20), "esp32.arm": gear() },
    });
    expect([three.role("esp32.left"), three.role("esp32.right"), three.role("esp32.arm")]).toEqual([
      "rueda izq.",
      "rueda der.",
      "",
    ]);
  });
  test("a bumper gives when it is pressed", () => {
    const m = build({ sensors: { "esp32.bumper": "touch" } });
    const front = () =>
      range(
        vertices(m)
          .filter((v) => v.z < 3.9 && v.x > 6.5)
          .map((v) => v.x),
      )[1];
    m.update(state({ pressed: 0 }), {}, 0);
    const free = front();
    m.update(state({ pressed: 1 }), {}, 0);
    expect(free - front()).toBeCloseTo(0.15, 2);
  });
});

test("static parts are merged: a car costs a few dozen draw calls and a bounded number of triangles", () => {
  let calls = 0;
  let triangles = 0;
  build().group.traverse((o) => {
    const g = (o as THREE.Mesh).isMesh ? (o as THREE.Mesh).geometry : null;
    if (!g) return;
    calls++;
    triangles += (g.index ?? g.attributes.position!).count / 3;
  });
  console.log(`car: ${calls} draw calls, ${triangles} triangles`);
  expect(calls).toBeLessThan(60);
  expect(triangles).toBeLessThan(120_000);
});

test("a car that stands still is not drawn again: nothing of it or of its rays changes by being drawn", () => {
  const m = build();
  const scene = new THREE.Scene();
  scene.add(m.group, new SensorRayView().group);
  const still = new Stillness();
  const frame = (timeS: number) => {
    m.update(state(), {}, timeS);
    scene.updateMatrixWorld();
    return still.changed(scene, [], []);
  };
  expect(frame(0)).toBe(true);
  expect(frame(1)).toBe(false);
  // three.js draws such a material in two passes, and each time marks it changed
  const twoPass: string[] = [];
  scene.traverse((o) => {
    const mat = (o as THREE.Mesh).material as THREE.Material | undefined;
    if (mat?.transparent && mat.side === THREE.DoubleSide && !mat.forceSinglePass) twoPass.push(mat.type);
  });
  expect(twoPass).toEqual([]);
});

test("a car that leaves the page frees what it was drawn with", () => {
  const m = build();
  const held = new Set<THREE.BufferGeometry | THREE.Material>();
  m.group.traverse((o) => {
    const { geometry, material } = o as THREE.Mesh;
    if (geometry) held.add(geometry).add(material as THREE.Material);
  });
  expect(held.size).toBeGreaterThan(20);
  for (const x of held)
    (x as THREE.EventDispatcher<{ dispose: object }>).addEventListener("dispose", () => held.delete(x));
  m.dispose();
  expect([...held].map((x) => x.type)).toEqual([]);
});
