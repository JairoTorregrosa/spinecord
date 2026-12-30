// Small widgets for the readouts of the robot panel: a gauge for a motor's speed, a bar for a distance, a swatch
// for a colour, a compass for a heading, a dot for a touch, a bar for the battery. Each one is drawn from a value
// the process sent, never from one it did not: an empty port gets no widget, a sensor that gives nothing says so. Every
// number stays reachable in the widget's title. Pure functions returning HTML, so they are tested without a page.
import type { SensorState } from "./messages";
import { COLOR_RGB } from "./arena";

export const COLOR_NAMES = ["ninguno", "negro", "azul", "verde", "amarillo", "rojo", "blanco", "marrón"];
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const attr = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");

/** A half-circle gauge of a signed percentage (-100 left .. 100 right), the number beside it. */
export function gauge(pct: number, title: string): string {
  const p = clamp(pct, -100, 100);
  const a = (p / 100) * (Math.PI / 2); // 0 points up
  const x = 18 + 14 * Math.sin(a),
    y = 18 - 14 * Math.cos(a);
  const fill = p >= 0 ? "var(--blue)" : "var(--warn)";
  return `<span class="w-gauge" title="${attr(title)}"><svg viewBox="0 0 36 20" width="36" height="20" aria-hidden="true"><path d="M4 18 A14 14 0 0 1 32 18" fill="none" stroke="#ffffff22" stroke-width="3"/><line x1="18" y1="18" x2="${x.toFixed(1)}" y2="${y.toFixed(1)}" stroke="${fill}" stroke-width="2.5" stroke-linecap="round"/></svg><span>${Math.round(p)} %</span></span>`;
}

/** A bar filled `frac` (0..1) with its words beside it. */
export function bar(frac: number, words: string, title: string, kind = ""): string {
  return `<span class="w-bar ${kind}" title="${attr(title)}"><i><b style="width:${(clamp(frac, 0, 1) * 100).toFixed(0)}%"></b></i><span>${words}</span></span>`;
}

/** A compass needle at `deg` (counter-clockwise positive, 0 = where it started). */
export function compass(deg: number, title: string): string {
  return `<span class="w-compass" title="${attr(title)}"><svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true"><circle cx="12" cy="12" r="10" fill="none" stroke="#ffffff33" stroke-width="1.5"/><g transform="rotate(${(-deg).toFixed(0)} 12 12)"><path d="M12 3 L15 13 L12 11.5 L9 13 Z" fill="var(--bad)"/></g></svg><span>${Math.round(deg)}°</span></span>`;
}

/** A dot, lit when `on`. */
export function dot(on: boolean, words: string, title: string): string {
  return `<span class="w-dot${on ? " on" : ""}" title="${attr(title)}"><i></i><span>${words}</span></span>`;
}

/** A colour swatch with its name. */
export function swatch(css: string, name: string, title: string): string {
  return `<span class="w-swatch" title="${attr(title)}"><i style="background:${css}"></i><span>${name}</span></span>`;
}

/** What each channel measures, for the title of its widget. */
const CHANNEL: Record<string, string> = {
  pressed: "presión",
  bumps: "golpes",
  reflected_pct: "luz reflejada",
  ambient_pct: "luz ambiente",
  color: "color",
  rgb: "RGB",
  distance_cm: "distancia",
  distance_in: "distancia en pulgadas",
  heard: "escucha",
  angle_deg: "ángulo°",
  rate_deg_s: "giro °/s",
  proximity_pct: "proximidad",
};

/** The widget of one sensor's readings; "" for an empty port. */
export function sensorWidget(s: SensorState): string {
  if (!s.kind) return "";
  const all = Object.entries(s.readings)
    .map(([k, v]) => `${CHANNEL[k] ?? k}: ${v === null ? "sin eco" : [v].flat().join(", ")}`)
    .join(" · ");
  const [first] = Object.entries(s.readings); // a sensor's first channel is what it is for
  if (!first) return `<span class="dim" title="sin dato">sin dato</span>`;
  const [channel, value] = first;
  if (value === null) return bar(0, "sin eco", all, "none");
  if (typeof value !== "number") {
    const [r, g, b] = value.map((x) => Math.round(clamp(x / 400, 0, 1) * 255));
    return swatch(`rgb(${r},${g},${b})`, value.map((x) => Math.round(x)).join(" · "), all);
  }
  const near = (cm: number, unit: string) => bar(1 - clamp(cm / 250, 0, 1), `${value.toFixed(1)} ${unit}`, all, "near");
  switch (channel) {
    case "pressed":
      return dot(value >= 0.5, value >= 0.5 ? "presionado" : "libre", all);
    case "bumps":
      return `<span title="${attr(all)}">${value} golpes</span>`;
    case "color":
      return swatch(COLOR_RGB[value] ?? "transparent", COLOR_NAMES[value] ?? String(value), all);
    case "reflected_pct":
    case "ambient_pct": {
      // how bright, not which colour (the sensor does not know it in this mode)
      const g = Math.round(clamp(value / 100, 0, 1) * 255);
      return swatch(`rgb(${g},${g},${g})`, `${Math.round(value)} %`, all);
    }
    case "distance_cm":
      return near(value, "cm");
    case "distance_in":
      return near(value * 2.54, "in");
    case "heard":
      return `<span title="${attr(all)}">escuchando</span>`;
    case "angle_deg":
      return compass(value, all);
    case "rate_deg_s":
      return `<span title="${attr(all)}">${Math.round(value)}°/s</span>`;
    case "proximity_pct":
      return bar(1 - clamp(value / 100, 0, 1), `${Math.round(value)} %`, `${all} (0 = tocando, 100 = lejos)`, "near");
    default:
      return `<span title="${attr(all)}">${value}</span>`;
  }
}
