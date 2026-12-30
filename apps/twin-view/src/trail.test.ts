import { describe, expect, test } from "bun:test";
import { AUX, JOIN_CM, KIND, STEP_CM, TURN_STEP, TrailFeed, TrailPath, driveLimits, teleported } from "./trail";

/** A robot of two drive motors that turn at most `max_deg_s`. */
const driven = (wheel_diameter_cm: number, axle_track_cm: number, max_deg_s: number) => ({
  drivetrain: { left: "x.l", right: "x.r", wheel_diameter_cm, axle_track_cm, forward_sign: 1 as const },
  motors: { "x.l": { kind: "large" as const, max_deg_s }, "x.r": { kind: "large" as const, max_deg_s } },
});

const DEG = Math.PI / 180;
const kindAt = (p: TrailPath, k: number) => p.aux[AUX * 2 * k + 2];
const progAt = (p: TrailPath, k: number) => p.aux[AUX * 2 * k + 3]!;
/** Quad k's six indices (newest first in the buffer). */
const quad = (p: TrailPath, k: number) => [...p.index.subarray((p.max - 1 - k) * 6, (p.max - k) * 6)];
const isGap = (p: TrailPath, k: number) => new Set(quad(p, k)).size === 1;

describe("which poses become points", () => {
  test("jitter under STEP_CM is skipped; a step adds one point", () => {
    const p = new TrailPath(100, 0.15, 1.4);
    expect(p.add(0, 0, 0)).toBe(true);
    for (let i = 0; i < 20; i++) expect(p.add(0.3 * Math.sin(i), 0.2 * Math.cos(i), 0.01 * Math.sin(i))).toBe(false);
    expect(p.count).toBe(1);
    expect(p.add(STEP_CM, 0, 0)).toBe(true);
    expect(p.count).toBe(2);
    expect(p.drawCount).toBe(6);
  });

  test("a turn in place leaves a fan of points on one spot, every TURN_STEP", () => {
    const p = new TrailPath(100, 0.15, 1.4);
    p.add(10, 10, 0);
    for (let a = 0; a <= 90; a += 1) p.add(10, 10, a * DEG);
    // 90° sampled every 1°: a point every TURN_STEP (5°) or the next degree past it
    expect(p.count).toBeGreaterThanOrEqual(1 + Math.floor(90 / 6));
    expect(p.count).toBeLessThanOrEqual(1 + Math.round((90 * DEG) / TURN_STEP));
    for (let k = 1; k < p.count; k++) expect(kindAt(p, k)).toBe(KIND.pivot);
    // all at the centre, the edges swept round it: the wedge is drawn, not nothing
    expect(p.pos[3 * 2 * (p.count - 1)]).toBe(10);
    expect(isGap(p, p.count - 1)).toBe(false);
    // a pivot moves the fade on by its sweep at the band's edge
    expect(progAt(p, p.count - 1)).toBeGreaterThan(80 * DEG * 1.4);
    expect(progAt(p, p.count - 1)).toBeLessThanOrEqual(90 * DEG * 1.4 + 1e-5);
  });

  test("forward and reverse are told by the heading, and a piece's first point takes its first move's kind", () => {
    const p = new TrailPath(100, 0.15, 1.4);
    p.add(0, 0, 90 * DEG);
    p.add(0, 2, 90 * DEG); // along the heading
    expect(kindAt(p, 1)).toBe(KIND.forward);
    expect(kindAt(p, 0)).toBe(KIND.forward);
    p.add(0, 0.5, 90 * DEG); // backing up
    expect(kindAt(p, 2)).toBe(KIND.reverse);
    p.break();
    p.add(50, 50, 0);
    p.add(48, 50, 0); // a new piece that starts in reverse
    expect(kindAt(p, 3)).toBe(KIND.reverse);
    expect(kindAt(p, 4)).toBe(KIND.reverse);
  });

  test("distance for chevrons counts only driving; progress for the fade counts pivots too", () => {
    const p = new TrailPath(100, 0.15, 1.4);
    p.add(0, 0, 0);
    p.add(5, 0, 0);
    p.add(5, 0, 30 * DEG);
    expect(p.aux[AUX * 2 * 2 + 1]).toBe(5);
    expect(progAt(p, 2)).toBeGreaterThan(5);
    expect(p.head).toBeCloseTo(progAt(p, 2), 5);
  });

  test("the band lies across the heading: left edge +1, right edge -1, the left normal in scene coordinates", () => {
    const p = new TrailPath(100, 0.15, 1.4);
    p.add(3, 4, 0); // heading +x: left is +y, scene -z
    expect([...p.pos.subarray(0, 6)]).toEqual([3, 0.15, -4, 3, 0.15, -4].map((v) => Math.fround(v)));
    expect(p.nrm[0]).toBeCloseTo(0);
    expect(p.nrm[1]).toBe(0); // flat: no rise to the left
    expect(p.nrm[2]).toBeCloseTo(-1);
    expect(p.aux[0]).toBe(1);
    expect(p.aux[AUX]).toBe(-1);
  });

  test("on a cross slope each edge of the band lies on the surface, not at the centre's height", () => {
    const p = new TrailPath(100, 0.15, 1.4);
    p.ground = (_x, y) => 0.25 * y; // rises north
    p.add(10, 20, 0); // heading east: the left edge is uphill
    const at = (side: number) => {
      // the shader's edge: position + nrm * side * half width
      const hw = 1.4;
      return [p.pos[0]! + p.nrm[0]! * side * hw, p.pos[1]! + p.nrm[1]! * side * hw, p.pos[2]! + p.nrm[2]! * side * hw];
    };
    for (const side of [1, -1]) {
      const [x, h, z] = at(side);
      expect(h).toBeCloseTo(0.15 + 0.25 * -z!, 5);
      expect(x).toBeCloseTo(10, 5);
    }
  });
});

