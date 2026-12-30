// The real Esp32Provider on the real firmware: its C++ core built for this computer (firmware/esp32/host), on a clock
// that only the board's own time moves.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildHost, findCompiler, HostPeer } from "../../../firmware/esp32/conformance/host";
import { TEST_TOKEN, transcripts } from "../../../firmware/esp32/conformance/run";
import { PROVIDER_CHECKS, runCheck, type ProviderRig } from "../../protocol/conformance";
import type { BoardConfig } from "../src/board-config";
import { Esp32Provider, type LineTransport } from "../src/provider";
import { BoardToken } from "../src/token";

const cxx = findCompiler();
if (!cxx && process.env.SPINECORD_REQUIRE_CXX === "1")
  throw new Error("SPINECORD_REQUIRE_CXX=1 and no C++17 compiler runs here (tried $CXX, clang++, g++ and c++)");
if (!cxx)
  console.warn(
    "SKIPPED: Esp32Provider on the firmware's core needs a C++17 compiler (clang++ or g++), and none runs here.",
  );
const dir = mkdtempSync(join(tmpdir(), "esp32-provider-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const program = cxx ? buildHost(cxx, dir) : "";

const LIMIT = 60;
const STEP_MS = 5;
/** The board of the transcripts, and time: everything said to it goes through one queue, so nothing overtakes. */
class HostBoard implements LineTransport {
  private readonly peer = new HostPeer(program, "tcp");
  private t = 0;
  private sleepers: { at: number; wake: () => void }[] = [];
  private todo: (() => Promise<void>)[] = [];
  private isOpen = false;
  private stopped = false;
  private lineCb: (line: string) => void = () => {};
  private closeCb: (reason: string) => void = () => {};
  private readonly loop = this.run();

  now = () => this.t;
  sleep = (ms: number) => new Promise<void>((wake) => void this.sleepers.push({ at: this.t + ms, wake }));
  private async run(): Promise<void> {
    while (!this.stopped) {
      // whoever was woken acts before time goes on
      await new Promise((resolve) => setImmediate(resolve));
      const job = this.todo.shift();
      if (job) await job();
      else {
        const due = Math.min(...this.sleepers.map((s) => s.at));
        if (due === Infinity) continue;
        const ms = Math.min(STEP_MS, Math.max(0, Math.ceil(due - this.t)));
        await this.peer.advance(ms);
        this.t += ms;
        const awake = this.sleepers.filter((s) => s.at <= this.t);
        this.sleepers = this.sleepers.filter((s) => s.at > this.t);
        for (const s of awake) s.wake();
      }
      if (!this.isOpen) continue; // what the board said waits for somebody to listen
      for (let line = await this.peer.next(); line !== null; line = await this.peer.next())
        if (line.includes('"ev":"closed"')) this.gone("the board closed it");
        else this.lineCb(line);
    }
  }
  private gone(reason: string): void {
    if (!this.isOpen) return;
    this.isOpen = false;
    this.closeCb(reason);
  }
  world(state: object): void {
    this.todo.push(() => this.peer.world(JSON.stringify(state)));
  }
  async open(): Promise<void> {
    if (this.stopped || this.t > 0) throw new Error("no connection"); // one connection, made at the start
    this.isOpen = true;
  }
  send(line: string): void {
    if (!this.isOpen) throw new Error("the connection is closed");
    this.todo.push(() => this.peer.send(line));
  }
  onLine(cb: (line: string) => void): void {
    this.lineCb = cb;
  }
  onClose(cb: (reason: string) => void): void {
    this.closeCb = cb;
  }
  async close(): Promise<void> {
    if (this.isOpen) this.world({ hang_up: "a" });
    this.gone("closed here");
  }
  async end(): Promise<void> {
    this.stopped = true;
    await this.loop;
    expect(await this.peer.close()).toBe(0);
  }
}

const carConfig = transcripts().find((t) => t.name === "opening-tcp")!.config as unknown as BoardConfig;
async function rig(): Promise<ProviderRig> {
  const board = new HostBoard();
  const config = { ...carConfig, bounds: { max_speed_pct: LIMIT, max_op_ms: 3000 } };
  const provider = new Esp32Provider(board, {
    config,
    token: new BoardToken(TEST_TOKEN, "the test"),
    now: board.now,
    sleep: board.sleep,
  });
  await provider.devices();
  return {
    provider,
    now: board.now,
    sleep: board.sleep,
    max_speed_pct: LIMIT,
    slack_ms: 420, // a brake waits up to 150 ms for the encoders, a turn 400 ms for the gyro
    plant: {
      block: (on) => board.world({ block: on ? "both" : null }),
      closeLink: () => board.close(),
      silenceHeading: () => board.world({ gyro: "silent" }),
    },
    close: () => board.end(),
  };
}

describe.skipIf(!cxx)("Esp32Provider on the firmware's core is a Provider", () => {
  for (const c of PROVIDER_CHECKS) test(c.name, () => runCheck(c, rig), 60_000);
});
