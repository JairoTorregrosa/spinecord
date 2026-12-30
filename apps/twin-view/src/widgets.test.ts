import { describe, expect, test } from "bun:test";
import type { SensorState } from "./messages";
import { compass, gauge, sensorWidget } from "./widgets";

const s = (kind: SensorState["kind"], readings: SensorState["readings"]): SensorState => ({ kind, readings });

describe("widgets invent no value and keep every number in reach", () => {
  test("an empty port gets no widget; a sensor that gives nothing says so", () => {
    expect(sensorWidget(s(null, {}))).toBe("");
    expect(sensorWidget(s("ultrasonic", {}))).toContain("sin dato");
  });
  test("no echo is no distance, and 255 cm is one; a reading keeps its number", () => {
    const none = sensorWidget(s("ultrasonic", { distance_cm: null }));
    expect(none).toContain('<b style="width:0%"></b></i><span>sin eco</span>');
    expect(sensorWidget(s("ultrasonic", { distance_cm: 255 }))).toContain("255.0 cm");
    const near = sensorWidget(s("ultrasonic", { distance_cm: 17.3 }));
    expect(near).toContain("17.3 cm");
    expect(near).toContain('title="distancia: 17.3');
  });
  test("reflected light is a grey of its brightness, never a colour's name; colour mode names it", () => {
    const light = sensorWidget(s("color", { reflected_pct: 85 }));
    expect(light).toContain("85 %");
    expect(light).not.toContain("blanco");
    expect(sensorWidget(s("color", { color: 5 }))).toContain("rojo");
  });
  test("touch is a dot lit when pressed; the gyro a needle counter-clockwise", () => {
    expect(sensorWidget(s("touch", { pressed: 1 }))).toContain("w-dot on");
    expect(sensorWidget(s("touch", { pressed: 0 }))).not.toContain("w-dot on");
    expect(compass(90, "")).toContain("rotate(-90 12 12)");
    expect(sensorWidget(s("gyro", { angle_deg: -35 }))).toContain("-35°");
  });
  test("a gauge clamps its needle, not its title", () => {
    const g = gauge(140, "velocidad 140 %");
    expect(g).toContain("100 %");
    expect(g).toContain('title="velocidad 140 %"');
  });
});
