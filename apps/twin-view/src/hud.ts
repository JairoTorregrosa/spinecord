// The panels around the 3D scene: the robot's problem chips, its devices (and screen), Claude's MCP calls, and the notes
// the page gives the person (toasts, hints). All copy is the page's own, in Spanish.
import { CallsScroller, isClaudeCall, type ListPort } from "./activity";
import type { Chip } from "./status";
import type {
  CallEnd,
  CallStart,
  MotorMeta,
  MotorState,
  RefusalCode,
  RobotMeta,
  RobotState,
  SensorKind,
  ServerMessage,
} from "./messages";
import { terrainWords } from "./terrain";
import { glance } from "./toolwords";
import { bar, gauge, sensorWidget } from "./widgets";

const $ = <T extends HTMLElement>(id: string): T => {
  const e = document.getElementById(id);
  if (!e) throw new Error(`the page has no #${id}`);
  return e as T;
};
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

/**
 * The terrain chip: the robot fell (it waits for "Restaurar mundo" or a hand), a step too high or a slope too steep
 * stopped it; hidden otherwise and on a flat world.
 */
export function terrainChip(st: RobotState): void {
  const el = document.getElementById("chip-terrain");
  if (!el) return;
  const text = terrainWords(st);
  el.hidden = text === null;
  if (text !== null) el.textContent = text;
}
/** Why the process refused an action of the hand, in the person's words. */
export const REFUSAL: Record<RefusalCode | "offline", string> = {
  does_not_fit: "No cabe ahí: chocaría con una pared o una caja",
  box_on_robot: "La caja caería sobre el robot: ponla en un sitio libre",
  outside: "La caja tiene que quedar dentro de la pista",
  no_such_box: "Esa caja ya no está: otra pestaña la quitó o la movió",
  too_fast: "Demasiadas acciones seguidas: espera un segundo",
  invalid: "La página envió una acción no válida (recárgala)",
  internal: "Error del visor (queda en el registro de spinecord)",
  on_terrain: "Las cajas van en el suelo plano, no sobre una rampa ni una plataforma",
  unstable: "Ahí no se sostiene: quedaría inclinado sobre un borde o sobre una pendiente muy empinada, y se caería",
  offline: "Sin conexión con spinecord: no se hizo nada",
};
/** The distance sensors, by kind: what the cone of the 3D view is called. */
export const CONE: Record<string, string> = { ultrasonic: "Cono ultrasónico", ir: "Cono infrarrojo" };
const KIND: Record<SensorKind, string> = {
  touch: "Táctil",
  color: "Color",
  ultrasonic: "Ultrasónico",
  gyro: "Giroscopio",
  ir: "Infrarrojo",
};
/** What a value means, for the tooltip of a sensor. */
const MEANING: Record<SensorKind, string> = {
  touch: "1 = presionado, 0 = libre",
  color: "luz en %, o el color que ve",
  ultrasonic: "distancia al obstáculo más cercano del cono",
  gyro: "grados desde el último reinicio; positivo = a la izquierda (antihorario)",
  ir: "0 = tocando, 100 = lejos (unos 70 cm); no son centímetros",
};
/** One chip of the top bar; null hides it. */
export function chip(id: string, c: Chip): void {
  const el = $(id);
  el.hidden = c === null;
  if (!c) return;
  const [text, kind] = c;
  if (el.textContent !== text) el.textContent = text;
  el.className = `chip ${kind}`;
}

const MOTOR: Record<MotorMeta["kind"], string> = { large: "Grande", medium: "Mediano", gear: "Motorreductor" };
/** How a device's row begins: the port printed on the robot and what is there, or the device's own name. */
function what(device: string, port: string | null, kind: string, does: string, tags = ""): string {
  if (port === null)
    return `<span class="what"><b>${esc(device.slice(device.indexOf(".") + 1))}</b><span>${does || kind}</span>${tags}</span>`;
  return `<span class="id">${port}</span><span class="what"><b>${kind}</b>${does ? ` · ${does}` : ""}${tags}</span>`;
}
const empty = (port: string | null) =>
  `<div class="port empty"><span class="id">${port ?? ""}</span><span class="what">vacío</span><span></span></div>`;
const row = (port: string | null, inner: string, more = "", title = "") =>
  `<div class="port${port === null ? " named" : ""}${more}"${title && ` title="${esc(title)}"`}>${inner}</div>`;

