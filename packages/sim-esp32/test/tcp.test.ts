// The whole path of a real robot but its radio: Esp32Provider, a TCP socket on this computer, and the emulated board,
// in real time.
import { afterEach, expect, test } from "bun:test";
import { Esp32Provider } from "../../driver-esp32/src/provider";
import { TcpLineTransport } from "../../driver-esp32/src/tcp";
import { BoardToken } from "../../driver-esp32/src/token";
import { RuntimeError } from "../../protocol/types";
import { World } from "../../sim-world/world";
import { SimEsp32 } from "../sim";
import { carFile, floor, serveBoard } from "../testkit";

const undo: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const f of undo.splice(0).reverse()) await f();
});
async function setup(o: { chop?: number } = {}) {
  const sim = new SimEsp32({
    world: new World(floor(), 1),
    robot: carFile(),
    now: () => performance.now(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  });
  const net = await serveBoard(sim, o);
  undo.push(net.cut);
  const client = (token = sim.token) => {
    const down: string[] = [];
    const provider = new Esp32Provider(new TcpLineTransport(net.address), {
      config: sim.config,
      token,
      onDown: (why) => down.push(why),
    });
    undo.push(() => provider.close());
    return { provider, down };
  };
  return { sim, net, client };
}
const never = () => new AbortController().signal;
const drive = (p: Esp32Provider, deg: number) =>
  p.command("esp32.pair", "run_pair", { left_deg: deg, right_deg: deg, speed_pct: 40 }, never());
const failure = (p: Promise<unknown>): Promise<RuntimeError> =>
  p.then(
    (v) => {
      throw new Error(`it answered ${JSON.stringify(v)}`);
    },
    (e: RuntimeError) => e,
  );

test("hello, reads and a drive, with every line in pieces of 7 bytes", async () => {
  const { sim, client } = await setup({ chop: 7 });
  const { provider } = client();
  expect((await provider.devices()).map((d) => d.id)).toEqual([
    "esp32.left",
    "esp32.right",
    "esp32.pair",
    "esp32.front",
    "esp32.gyro",
  ]);
  const x = sim.world.pose.x;
  const [r, [far]] = await Promise.all([drive(provider, 180), provider.read("esp32.front")]);
  expect(r).toMatchObject({ reason: "completed", measured: { left_deg: 180, right_deg: 180 } });
  expect(far).toMatchObject({ value: null, absent: true });
  expect(sim.world.pose.x - x).toBeGreaterThan(9);
});

test("a wrong token is refused as misconfigured, and the right one still works after it", async () => {
  const { client } = await setup();
  const e = await failure(client(new BoardToken("not-the-token-of-it", "--token-file x")).provider.devices());
  expect([e.code, e.retryable]).toEqual(["misconfigured", false]);
  expect(e.message).toContain("refused the token of --token-file x");
  expect((await client().provider.devices()).length).toBe(5);
});

test("after five wrong tokens the board closes on everybody for a while, and the message says so", async () => {
  const { client } = await setup();
  for (let i = 0; i < 5; i++) await failure(client(new BoardToken(`not-the-token-of-it${i}`, "x")).provider.devices());
  const e = await failure(client().provider.devices());
  expect(e.code).toBe("robot_offline");
  expect(e.message).toContain("refuses everybody for 10 s after five wrong tokens");
});

test("another client with the token takes over: the first one's move ends braked and its calls fail", async () => {
  const { sim, client } = await setup();
  const first = client(),
    second = client();
  await first.provider.devices();
  const going = drive(first.provider, 3000);
  await new Promise((resolve) => setTimeout(resolve, 300));
  const list = second.provider.devices();
  expect(await going).toMatchObject({ reason: "preempted" });
  await list;
  expect(first.down).toEqual([expect.stringContaining("another client with its token took over")]);
  const x = sim.world.pose.x;
  await second.provider.read("esp32.pair");
  expect(Math.abs(sim.world.pose.x - x)).toBeLessThan(0.01);
});

test("the network goes away in the middle of a move: the call fails at once and the board brakes by itself", async () => {
  const { sim, net, client } = await setup();
  const { provider } = client();
  await provider.devices();
  const going = failure(drive(provider, 3000));
  await new Promise((resolve) => setTimeout(resolve, 300));
  const t0 = performance.now();
  await net.cut();
  expect((await going).code).toBe("robot_offline");
  expect(performance.now() - t0).toBeLessThan(500);
  await new Promise((resolve) => setTimeout(resolve, 200));
  sim.tick();
  const x = sim.world.pose.x;
  await new Promise((resolve) => setTimeout(resolve, 100));
  sim.tick();
  expect(sim.world.pose.x).toBe(x);
  expect((await failure(provider.devices())).message).toContain("refused");
  // the network is back: the same provider opens another link by itself
  const again = await serveBoard(sim, { port: net.address.port });
  undo.push(again.cut);
  expect((await drive(provider, 90)).reason).toBe("completed");
});