describe("where the path breaks", () => {
  test("after break() the next point starts a piece: its quad is empty, the ones after it are drawn", () => {
    const p = new TrailPath(100, 0.15, 1.4);
    p.add(0, 0, 0);
    p.add(2, 0, 0);
    p.break();
    p.add(80, 40, 0);
    p.add(82, 40, 0);
    expect(isGap(p, 1)).toBe(false);
    expect(isGap(p, 2)).toBe(true);
    expect(isGap(p, 3)).toBe(false);
    expect(quad(p, 3)).toEqual([4, 5, 6, 5, 7, 6]);
  });

  test("clear() empties it", () => {
    const p = new TrailPath(100, 0.15, 1.4);
    p.add(0, 0, 0);
    p.add(5, 0, 0);
    p.clear();
    expect(p.count).toBe(0);
    expect(p.drawCount).toBe(0);
    expect(p.head).toBe(0);
    p.add(9, 9, 0);
    expect(p.count).toBe(1);
  });

  const lim = driveLimits(driven(5.6, 12, 1020));
  test("the drive's limits come from its motors' top speed", () => {
    expect(lim.cm_s).toBeCloseTo((1020 / 360) * Math.PI * 5.6, 6);
    expect(lim.rad_s).toBeCloseTo((2 * lim.cm_s) / 12, 6);
    expect(driveLimits(driven(5.6, 12, 510)).cm_s).toBeCloseTo(lim.cm_s / 2, 6);
    expect(driveLimits({ drivetrain: null, motors: {} })).toEqual({ cm_s: 0, rad_s: 0 });
  });

  test("driving at full speed is a drive; a carry across the room, or time going back, is not", () => {
    const a = { x: 50, y: 50, th: 0, t_ms: 1000 };
    // one state later (33 ms) at full speed, and spinning in place at full speed
    expect(teleported(a, { x: 50 + lim.cm_s * 0.033, y: 50, th: 0, t_ms: 1033 }, lim)).toBe(false);
    expect(teleported(a, { x: 50, y: 50, th: lim.rad_s * 0.033, t_ms: 1033 }, lim)).toBe(false);
    // a person sets it down 40 cm away, or turns it round in one frame
    expect(teleported(a, { x: 90, y: 50, th: 0, t_ms: 1033 }, lim)).toBe(true);
    expect(teleported(a, { x: 50, y: 50, th: Math.PI, t_ms: 1033 }, lim)).toBe(true);
    // a heading that wraps past ±180° is a small turn
    expect(teleported({ ...a, th: 179 * DEG }, { ...a, th: -179 * DEG, t_ms: 1033 }, lim)).toBe(false);
    // the world started again
    expect(teleported(a, { x: 50, y: 50, th: 0, t_ms: 0 }, lim)).toBe(true);
    // a robot with no drive cannot move itself
    expect(teleported(a, { x: 55, y: 50, th: 0, t_ms: 2000 }, driveLimits({ drivetrain: null, motors: {} }))).toBe(
      true,
    );
  });
});

