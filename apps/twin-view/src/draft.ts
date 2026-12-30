// A draft twin (CONTRACT §3 `twin.unconfirmed`, reaching the page as `world.look.unconfirmed`): what of its build
// nobody confirmed, in plain Spanish, one line per entry. The page shows a "borrador" chip only when there is one.
import type { MotorMeta, RobotMeta, SensorKind } from "./messages";

const MOTOR: Record<MotorMeta["kind"], string> = {
  large: "motor grande",
  medium: "motor mediano",
  gear: "motorreductor",
};
const SENSOR: Record<SensorKind, string> = {
  touch: "táctil",
  color: "color",
  ultrasonic: "ultrasónico",
  gyro: "giroscopio",
  ir: "infrarrojo",
};
const WHAT: Record<string, string> = {
  left_right: "Qué motor mueve el lado izquierdo",
  front: "Cuál es el frente del robot",
  drive: "Si avanza con ruedas, con orugas o no avanza",
  wheel_diameter: "El diámetro de las ruedas",
  axle_track: "La distancia entre las ruedas",
  footprint: "El tamaño del robot en el suelo",
  places: "Dónde van las partes del robot",
};

/** The entries of `look.unconfirmed` (a list of strings), or [] when absent or not a list. */
export function unconfirmedOf(m: RobotMeta): string[] {
  const u = m.world.look?.unconfirmed;
  return Array.isArray(u) ? u.filter((e): e is string => typeof e === "string") : [];
}

/** What is on the port an entry names: the device whose id ends in it (`B` is ev3.B). */
const on = <V>(devices: Record<string, V>, entry: string): V | undefined =>
  Object.entries(devices).find(([id]) => id.endsWith(`.${entry}`))?.[1];

/** One plain line per unconfirmed entry: the port with what the file says is there, or the measure. */
export function draftLines(m: RobotMeta): string[] {
  return unconfirmedOf(m).map((e) => {
    if (/^[A-D]$/.test(e)) {
      const k = on(m.motors, e);
      return `Puerto ${e}: ${k ? MOTOR[k.kind] : "vacío"}`;
    }
    const s = /^S([1-4])$/.exec(e);
    if (s) {
      const k = on(m.sensors, e);
      return `Puerto ${s[1]}: ${k ? `sensor ${SENSOR[k]}` : "vacío"}`;
    }
    if (e === "places" && m.panel) return "Dónde van el ladrillo, los sensores y el teléfono";
    return WHAT[e] ?? e;
  });
}
