import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildHost, findCompiler, HostPeer } from "./host.ts";
import { mismatch, runTranscript, transcripts, type Json, type Step, type Transcript } from "./run.ts";

const cxx = findCompiler();
if (!cxx && process.env.SPINECORD_REQUIRE_CXX === "1")
  throw new Error("SPINECORD_REQUIRE_CXX=1 and no C++17 compiler runs here (tried $CXX, clang++, g++ and c++)");
if (!cxx)
  console.warn("SKIPPED: the ESP32 firmware's transcripts need a C++17 compiler (clang++ or g++), and none runs here.");

const dir = mkdtempSync(join(tmpdir(), "esp32-firmware-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
// for example "-fsanitize=address,undefined -fno-sanitize-recover=all"
const flags = (process.env.SPINECORD_CXXFLAGS ?? "").split(" ").filter(Boolean);
const program = cxx ? buildHost(cxx, dir, flags) : "";

async function run(t: Transcript): Promise<void> {
  const peer = new HostPeer(program, t.transport ?? "serial");
  let exit: number;
  try {
    await runTranscript(peer, t);
  } finally {
    exit = await peer.close();
  }
  expect(exit).toBe(0);
}

describe.skipIf(!cxx)("the firmware core on this computer", () => {
  for (const t of transcripts()) test(t.name, () => run(t));

  const car = transcripts().find((t) => t.name === "opening-serial")!.config;
  const hello: Step[] = [{ send: { op: "hello", id: 1, config: "$config" } }, { advance_ms: 800 }];

  test("a weaker right motor does not turn the robot, with the gyro and without it", async () => {
    const { heading: _, ...blind } = car as { [key: string]: Json };
    for (const [config, tolerance] of [
      [car, 4],
      [blind, 18],
    ] as const)
      await run({
        name: "uneven motors",
        config,
        steps: [
          ...hello,
          { expect: { id: 1, ok: true } },
          { world: { right_rated_deg_s: 1000 } },
          {
            send: {
              op: "command",
              id: 2,
              device: "pair",
              command: "run_pair",
              args: { left_deg: 1080, right_deg: 1080, speed_pct: 50 },
            },
          },
          { advance_ms: 900 },
          { send: { op: "hb" } },
          { advance_ms: 900 },
          { send: { op: "hb" } },
          { advance_ms: 900 },
          {
            expect: {
              id: 2,
              result: {
                reason: "completed",
                measured: { left_deg: { near: 1080, tol: 36 }, right_deg: { near: 1080, tol: 36 } },
              },
            },
          },
          { send: { op: "read", id: 3, device: "gyro", channels: ["angle_deg"] } },
          { expect: { id: 3, result: { readings: [{ value: { near: 0, tol: tolerance } }] } } },
        ],
      });
  });

  test("an echo pin that never rises is an error, not an open space", async () => {
    await run({
      name: "dead echo",
      config: car,
      steps: [
        { world: { echo_dead: true } },
        ...hello,
        { expect: { ok: true, result: { devices: [{}, {}, {}, { name: "front", error: { contains: "echo" } }, {}] } } },
        { send: { op: "read", id: 2, device: "front" } },
        { expect: { id: 2, result: { readings: [{ value: null, error: { any: true }, absent: { missing: true } }] } } },
      ],
    });
  });
});

describe("the runner", () => {
  const cases: [string, Json, Json, boolean][] = [
    ["a field not named is ignored", { a: 1 }, { a: 1, b: 2 }, true],
    ["another value", { a: 1 }, { a: 2 }, false],
    ["near", { a: { near: 10, tol: 1 } }, { a: 11 }, true],
    ["not near", { a: { near: 10, tol: 1 } }, { a: 11.5 }, false],
    ["near is a number's", { a: { near: 0, tol: 1 } }, { a: null }, false],
    ["min and max", { a: { min: 1, max: 2 } }, { a: 2 }, true],
    ["outside min and max", { a: { min: 1, max: 2 } }, { a: 0 }, false],
    ["any", { a: { any: true } }, { a: null }, true],
    ["any wants the field", { a: { any: true } }, {}, false],
    ["missing", { a: { missing: true } }, {}, true],
    ["not missing", { a: { missing: true } }, { a: null }, false],
    ["contains", { a: { contains: "b" } }, { a: "abc" }, true],
    ["does not contain", { a: { contains: "x" } }, { a: "abc" }, false],
    ["a longer list", { a: [1] }, { a: [1, 2] }, false],
    ["inside a list", { a: [{ b: 1 }] }, { a: [{ b: 2 }] }, false],
  ];
  for (const [name, want, got, ok] of cases) test(name, () => expect(mismatch(want, got) === null).toBe(ok));

  test("a line nobody expected fails, and so does a missing one", async () => {
    const peer = (lines: string[]) => ({
      send() {},
      advance() {},
      world() {},
      next: () => lines.shift() ?? null,
    });
    const t = (steps: Step[]): Transcript => ({ name: "t", config: null, steps });
    await runTranscript(peer(['{"ev":"hb"}']), t([]));
    expect(runTranscript(peer(['{"ev":"x"}']), t([]))).rejects.toThrow("nobody expected");
    expect(runTranscript(peer([]), t([{ expect: { ev: "x" } }]))).rejects.toThrow("got no line");
    expect(runTranscript(peer(['{"ev":"x"}']), t([{ expect_nothing: true }]))).rejects.toThrow("expected nothing");
  });
});