describe("bounded memory", () => {
  test("when full the oldest half goes; the newest quads stay drawn and a kept gap stays a gap", () => {
    const max = 20;
    const p = new TrailPath(max, 0.15, 1.4);
    for (let i = 0; i < max; i++) {
      if (i === 15) p.break();
      p.add(i * 2, 0, 0);
    }
    expect(p.count).toBe(max);
    expect(p.takeDirty()).toBe(true);
    p.add(max * 2, 0, 0); // full: compacts to max/2, then adds
    expect(p.count).toBe(max / 2 + 1);
    expect(p.pos[0]).toBe(2 * (max / 2)); // the oldest kept point is the 11th
    expect(p.pos[3 * 2 * (p.count - 1)]).toBe(max * 2);
    expect(isGap(p, 5)).toBe(true); // the break at point 15 is point 5 now
    expect(isGap(p, 6)).toBe(false);
    expect(p.drawStart).toBe((max - p.count) * 6);
    expect(p.drawCount).toBe((p.count - 1) * 6);
    expect(p.takeDirty()).toBe(true);
    expect([p.dirtyLo, p.dirtyHi]).toEqual([0, max]);
    // the buffers never grow
    expect(p.pos.length).toBe(2 * max * 3);
    for (let i = 0; i < 500; i++) p.add(100 + i * 2, 0, 0);
    expect(p.count).toBeLessThanOrEqual(max);
    expect(p.pos.length).toBe(2 * max * 3);
  });

  test("only what changed is marked for upload", () => {
    const p = new TrailPath(50, 0.15, 1.4);
    p.add(0, 0, 0);
    p.add(2, 0, 0);
    p.takeDirty();
    expect(p.takeDirty()).toBe(false);
    p.add(4, 0, 0);
    expect(p.takeDirty()).toBe(true);
    expect([p.dirtyLo, p.dirtyHi]).toEqual([2, 3]);
  });
});

