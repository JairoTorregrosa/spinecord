// The emulator beside the firmware's core: the same random commands, pushes and blocked wheels to both, and answers that
// agree. The transcripts say what each must do; this finds what no transcript asked. It needs a C++17 compiler, as the
// firmware's own transcripts do.
import { afterAll, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildHost, findCompiler, HostPeer } from "../../../firmware/esp32/conformance/host";
import { TEST_TOKEN, transcripts, type Fields, type Peer } from "../../../firmware/esp32/conformance/run";
import { Rng } from "../../sim-world/world";
import { SimPeer } from "./plant";

const cxx = findCompiler();
const dir = mkdtempSync(join(tmpdir(), "esp32-random-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const CONFIG = transcripts().find((t) => t.name === "stops-in-order")!.config;

const SEQUENCES = 120;
/** One count of the encoders, and what the brake adds to a time and an angle. */
const FAR = { count_deg: 18.01, angle_deg: 4, ms: 40 };
/**
 * The two do not agree to the last digit: one computes in 32 bits, the wheels are integrated in another way, and an edge
 * of the encoder a microsecond later is a control step later. After some twenty commands a few sequences are farther
 * apart than FAR; a rule that is not the same in both makes it many more.
 */
const MAY_DIFFER = 0.08;

function far(a: any, b: any, key = ""): boolean {
  if (typeof a === "number" && typeof b === "number") {
    const most = key === "ms" ? FAR.ms : key === "angle_deg" ? FAR.angle_deg : FAR.count_deg;
    return Math.abs(a - b) > (key === "id" ? 0 : most);
  }
  if (a && b && typeof a === "object" && typeof b === "object")
    return [...new Set([...Object.keys(a), ...Object.keys(b)])].some((k) => far(a[k], b[k], k));
  return a !== b;
}
/** Everything a peer has said, in the order of the ids: which of two commands that end at once is first is no rule. */
async function heard(peer: Peer): Promise<Fields[]> {
  const said: Fields[] = [];
  for (let line = await peer.next(); line !== null; line = await peer.next()) said.push(JSON.parse(line) as Fields);
  return said.sort((a, b) => Number(a.id ?? 0) - Number(b.id ?? 0));
}

/** One random sequence: true when every answer of the two was near the other's. */
async function agree(program: string, seed: number): Promise<boolean> {
  const rng = new Rng(seed);
  const between = (lo: number, hi: number) => Math.round((lo + rng.next() * (hi - lo)) * 100) / 100;
  const one = <T>(of: T[]): T => of[Math.floor(rng.next() * of.length)]!;
  const host = new HostPeer(program, "tcp");
  const peers: Peer[] = [new SimPeer("tcp"), host];
  const send = async (m: Fields) => {
    for (const p of peers) await p.send(JSON.stringify(m));
  };
  const world = async (w: Fields) => {
    for (const p of peers) await p.world(JSON.stringify(w));
  };
  const same = async () => {
    const [a, b] = [await heard(peers[0]!), await heard(peers[1]!)];
    return !far(a, b);
  };
  /** In steps the watchdog allows. */
  const wait = async (ms: number) => {
    for (let left = Math.floor(ms); left > 0; left -= 700) {
      await send({ op: "hb" });
      for (const p of peers) await p.advance(Math.min(left, 700));
    }
    return same();
  };
  let id = 1;
  const command = (device: string, name: string, args: Fields) =>
    send({ op: "command", id: ++id, device, command: name, args });
  try {
    const nonces = await Promise.all(peers.map(async (p) => (await heard(p))[0]!.nonce));
    expect(nonces[0]).toBe(nonces[1]!);
    const mac = createHmac("sha256", TEST_TOKEN).update(String(nonces[0])).digest("hex");
    await send({ op: "hello", id: 1, mac, config: CONFIG });
    if (!(await wait(1000))) return false;
    for (let i = 0; i < 20; i++) {
      const u = rng.next(),
        speed_pct = between(5, 60),
        way = between(-1200, 1200);
      if (u < 0.2) await command("pair", "run_pair", { left_deg: way, right_deg: way, speed_pct });
      else if (u < 0.4) await command("pair", "run_pair", { left_deg: way, right_deg: between(-900, 900), speed_pct });
      else if (u < 0.55) await command("pair", "rotate", { angle_deg: between(-200, 200), speed_pct });
      else if (u < 0.65) await command(one(["left", "right"]), "run_degrees", { degrees: way, speed_pct });
      else if (u < 0.72) await send({ op: "abort", target: id });
      else if (u < 0.8) await send({ op: "stop", id: ++id });
      else if (u < 0.88) await world({ block: one(["left", "right", "both", null, null]) });
      else if (u < 0.94) await world({ turn_by_hand_deg: between(-60, 60) });
      else await world({ slip: one([0, 0.3, 0.9]) });
      if (!(await wait(one([5, 60, 200, 800, 2500, 3500])))) return false;
    }
    return await wait(3600);
  } finally {
    await host.close();
  }
}

test.skipIf(!cxx)("a wheel that is held: stalled after the same milliseconds, whatever the speed", async () => {
  const program = buildHost(cxx!, dir);
  const took = async (peer: Peer, speed_pct: number) => {
    const { nonce } = (await heard(peer))[0]!;
    const mac = createHmac("sha256", TEST_TOKEN).update(String(nonce)).digest("hex");
    await peer.send(JSON.stringify({ op: "hello", id: 1, mac, config: CONFIG }));
    await peer.advance(900);
    await peer.world('{"block":"left"}');
    const args = { degrees: 900, speed_pct };
    await peer.send(JSON.stringify({ op: "command", id: 2, device: "left", command: "run_degrees", args }));
    for (let i = 0; i < 4; i++) {
      await peer.send('{"op":"hb"}');
      await peer.advance(700);
    }
    const { reason, ms } = (await heard(peer)).find((m) => m.id === 2)!.result as Fields;
    return `${reason} after ${ms} ms`;
  };
  // speeds at which no threshold falls on a whole millisecond, where 32 bits decide
  for (const speed of [12, 17, 24, 31, 38, 47, 52, 59]) {
    const host = new HostPeer(program, "tcp");
    expect([speed, await took(new SimPeer("tcp"), speed)]).toEqual([speed, await took(host, speed)]);
    await host.close();
  }
});
test.skipIf(!cxx)(
  "random sequences: the emulator answers as the firmware's core does",
  async () => {
    const program = buildHost(cxx!, dir);
    const apart: number[] = [];
    for (let seed = 1; seed <= SEQUENCES; seed++) if (!(await agree(program, seed))) apart.push(seed);
    console.log(`emulator and core apart in ${apart.length} of ${SEQUENCES} random sequences: ${apart.join(" ")}`);
    expect(apart.length).toBeLessThanOrEqual(MAY_DIFFER * SEQUENCES);
  },
  120_000,
);
