// The soft contact shadow on the floor under a robot's body: the sun's shadow alone leaves a robot floating.
import * as THREE from "three";
import type { WorldShape } from "./messages";
import { P, type Kit } from "./parts";

/** Adds it to the robot, as large as its footprint. */
export function contactShadow(kit: Kit, body: WorldShape["body"]): void {
  const shadowTex = kit.keep(contactShadowTexture());
  const len = body.front_cm + body.back_cm + 5,
    wid = 2 * body.half_width_cm + 5;
  const shadow = new THREE.Mesh(
    kit.keep(new THREE.PlaneGeometry(len, wid)),
    kit.live(
      kit.keep(
        new THREE.MeshBasicMaterial({
          color: 0x000000,
          alphaMap: shadowTex,
          transparent: true,
          opacity: 0.6,
          depthWrite: false,
          polygonOffset: true,
          polygonOffsetFactor: -1,
        }),
      ),
    ),
  );
  shadow.rotation.x = -Math.PI / 2;
  shadow.position.copy(P((body.front_cm - body.back_cm) / 2, 0, 0.02));
  shadow.raycast = () => {}; // the floor under the robot stays the floor for the hand
  shadow.renderOrder = -1;
  kit.group.add(shadow);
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
