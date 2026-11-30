// A view of the page chosen by its address, read once at load, so a link (or a screenshot tool) opens the scene
// from a given angle:  ?robot=<id>&cam=free|follow|robot|top&az=<deg>&el=<deg>&dist=<cm>&hud=0&stats=1
//   robot  the twin shown when the page opens (absent, or not one of the view's: the first), so several pages,
//          framed side by side, can each show one
//   cam    the camera mode (robot: the robot's own camera; top: straight down, north up); a page that frames
//          this one changes it later with postMessage({cam}), in the same words (or eye, for robot)
//   az     around the robot, from behind it: 0 behind, 90 its left side, 180 in front, 270 its right side
//   el     degrees above the floor; dist: cm from the robot to the camera
//   hud=0  hides the panels, so only the scene shows; stats=1 shows draw calls, triangles and frame time
//   mesh=0 draws every part from boxes and cylinders, never from its real LDraw mesh (to compare the two)
import type * as THREE from "three";

const DEG = Math.PI / 180;

export interface DeepLink {
  /** The twin to show first, or null for the first the view sends. */
  robot: string | null;
  cam: "free" | "follow" | "eye" | "top" | null;
  az: number | null;
  el: number | null;
  dist: number | null;
  hud: boolean;
  stats: boolean;
  /** Draw the parts that have one from their real mesh. */
  meshes: boolean;
}

const num = (q: URLSearchParams, k: string): number | null => {
  const v = q.get(k);
  if (v === null) return null;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`the page address has ${k}=${v}: a number is expected`);
  return n;
};

const CAM_NAMES: Record<string, NonNullable<DeepLink["cam"]>> = {
  free: "free",
  follow: "follow",
  robot: "eye",
  top: "top",
};

/** The camera mode a link or a framing page names (free, follow, robot or top; eye too), else null. */
export function camNamed(v: unknown): DeepLink["cam"] {
  if (v === "eye") return "eye";
  return typeof v === "string" && Object.hasOwn(CAM_NAMES, v) ? CAM_NAMES[v]! : null;
}

export function readDeepLink(search: string): DeepLink {
  const q = new URLSearchParams(search);
  const c = q.get("cam");
  if (c !== null && !Object.hasOwn(CAM_NAMES, c))
    throw new Error(`the page address has cam=${c}: free, follow, robot or top`);
  return {
    robot: q.get("robot") || null,
    cam: c === null ? null : CAM_NAMES[c]!,
    az: num(q, "az"),
    el: num(q, "el"),
    dist: num(q, "dist"),
    hud: q.get("hud") !== "0",
    stats: q.get("stats") === "1",
    meshes: q.get("mesh") !== "0",
  };
}

export const link = readDeepLink(location.search);

/** Puts the camera around `target` (the robot, heading `heading` rad) as the link asks; keeps what it leaves out. */
export function placeCamera(camera: THREE.PerspectiveCamera, target: THREE.Vector3, heading: number): void {
  if (link.az === null && link.el === null && link.dist === null) return;
  const off = camera.position.clone().sub(target);
  const dist = link.dist ?? off.length();
  const el = (link.el ?? Math.asin(off.y / off.length()) / DEG) * DEG;
  // robot frame: behind is heading + 180°, turning toward its left (counter-clockwise from above) as az grows;
  // three.js puts the robot's y at -Z
  const a = heading + Math.PI - (link.az ?? 0) * DEG;
  camera.position.set(
    target.x + Math.cos(a) * Math.cos(el) * dist,
    target.y + Math.sin(el) * dist,
    target.z - Math.sin(a) * Math.cos(el) * dist,
  );
}

/** Applies the camera mode and the panels once the page is up. */
export function applyLink(setCam: (m: NonNullable<DeepLink["cam"]>) => void): void {
  if (link.cam) setCam(link.cam);
  if (!link.hud) document.body.classList.add("no-hud");
  // a page that frames this one (a race showing several twins at once) directs the shots
  window.addEventListener("message", (e) => {
    const cam = camNamed((e.data as { cam?: unknown } | null)?.cam);
    if (cam) setCam(cam);
  });
}

let statsEl: HTMLElement | null = null;
let last = 0,
  frames = 0;
const deltas: number[] = [];
/** Once per frame, after every render of it: shows what the frame cost when the link asks for it. */
export function frameStats(renderer: THREE.WebGLRenderer, now: number): void {
  if (!link.stats) return;
  if (!statsEl) {
    renderer.info.autoReset = false;
    statsEl = document.createElement("div");
    statsEl.style.cssText =
      "position:fixed;right:8px;bottom:8px;z-index:99;font:12px monospace;color:#fff;background:#000a;padding:4px 6px";
    document.body.append(statsEl);
  }
  // the first frames compile shaders and upload textures: they say nothing of the steady cost
  if (last && ++frames > 5) deltas.push(now - last);
  if (deltas.length > 120) deltas.shift();
  last = now;
  const ms = deltas.reduce((a, b) => a + b, 0) / Math.max(1, deltas.length);
  const r = renderer.info.render;
  statsEl.textContent = `${r.calls} calls · ${r.triangles} tris · ${ms.toFixed(1)} ms over ${deltas.length} frames · geo ${renderer.info.memory.geometries} tex ${renderer.info.memory.textures}`;
  renderer.info.reset();
}
