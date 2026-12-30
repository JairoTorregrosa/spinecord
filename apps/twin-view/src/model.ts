// The 3D body of a twin, composed from a catalogue of parts placed by data: the drive from the profile's
// drivetrain (drive.ts), the brick (brick.ts) on a frame of beams, every other motor and every sensor on its own
// port (devices.ts) with its cable to that port, what the look adds (accessories.ts). Where each goes comes from
// the world's `extensions.view` (look.ts) or a default mount that keeps clear of what is placed (layout.ts).
// Every moving part follows the twin's state: tread links and sprockets or wheels from the drive motors' tachos,
// every motor's hub from its tacho, the touch plunger, the colour sensor's light, the ultrasonic eye, the
// brick's LED, buttons and screen.
//
// Robot frame: x ahead, y to the left, z up. three.js inside the robot group: X ahead, Y up, Z to the right.
import * as THREE from "three";
import { buildAccessories } from "./accessories";
import { brickDims, buildBrick } from "./brick";
import { BEAM, MODULE } from "./dims";
import { buildDevices, cableTo, type BrickMount } from "./devices";
import { buildDrive } from "./drive";
import { Occupancy } from "./layout";
import { loadReal } from "./meshes";
import { lookOf, type Look } from "./look";
import type { RobotBody, RobotModel } from "./bodies";
import { contactShadow, footprintPatch } from "./contact-shadow";
import { byPort, ev3Meta, portOf, type Ev3Meta } from "./ev3-ports";
import { boxOf, disposeKit, makeKit, mergeKit, orient, P, pointOf } from "./parts";

const v3 = (x: number, y: number, z: number) => new THREE.Vector3(x, y, z);

/** What a motor that does not drive moves, as the look builds it. */
const MOVES: Record<Look["motors"][number]["attachment"], string> = {
  axle: "eje",
  arm: "brazo",
  lift: "elevador",
  turntable: "plataforma",
  gripper: "pinza",
};
/** What each motor port does on this robot ("oruga izq."). */
function rolesOf(meta: Ev3Meta, look: Look): Record<string, string> {
  const roles: Record<string, string> = Object.fromEntries(look.motors.map((m) => [m.port, MOVES[m.attachment]]));
  // the drive motors say what they turn, as the build has it: tracks, wheels, or nothing (a build without a drive)
  const turns = look.drive === "tracks" ? "oruga" : look.drive === "wheels" ? "rueda" : null;
  if (meta.drivetrain && turns) {
    roles[meta.drivetrain.left] = `${turns} izq.`;
    roles[meta.drivetrain.right] = `${turns} der.`;
  }
  return roles;
}

/** An EV3 as its look assembles it. */
export const ev3Body: RobotBody = {
  words: {
    kind: "EV3",
    panel: "Ladrillo EV3",
    camera: "📱 Cámara del robot",
    sound: "tonos del ladrillo y voz del altavoz simulado",
  },
  port: portOf,
  build(robot) {
    const meta = ev3Meta(robot),
      look = lookOf(meta);
    return buildRobot(meta, look);
  },
};