function motorRow(device: string, m: MotorState, port: string | null, role: string): string {
  if (!m.kind) return empty(port);
  const pct = Math.max(-100, Math.min(100, m.speed_pct));
  const tags =
    (m.blocked ? '<span class="tag bad">bloqueado</span>' : "") +
    (m.coasting ? '<span class="tag warn">por inercia</span>' : "");
  const title = `velocidad ${m.speed_pct} % · giro acumulado (tacómetro) ${m.tacho_deg}°`;
  return row(
    port,
    `${what(device, port, MOTOR[m.kind], role, tags)}<span class="val">${gauge(pct, title)}<span class="dim tacho" title="${title}">${Math.round(m.tacho_deg)}°</span></span>`,
    m.blocked ? " blocked" : "",
  );
}

/** How fast the wheels carry the robot now, cm/s, forward positive; null without a drive. */
export function speedCmS(m: RobotMeta, s: RobotState): number | null {
  const d = m.drivetrain;
  if (!d) return null;
  const deg_s = (id: string) => (s.motors[id]!.speed_pct / 100) * m.motors[id]!.max_deg_s;
  return (((deg_s(d.left) + deg_s(d.right)) / 2) * d.forward_sign * Math.PI * d.wheel_diameter_cm) / 360;
}

/** The state of the robot in focus among those of a message, never another robot's. */
export const stateOf = (states: readonly RobotState[], focus: string | undefined): RobotState | null =>
  states.find((s) => s.id === focus) ?? null;
/** Only the controls this robot has: a screen and buttons with a panel, and its speed once a state says it. */
export function showControls(r: RobotMeta | null): void {
  $("lcd").hidden = $("pad").hidden = !r?.panel;
  $("speed").hidden = true;
}

/** The robot's panel. `port`: what is printed by the port a device is on; `role`: what a motor does on this robot. */
export function ports(
  m: RobotMeta,
  s: RobotState,
  port: (device: string) => string | null,
  role: (device: string) => string,
): void {
  setHtml(
    "motors",
    Object.entries(s.motors)
      .map(([id, x]) => motorRow(id, x, port(id), x.kind ? role(id) : ""))
      .join(""),
  );
  setHtml(
    "sensors",
    Object.entries(s.sensors)
      .map(([id, x]) => {
        const p = port(id);
        if (!x.kind) return empty(p);
        const inner = `${what(id, p, KIND[x.kind], "")}<span class="val">${sensorWidget(x)}</span>`;
        return row(p, inner, "", MEANING[x.kind]);
      })
      .join(""),
  );
  $("motors-title").hidden = Object.keys(s.motors).length === 0;
  $("sensors-title").hidden = Object.keys(s.sensors).length === 0;
  const { battery, panel } = s;
  const low = battery?.pct !== undefined && battery.pct < 20;
  const volts = battery && `${battery.v.toFixed(2)} V`;
  setHtml(
    "battery",
    battery?.pct === undefined
      ? (volts ?? "")
      : bar(
          battery.pct / 100,
          `${Math.round(battery.pct)} %`,
          `batería ${volts} · ${battery.pct} %`,
          low ? "low" : "bat",
        ),
  );
  $("battery").classList.toggle("bad", low);
  const speed = panel ? null : speedCmS(m, s); // a robot with a screen has its panel full
  $("speed").hidden = speed === null;
  if (speed !== null) $("speed-now").textContent = `${(Math.round(speed * 10) / 10 + 0).toFixed(1)} cm/s`;
  if (!panel) return;
  const blank = panel.lcd.every((l) => l.trim() === "");
  const lcd = blank ? "pantalla en blanco" : panel.lcd.slice(0, 10).join("\n");
  const el = $("lcd");
  if (el.textContent !== lcd) el.textContent = lcd;
  el.classList.toggle("blank", blank);
  for (const b of document.querySelectorAll<HTMLButtonElement>("#pad button"))
    b.classList.toggle("down", panel.buttons.includes(Number(b.dataset.btn)));
}
/** innerHTML only when it changed: a panel rebuilt ten times a second loses the hover and the text selection. */
function setHtml(id: string, html: string): void {
  const el = $(id);
  if (el.dataset.html !== html) {
    el.innerHTML = html;
    el.dataset.html = html;
  }
}

const LED_CSS = ["#222", "#27e063", "#ff3b2f", "#ffa126"];
const LED_NAMES = ["apagado", "verde", "rojo", "naranja"];
/** The LED of the button pad, animated like the brick's (flashing 4-6, pulsing 7-9). */
const still = matchMedia("(prefers-reduced-motion: reduce)");
export function led(pattern: number, timeS: number): void {
  const el = $("led");
  const colour = pattern === 0 ? 0 : ((pattern - 1) % 3) + 1;
  // reduced motion: the colour, steady, with the pattern named in the title
  const level =
    pattern === 0
      ? 0
      : pattern <= 3 || still.matches
        ? 1
        : pattern <= 6
          ? (timeS * 2) % 1 < 0.5
            ? 1
            : 0
          : 0.3 + 0.7 * (0.5 + 0.5 * Math.sin(timeS * Math.PI * 2));
  const c = level > 0.1 ? LED_CSS[colour]! : "#222";
  el.style.background = c;
  el.style.boxShadow = level > 0.1 && colour ? `0 0 ${6 + 8 * level}px ${LED_CSS[colour]}` : "none";
  el.style.opacity = String(0.4 + 0.6 * level);
  const title = `LED: ${LED_NAMES[colour]}${pattern > 3 ? (pattern <= 6 ? ", parpadea" : ", pulsa") : ""}`;
  if (el.title !== title) el.title = title;
}