describe("fed from the robot's states", () => {
  // the orugas' drive: 5.6 cm wheels on a 12 cm track
  const lim = driveLimits(driven(5.6, 12, 1020));
  const feed = () => {
    const p = new TrailPath(2000, 0.15, 1.4);
    const f = new TrailFeed(p);
    f.reset(lim);
    return { p, f };
  };
  const centre = (p: TrailPath, k: number) => [p.pos[3 * 2 * k]!, -p.pos[3 * 2 * k + 2]!];

  test("states alone, with no frame drawn between them, make an arc that stays on its circle", () => {
    const { p, f } = feed();
    // a 180° arc of 20 cm radius round (50, 50) at 20 cm/s, one state every 33 ms
    const r = 20,
      w = 20 / r;
    let fed = "";
    for (let t = 0; t * w <= Math.PI * 1000; t += 33) {
      const a = (t * w) / 1000;
      fed = f.state(50 + r * Math.sin(a), 50 - r * Math.cos(a), a, t);
    }
    expect(fed).toBe("drawn");
    expect(p.count).toBeGreaterThan((Math.PI * r) / 1.5); // a point every 1 to 1.5 cm of the 63 cm arc
    for (let k = 0; k < p.count; k++) {
      const [x, y] = centre(p, k);
      expect(Math.hypot(x! - 50, y! - 50)).toBeCloseTo(r, 0);
    }
    for (let k = 1; k < p.count; k++) expect(isGap(p, k)).toBe(false);
  });

  test("states far apart in time are cut into points: no straight band across the arc", () => {
    const { p, f } = feed();
    // the same arc, the page told only every 300 ms (each step under JOIN_CM)
    const r = 20;
    for (let t = 0; t <= 3000; t += 300) {
      const a = t / 1000;
      f.state(50 + r * Math.sin(a), 50 - r * Math.cos(a), a, t);
    }
    // each 6 cm chord is cut along the chord: points stay within the chord's sagitta of the circle, and close together
    for (let k = 0; k < p.count; k++) {
      const [x, y] = centre(p, k);
      expect(Math.hypot(x! - 50, y! - 50)).toBeGreaterThan(r - 0.25);
      if (k === 0) continue;
      const [px, py] = centre(p, k - 1);
      expect(Math.hypot(x! - px!, y! - py!)).toBeLessThanOrEqual(1.5 * STEP_CM + 1e-4);
    }
  });

  // one track still: the centre runs round a circle of half the track (6 cm on the orugas) or so
  for (const r of [5, 6.75, 10])
    for (const back of [false, true])
      test(`a tight arc (radius ${r} cm, ${back ? "backward" : "forward"}) is driving, not a pivot: its colour, distance, chevrons`, () => {
        const { p, f } = feed();
        // 180° at 10 cm/s, a state every 33 ms; backward: the heading turns the other way for the same path
        const w = 10 / r;
        let t = 0;
        for (; (t * w) / 1000 <= Math.PI; t += 33) {
          const a = (t * w) / 1000;
          // forward: heading a, centre ahead along it; backward: heading a + 180°, the same path driven in reverse
          f.state(50 + r * Math.sin(a), 50 - r * Math.cos(a), a + (back ? Math.PI : 0), t);
        }
        const want = back ? KIND.reverse : KIND.forward;
        for (let k = 0; k < p.count; k++) expect(kindAt(p, k)).toBe(want);
        // the distance the chevrons are spaced by is the arc's length (chords, a little shorter)
        const arc = (((t - 33) * w) / 1000) * r;
        const last = p.aux[AUX * 2 * (p.count - 1) + 1]!;
        expect(last).toBeGreaterThan(arc * 0.95);
        expect(last).toBeLessThanOrEqual(arc + 1e-3);
        for (let k = 1; k < p.count; k++)
          expect(p.aux[AUX * 2 * k + 1]!).toBeGreaterThan(p.aux[AUX * 2 * (k - 1) + 1]!);
      });

  test("a turn of more than 90° within one step (states missed mid-pivot) breaks: which way it went is not known", () => {
    const { p, f } = feed();
    f.state(30, 30, 0, 0);
    expect(f.state(30, 30, 100 * DEG, 400)).toBe("gap");
    expect(isGap(p, p.count - 1)).toBe(true);
    // under it, the turn is drawn the short way, as a wedge
    expect(f.state(30, 30, 160 * DEG, 800)).toBe("drawn");
    expect(isGap(p, p.count - 1)).toBe(false);
  });

  test("a pivot at the drive's full turn rate leaves a round wedge, points at most 7.5° apart", () => {
    const { p, f } = feed();
    let th = 0;
    for (let t = 0; t <= 400; t += 33) {
      th = (lim.rad_s * t) / 1000;
      expect(f.state(30, 30, th, t)).not.toBe("carried");
    }
    expect(p.count).toBeGreaterThan(th / (7.5 * DEG));
    for (let k = 1; k < p.count; k++) expect(kindAt(p, k)).toBe(KIND.pivot);
  });

  test("a carry breaks the path: a gap, then a new piece at the new place", () => {
    const { p, f } = feed();
    f.state(10, 10, 0, 0);
    f.state(11, 10, 0, 33);
    f.state(12, 10, 0, 66);
    const before = p.count;
    expect(f.state(90, 60, 0, 99)).toBe("carried");
    expect(isGap(p, before)).toBe(true);
    expect(centre(p, before)).toEqual([90, 60]);
    expect(f.state(91, 60, 0, 132)).toBe("drawn");
    expect(isGap(p, before + 1)).toBe(false);
  });

  test("a turn by hand in place (30° within one state) is a carry, not a pivot", () => {
    const { p, f } = feed();
    f.state(10, 10, 0, 0);
    expect(f.state(10, 10, 30 * DEG, 33)).toBe("carried");
    expect(isGap(p, 1)).toBe(true);
  });

  test("a step the drive could make but longer than JOIN_CM (states the page missed) breaks instead of joining", () => {
    const { p, f } = feed();
    f.state(10, 10, 0, 0);
    // 2 s later, 30 cm on: possible at full speed, but what lay between is not known
    expect(f.state(10 + JOIN_CM * 3, 10, 0, 2000)).toBe("gap");
    expect(p.count).toBe(2);
    expect(isGap(p, 1)).toBe(true);
  });

  test("a new robot forgets the last state", () => {
    const { f } = feed();
    f.state(10, 10, 0, 0);
    f.reset(lim);
    expect(f.state(150, 100, 1, 50)).toBe("first");
  });
});
