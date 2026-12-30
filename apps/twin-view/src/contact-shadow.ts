// The soft contact shadow on the floor under a robot's body: the sun's shadow alone leaves a robot floating.
import * as THREE from "three";
import type { WorldShape } from "./messages";
import { P, type Kit } from "./parts";

/** A patch of it, robot frame, cm: its middle, how long (ahead) and how wide it is, how dark. */
export interface Patch {
  x: number;
  y: number;
  long: number;
  wide: number;
  dark: number;
}
/** The patch under a whole footprint. */
export const footprintPatch = (b: WorldShape["body"]): Patch => ({
  x: (b.front_cm - b.back_cm) / 2,
  y: 0,
  long: b.front_cm + b.back_cm + 5,
  wide: 2 * b.half_width_cm + 5,
  dark: 0.6,
});

export function contactShadow(kit: Kit, patches: Patch[]): void {
  const alphaMap = kit.keep(contactShadowTexture());
  patches.forEach((p, i) => {
    const shadow = new THREE.Mesh(
      kit.keep(new THREE.PlaneGeometry(p.long, p.wide)),
      kit.live(
        kit.keep(
          new THREE.MeshBasicMaterial({
            color: 0x000000,
            alphaMap,
            transparent: true,
            opacity: p.dark,
            depthWrite: false,
            polygonOffset: true,
            polygonOffsetFactor: -1 - i,
          }),
        ),
      ),
    );
    shadow.rotation.x = -Math.PI / 2;
    shadow.position.copy(P(p.x, p.y, 0.02));
    shadow.raycast = () => {}; // the floor under the robot stays the floor for the hand
    shadow.renderOrder = -1;
    kit.group.add(shadow);
  });
}

/** A soft dark rounded rectangle on a transparent field (as an alpha map: white is shadow). */
function contactShadowTexture(): THREE.CanvasTexture {
  const c = document.createElement("canvas");
  c.width = 256;
  c.height = 192;
  const g = c.getContext("2d")!;
  g.fillStyle = "#000";
  g.fillRect(0, 0, c.width, c.height);
  g.filter = "blur(14px)";
  g.fillStyle = "#fff";
  g.beginPath();
  g.roundRect(34, 30, 188, 132, 26);
  g.fill();
  g.filter = "blur(4px)";
  g.fillStyle = "#ddd";
  g.beginPath();
  g.roundRect(52, 44, 152, 104, 16);
  g.fill();
  return new THREE.CanvasTexture(c);
}