// ---------------------------------------------------------------- calls
const rows = new Map<number, { li: HTMLLIElement; at: number; running: boolean }>();
const secs = (ms: number) => (ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`);

/** The list on the page, as the scroller of src/activity.ts sees it. */
function listPort(list: HTMLOListElement): ListPort<HTMLLIElement> {
  return {
    get top() {
      return list.scrollTop;
    },
    set top(v: number) {
      list.scrollTop = v;
    },
    rows: () => [...list.children] as HTMLLIElement[],
    relTop: (li) => li.getBoundingClientRect().top - list.getBoundingClientRect().top,
    height: (li) => li.getBoundingClientRect().height,
    drop(li) {
      for (const [k, v] of rows) if (v.li === li) rows.delete(k);
      li.remove();
    },
  };
}
let scroller: CallsScroller<HTMLLIElement> | null = null;
/** Whether the list follows the newest call, whose each scroll is, and the row the person reads (src/activity.ts). */
const scroll = () => (scroller ??= new CallsScroller(listPort($<HTMLOListElement>("calls")), () => performance.now()));

/**
 * One call of Claude's begins or ends; any other message is not the panel's (src/activity.ts). The list follows the
 * newest; while the person reads older calls it keeps their place.
 */
export function call(m: ServerMessage): void {
  if (!isClaudeCall(m)) return;
  const list = $<HTMLOListElement>("calls");
  $("calls-hint").hidden = true;
  scroll().change(() => draw(list, m));
  showUnseen();
}
/** Draws one call in the list; true when it is a new row on top. */
function draw(list: HTMLOListElement, m: CallStart | CallEnd): boolean {
  let row = rows.get(m.n);
  let added = false;
  if (!row) {
    const li = document.createElement("li");
    li.tabIndex = 0;
    li.innerHTML = `<span class="st" aria-hidden="true"></span><span class="tool"></span><span class="ms"></span><span class="args"></span><span class="sum" hidden></span>`;
    li.dataset.tool = m.tool;
    li.dataset.glance = glance(m.tool, m.t === "call_start" ? m.args : null);
    li.addEventListener("click", () => li.classList.toggle("open"));
    li.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        li.classList.toggle("open");
      }
    });
    row = { li, at: m.at, running: true };
    rows.set(m.n, row);
    list.prepend(li);
    added = true;
  }
  const li = row.li;
  const q = (sel: string) => li.querySelector<HTMLElement>(sel)!;
  const time = new Date(m.at).toLocaleTimeString("es", { hour12: false });
  if (m.t === "call_start") {
    row.at = m.at;
    row.running = true;
    li.className = "run";
    q(".tool").innerHTML = `${li.dataset.glance}<span class="badge run">en curso</span>`;
    q(".args").textContent = m.args === "{}" ? "sin argumentos" : m.args;
    q(".ms").textContent = secs(Date.now() - m.at);
    li.title = `empezó a las ${time}`;
  } else {
    row.running = false;
    const reason = /\breason=(\w+)/.exec(m.summary)?.[1];
    const odd = m.ok && reason !== undefined && reason !== "completed" && reason !== "condition_met";
    li.className = `${m.ok ? (odd ? "warn" : "ok") : "err"}${li.classList.contains("open") ? " open" : ""}`;
    const badge = !m.ok
      ? `<span class="badge err">error · ${esc(m.code ?? "?")}</span>`
      : odd
        ? `<span class="badge warn">${esc(REASON[reason!] ?? reason!)}</span>`
        : "";
    q(".tool").innerHTML = `${li.dataset.glance ?? glance(m.tool, null)}${badge}`;
    q(".ms").textContent = secs(m.ms);
    const sum = q(".sum");
    sum.hidden = false;
    sum.textContent = m.summary;
    li.title = `terminó a las ${time} · clic para ver todo`;
  }
  return added;
}

const REASON: Record<string, string> = {
  stalled: "se atascó",
  timeout: "se acabó el tiempo",
  clamped: "recortado",
  preempted: "interrumpido",
};

function showUnseen(): void {
  const b = $<HTMLButtonElement>("calls-new");
  const n = scroll().follow.unseen;
  b.hidden = n === 0;
  b.textContent = `↑ ${n} ${n === 1 ? "nueva" : "nuevas"}`;
}
/**
 * Wires the list: a scroll the page did not make is the person's and starts reading, or keeps it while they scroll
 * or drag on it; back at the top it follows again. Folding the panel ends reading; it opens on the newest call.
 */
export function callsInit(): void {
  const list = $<HTMLOListElement>("calls");
  const s = scroll();
  const on = (el: EventTarget, evs: string[], f: () => void) => {
    for (const ev of evs) el.addEventListener(ev, f, { passive: true });
  };
  on(list, ["wheel", "pointerdown", "touchstart", "keydown"], () => s.input("start"));
  // a pointer or a finger held on the list and moving: the person is still at it, however long the drag
  on(list, ["pointermove", "touchmove"], () => s.input("move"));
  on(globalThis, ["pointerup", "pointercancel", "touchend", "touchcancel"], () => s.input("end"));
  list.addEventListener("scroll", () => {
    s.scrolled();
    showUnseen();
  });
  $("calls-new").addEventListener("click", () => {
    const top = s.toNewest();
    showUnseen();
    const smooth = !matchMedia("(prefers-reduced-motion: reduce)").matches;
    list.scrollTo({ top, behavior: smooth ? "smooth" : "auto" });
  });
  // the fold, however it comes (a click, a key, the page's start): seen before the next paint, so the list never
  // shows its old place on opening (a hidden list keeps no scroll the page sets)
  const panel = $("callpanel");
  let folded = panel.classList.contains("folded");
  new MutationObserver(() => {
    if (panel.classList.contains("folded") === folded) return;
    folded = !folded;
    s.folded(folded);
    showUnseen();
  }).observe(panel, { attributes: true, attributeFilter: ["class"] });
}

/** Ten times a second: the time the running calls have taken so far, the call in the top bar, and the return to
 * the newest call once the person has left the list alone. */
export function callsTick(): void {
  if (scroll().tick()) showUnseen();
  let newest: { tool: string; ms: number } | null = null;
  for (const [, r] of rows)
    if (r.running) {
      const ms = Date.now() - r.at;
      r.li.querySelector<HTMLElement>(".ms")!.textContent = secs(ms);
      const tool = r.li.dataset.tool ?? "";
      newest = { tool, ms };
    }
  const el = $("chip-call");
  el.hidden = newest === null;
  if (newest) el.textContent = `▶ ${newest.tool} · ${secs(newest.ms)}`;
}

export function callsReset(): void {
  rows.clear();
  scroll().reset();
  $("calls").innerHTML = "";
  $("calls-hint").hidden = false;
  showUnseen();
}

// ---------------------------------------------------------------- notes to the person
let toastTimer: ReturnType<typeof setTimeout> | null = null;
/** A note at the bottom of the scene: an error (red) unless `kind` says it is information. */
export function toast(text: string, kind: "error" | "info" = "error"): void {
  place(text, kind, null);
}
/** A note where the hand let go: next to the pointer of `at`. */
export function toastAt(text: string, at: { clientX: number; clientY: number }): void {
  place(text, "error", at);
}
function place(text: string, kind: "error" | "info", at: { clientX: number; clientY: number } | null): void {
  const el = $("toast");
  el.textContent = text;
  el.className = `toast ${kind}${at ? " at" : ""}`;
  el.style.left = at ? `${Math.min(innerWidth - 160, Math.max(160, at.clientX))}px` : "";
  el.style.top = at ? `${Math.max(70, at.clientY - 18)}px` : "";
  el.hidden = false;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.hidden = true), Math.max(kind === "info" ? 3500 : 5000, text.length * 60));
}

let hintFade: ReturnType<typeof setTimeout> | null = null;
/** A short hint at the top of the scene; it fades after the person's next touch of the page. */
export function hint(text: string): void {
  const el = $("hint");
  if (hintFade) clearTimeout(hintFade);
  el.textContent = text;
  el.classList.remove("fade");
  el.hidden = text === "";
  if (el.hidden) return;
  const fade = () => {
    removeEventListener("pointerdown", fade, true);
    removeEventListener("keydown", fade, true);
    hintFade = setTimeout(() => {
      el.classList.add("fade");
      hintFade = setTimeout(() => (el.hidden = true), 600);
    }, 1500);
  };
  // the hint that the press itself brought (a mode button) waits for the press after it
  setTimeout(() => {
    addEventListener("pointerdown", fade, { capture: true, once: true });
    addEventListener("keydown", fade, { capture: true, once: true });
  }, 0);
}
