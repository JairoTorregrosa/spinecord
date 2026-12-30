// The robot's panel for each kind of robot: an EV3 by its printed ports, a car by its devices' names with its speed.
import { beforeEach, expect, test } from "bun:test";
import type { RobotMeta, RobotState } from "./messages";

class El {
  textContent = "";
  innerHTML = "";
  hidden = false;
  dataset: Record<string, string> = {};
  classList = { toggle() {} };
}
const els = new Map<string, El>();
const g = globalThis as Record<string, any>;
g.matchMedia ??= () => ({ matches: false, addEventListener() {} });
const { ports, showControls, speedCmS, stateOf } = await import("./hud");
const doc = {
  getElementById: (id: string) => els.get(id) ?? els.set(id, new El()).get(id)!,
  querySelectorAll: () => [],
};
beforeEach(() => {
  els.clear();
  g.document = doc;
});
const el = (id: string) => doc.getElementById(id);

const motor = (kind: "gear" | "large", speed_pct: number, tacho_deg = 0) => ({
  kind,
  speed_pct,
  tacho_deg,
  blocked: false,
  coasting: false,
});
const car = {
  drivetrain: {
    left: "esp32.left",
    right: "esp32.right",
    wheel_diameter_cm: 6.5,
    axle_track_cm: 13.8,
    forward_sign: 1,
  },
  motors: { "esp32.left": { kind: "gear", max_deg_s: 1200 }, "esp32.right": { kind: "gear", max_deg_s: 1200 } },
} as unknown as RobotMeta;
const carState = (left: number, right: number) =>
  ({
    motors: { "esp32.left": motor("gear", left, 412), "esp32.right": motor("gear", right, -36) },
    sensors: {
      "esp32.front": { kind: "ultrasonic", readings: { distance_cm: 23.5 } },
      "esp32.gyro": { kind: "gyro", readings: { angle_deg: 90, rate_deg_s: 0 } },
    },
    battery: { v: 7.2 },
  }) as unknown as RobotState;

test("a car: distance ahead, heading, wheel degrees and speed, by the names of its devices", () => {
  ports(
    car,
    carState(30, 30),
    () => null,
    (id) => (id === "esp32.left" ? "rueda izq." : ""),
  );
  expect(el("motors").innerHTML).toContain("<b>left</b><span>rueda izq.</span>");
  expect(el("motors").innerHTML).toContain("<b>right</b><span>Motorreductor</span>");
  expect(el("motors").innerHTML).toContain("412°");
  expect(el("sensors").innerHTML).toContain("23.5 cm");
  expect(el("sensors").innerHTML).toContain("90°");
  expect(el("motors").innerHTML + el("sensors").innerHTML).not.toContain('class="id"');
  expect(el("speed").hidden).toBe(false);
  expect(el("speed-now").textContent).toBe("20.4 cm/s"); // 360 deg/s of a 6.5 cm wheel
  expect(el("battery").innerHTML).toBe("7.20 V");
});
test("the speed is the middle of the robot's: none while it turns on the spot, below 0 in reverse", () => {
  expect(speedCmS(car, carState(30, -30))).toBe(0);
  expect(speedCmS(car, carState(-15, -15))).toBeCloseTo(-10.21, 2);
  // motors mounted the other way round: its wheels count down as it goes ahead
  const flipped = { ...car, drivetrain: { ...car.drivetrain!, forward_sign: -1 as const } };
  expect(speedCmS(flipped, carState(-15, -15))).toBeCloseTo(10.21, 2);
  expect(speedCmS({ ...car, drivetrain: null }, carState(30, 30))).toBeNull();
});
test("an EV3: its ports as printed, an empty one too, its screen, and no speed row", () => {
  const s = {
    motors: { "ev3.A": { ...motor("large", 0), kind: null }, "ev3.B": motor("large", 50) },
    sensors: {
      "ev3.S1": { kind: null, readings: {} },
      "ev3.S4": { kind: "ultrasonic", readings: { distance_cm: 40 } },
    },
    battery: { v: 8.1, pct: 90 },
    panel: { led: 1, lcd: ["hola"], buttons: [] },
  } as unknown as RobotState;
  ports(
    car,
    s,
    (id) => id.replace(/ev3\.S?/, ""),
    () => "oruga izq.",
  );
  expect(el("motors").innerHTML).toContain('<span class="id">A</span><span class="what">vacío</span>');
  expect(el("motors").innerHTML).toContain(
    '<span class="id">B</span><span class="what"><b>Grande</b> · oruga izq.</span>',
  );
  expect(el("sensors").innerHTML).toContain('<span class="id">4</span><span class="what"><b>Ultrasónico</b></span>');
  expect(el("speed").hidden).toBe(true);
  expect(el("lcd").textContent).toBe("hola");
  expect(el("battery").innerHTML).toContain("90 %");
});

test("a screen and buttons only for a robot with a panel", () => {
  const hidden = () => [el("lcd").hidden, el("pad").hidden, el("speed").hidden];
  showControls({ ...car, panel: false });
  expect(hidden()).toEqual([true, true, true]);
  showControls({ ...car, panel: true });
  expect(hidden()).toEqual([false, false, true]);
  showControls(null);
  expect(hidden()).toEqual([true, true, true]);
});
test("the panel takes the state of the robot in focus, never another's", () => {
  const states = [
    { ...carState(1, 1), id: "car-sim" },
    { ...carState(2, 2), id: "r1-sim" },
  ];
  expect(stateOf(states, "r1-sim")).toBe(states[1]!);
  expect(stateOf(states, "gone")).toBeNull();
  expect(stateOf(states, undefined)).toBeNull();
});