function buildRobot(meta: Ev3Meta, look: Look): RobotModel {
  const group = new THREE.Group();
  group.name = `robot ${meta.id}`;
  const kit = makeKit(group);
  const { mats } = kit;
  const body = meta.world.body;
  const occ = new Occupancy();

  const drive = buildDrive(kit, meta, look);
  for (const b of drive.boxes) occ.add(b);

  // ---------------------------------------------------------------- the brick, on a frame of beams
  // flat: its screen up, the screen's top edge (ports A-D) to the front or the back; standing: upright, ports
  // A-D at the top or the bottom, the screen facing the front or the back
  const lb = look.brick;
  const towards = lb.screen === "front" ? 1 : -1;
  const q =
    lb.pose === "flat"
      ? orient(v3(towards, 0, 0), v3(0, 0, 1))
      : orient(v3(0, 0, lb.motorPorts === "up" ? 1 : -1), v3(towards, 0, 0));
  const bd = brickDims(lb.battery);
  const lmin = v3(...bd.min),
    lmax = v3(...bd.max);
  const at0 = boxOf(lmin, lmax, q, v3(0, 0, 0));
  const bx = lb.x ?? (body.front_cm - body.back_cm) / 2 - 1;
  // lying flat, it sits on two beams across its bottom pinned into its bottom holes (one module thick); standing,
  // it is held two modules over the frame by beams through its side holes, so the cables leave its lower end
  const bz = lb.z ?? drive.top + (lb.pose === "flat" ? BEAM.along : BEAM.along + 2 * MODULE);
  const origin = v3(bx - (at0.min.x + at0.max.x) / 2, lb.y - (at0.min.y + at0.max.y) / 2, bz - at0.min.z);
  const brick = buildBrick(kit, lb.battery);
  brick.group.position.copy(P(origin.x, origin.y, origin.z));
  brick.group.quaternion.copy(q);
  group.add(brick.group);
  const box = boxOf(lmin, lmax, q, origin);
  const frameZ = box.min.z;
  // the frame under it: across the robot, wide enough to rest on the drive's motors, at the brick's bottom holes
  // (the map's holes with a vertical axis, a module either side of the middle), holes up
  const reach = Math.max(box.max.y - lb.y, ...drive.motors.map((mo) => Math.max(mo.box.max.y, -mo.box.min.y)));
  const across = Math.max(3, 2 * Math.round(reach / MODULE) + 1);
  const bottomHoles =
    lb.pose === "flat" ? [...new Set(bd.holes.filter((h) => h.axis[2] > 0.9).map((h) => h.at[0]))] : [];
  // the frame's top: the brick's bottom when it lies on it, else a module over the drive
  const frameTop = lb.pose === "flat" ? frameZ : drive.top + BEAM.along;
  const posts = drive.motors.map((mo) => (mo.box.min.y + mo.box.max.y) / 2);
  for (const hx of bottomHoles.length ? bottomHoles : [lmin.x + MODULE, lmax.x - MODULE]) {
    const c = pointOf(v3(hx, 0, 0), q, origin);
    // a brick placed higher than the drive stands on upright beams from the drive's motors to the frame
    const gap = frameTop - BEAM.along - drive.top;
    if (gap > 0.2)
      for (const y of posts.length ? posts : [box.max.y - MODULE, box.min.y + MODULE]) {
        const n = Math.max(2, Math.round(gap / MODULE) + 1);
        kit.beam(n, c.x, y, drive.top + gap / 2, mats.dark).rotation.z = Math.PI / 2;
      }
    const beam = kit.beam(across, c.x, lb.y, frameTop - BEAM.along / 2, mats.dark);
    // its length across the robot (three.js Z), its holes up (three.js Y)
    beam.quaternion.setFromRotationMatrix(new THREE.Matrix4().makeBasis(v3(0, 0, 1), v3(1, 0, 0), v3(0, 1, 0)));
  }
  if (lb.pose === "standing") {
    // two upright beams either side, from the frame up through the brick's side holes
    const sideHoles = bd.holes.filter((h) => h.axis[1] > 0.9);
    const top = Math.max(...sideHoles.map((h) => pointOf(v3(...h.at), q, origin).z));
    const hx = pointOf(v3(...sideHoles[0]!.at), q, origin).x;
    const n = Math.max(3, Math.round((top - frameTop) / MODULE) + 1);
    for (const y of [box.max.y + BEAM.along / 2, box.min.y - BEAM.along / 2])
      kit.beam(n, hx, y, top - ((n - 1) * MODULE) / 2, mats.dark).rotation.z = Math.PI / 2;
  }
  occ.add(box.clone().expandByPoint(v3(box.min.x, box.min.y, frameZ - BEAM.along)));
  // nothing is mounted over the screen and the buttons (in front of them when the brick stands): a person needs them
  occ.add(boxOf(v3(bd.at.buttons![0] - 2, lmin.y, lmax.z), v3(lmax.x, lmax.y, lmax.z + 3), q, origin), false);

  const mount: BrickMount = {
    port(p) {
      const local = brick.portAt(p);
      return {
        at: pointOf(local, q, origin),
        out: pointOf(v3(Math.sign(local.x), 0, 0), q, v3(0, 0, 0)),
      };
    },
    box,
    driveTop: drive.top,
    // the top of the end away from the screen, where the print is: free to mount on
    printTop: pointOf(v3(lmin.x + 2.2, 0, lmax.z), q, origin),
  };
  for (const mo of drive.motors) cableTo(kit, mount, mo.socket.at, mo.socket.dir, mo.port);

  const acc = buildAccessories(kit, meta, look, mount);
  for (const b of acc.boxes) occ.add(b);
  const devices = buildDevices(kit, meta, look, mount, occ);

  contactShadow(kit, [footprintPatch(body)]);

  mergeKit(kit);
  // the real meshes come after: the robot is drawn now from its procedural parts, each replaced as its mesh arrives
  let alive = true;
  void loadReal(kit, () => alive);

  const roles = rolesOf(meta, look);
  return {
    group,
    eye: acc.eye,
    // from the front when a phone looks ahead, where its face reads
    azimuth: look.phone && Math.cos((look.phone.yaw * Math.PI) / 180) > 0.5 ? -135 : -32,
    role: (device) => roles[portOf(device)] ?? "",
    height: Math.max(acc.height, devices.height, box.max.z + 1),
    update(s, turned, timeS) {
      const tachos = byPort(turned);
      drive.update(tachos);
      brick.update(s, timeS);
      acc.update(s, timeS);
      devices.update(s, timeS, tachos);
    },
    dispose() {
      alive = false;
      group.traverse((o) => (o as THREE.InstancedMesh).isInstancedMesh && (o as THREE.InstancedMesh).dispose());
      disposeKit(kit);
    },
  };
}
