import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildHost, findCompiler, HostPeer } from "./host.ts";
import { mismatch, runTranscript, transcripts, type Fields, type Json, type Step, type Transcript } from "./run.ts";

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

  /** What the fake robot reads after one command, on a robot the emulator does not have. */
  const after = async (config: Json, world: Step[], command: Fields, ms: number, reads: Json[]) =>
    run({
      name: JSON.stringify(command),
      config,
      steps: [
        ...hello,
        { expect: { id: 1, ok: true } },
        ...world,
        { send: { op: "command", id: 2, ...command } },
        ...Array.from({ length: Math.ceil(ms / 100) }, (): Step[] => [
          { advance_ms: 100 },
          { send: { op: "hb" } },
        ]).flat(),
        ...reads.map((expect): Step => ({ expect: expect as Fields })),
      ],
    });
  const runPair = (deg: number, speed_pct: number) => ({
    device: "pair",
    command: "run_pair",
    args: { left_deg: deg, right_deg: deg, speed_pct },
  });
  const { heading: _, ...blind } = car as Fields;
  const fast = structuredClone(car) as { bounds: Fields; hardware: { motors: { left: Fields } } };
  fast.bounds.max_speed_pct = 100;
  fast.hardware.motors.left.encoder = { a: 34, b: 13, counts_per_rev: 1440 };

  test("without a gyro, a weaker motor does not leave the other wheel ahead", () =>
    run({
      name: "uneven motors",
      config: blind,
      steps: [
        ...hello,
        { expect: { id: 1, ok: true } },
        { world: { right_rated_deg_s: 800 } },
        { send: { op: "command", id: 2, ...runPair(1800, 50) } },
        { advance_ms: 700 },
        { send: { op: "read", id: 3, device: "gyro", channels: ["angle_deg"] } },
        { expect: { id: 3, result: { readings: [{ value: { near: 0, tol: 7 } }] } } },
        { send: { op: "stop", id: 4 } },
        { advance_ms: 200 },
        { expect: { id: 2 } },
        { expect: { id: 4 } },
      ],
    }));

  test("with a gyro, a smaller wheel does not turn the robot", () =>
    run({
      name: "uneven wheels",
      config: car,
      steps: [
        ...hello,
        { expect: { id: 1, ok: true } },
        { world: { right_wheel: 0.95 } },
        { send: { op: "command", id: 2, ...runPair(1440, 60) } },
        { advance_ms: 900 },
        { send: { op: "hb" } },
        { advance_ms: 900 },
        { send: { op: "hb" } },
        { advance_ms: 900 },
        { expect: { id: 2, result: { reason: "completed", measured: { left_deg: { near: 1440, tol: 54 } } } } },
        { send: { op: "read", id: 3, device: "gyro", channels: ["angle_deg"] } },
        { expect: { id: 3, result: { readings: [{ value: { near: 0, tol: 5 } }] } } },
      ],
    }));

  test("a motor weaker than its rated speed still turns at the speed it is told", () =>
    run({
      name: "speed control",
      config: car,
      steps: [
        ...hello,
        { expect: { id: 1, ok: true } },
        { world: { right_rated_deg_s: 900 } },
        { send: { op: "command", id: 2, device: "right", command: "run_time", args: { ms: 2000, speed_pct: 50 } } },
        { advance_ms: 900 },
        { send: { op: "hb" } },
        { advance_ms: 900 },
        { send: { op: "read", id: 3, device: "right", channels: ["speed_deg_s"] } },
        { expect: { id: 3, result: { readings: [{ value: { near: 600, tol: 40 } }] } } },
        { send: { op: "stop", id: 4 } },
        { advance_ms: 200 },
        { expect: { id: 2 } },
        { expect: { id: 4 } },
      ],
    }));

  test("a wheel still rolling back is braked before it is sent forward, so that no count gets the wrong sign", () => {
    const fine = structuredClone(car) as { hardware: { motors: { right: { encoder: Fields } } } };
    fine.hardware.motors.right.encoder.counts_per_rev = 360;
    const right = (id: number, command: string, args: Fields): Step => ({
      send: { op: "command", id, device: "right", command, args },
    });
    return run({
      name: "reversing",
      config: fine as Json,
      steps: [
        ...hello,
        { expect: { id: 1, ok: true } },
        right(2, "run_time", { ms: 500, speed_pct: -60, brake: false }),
        { advance_ms: 510 },
        { expect: { id: 2 } },
        right(3, "run_degrees", { degrees: 360, speed_pct: 60 }),
        { advance_ms: 900 },
        { send: { op: "hb" } },
        { advance_ms: 300 },
        { expect: { id: 3, result: { reason: "completed" } } },
        // the body turned as much as the wheel's count says: 51 deg x 3.25 / 13.8
        { send: { op: "read_many", id: 4, reads: [{ device: "right" }, { device: "gyro" }] } },
        {
          expect: {
            id: 4,
            result: {
              results: [
                { result: { readings: [{ value: { near: 51, tol: 2 } }, {}, {}, {}] } },
                { result: { readings: [{ value: { near: 12, tol: 1 } }, {}] } },
              ],
            },
          },
        },
      ],
    });
  });

  test("a move at full speed slows down before its end", () =>
    after(fast, [], { device: "left", command: "run_degrees", args: { degrees: 720, speed_pct: 100 } }, 1500, [
      { id: 2, result: { measured: { degrees: { near: 720, tol: 10 } } } },
    ]));

  test("a rotation at full speed slows down before its end", () =>
    after(fast, [], { device: "pair", command: "rotate", args: { angle_deg: 90, speed_pct: 100 } }, 1500, [
      { id: 2, result: { measured: { angle_deg: { near: 90, tol: 1.5 } } } },
    ]));

  test("a slot's edge that bounces is one count", () =>
    after(
      car,
      [{ world: { bounce: true } }],
      { device: "left", command: "run_degrees", args: { degrees: 360, speed_pct: 20 } },
      1900,
      [{ id: 2, result: { ms: { min: 1200, max: 1900 }, measured: { degrees: 360 } } }],
    ));

  test("a contact shorter than 5 ms is not a press", async () => {
    const config = { ...blind, hardware: { motors: {}, sensors: { bumper: { type: "digital", pin: 4, pull: "up" } } } };
    const { pair: _, ...one } = config as Fields;
    const pressed = (id: number, value: boolean): Step[] => [
      { send: { op: "read", id, device: "bumper" } },
      { expect: { id, result: { readings: [{ value }] } } },
    ];
    await run({
      name: "bounce",
      config: one,
      steps: [
        ...hello,
        { expect: { id: 1, ok: true } },
        { world: { pressed: true } },
        { advance_ms: 3 },
        ...pressed(2, false),
        { advance_ms: 3 },
        ...pressed(3, true),
      ],
    });
  });

  for (const transport of ["tcp", "serial"] as const)
    test(`a client on ${transport} that takes no more lines is dropped, and the next hello works`, () => {
      const greet = (id: number): Step[] => [
        { send: { op: "hello", id, config: "$config", mac: transport === "tcp" ? "$mac" : null } },
        { advance_ms: 800 },
        { expect: { id, ok: true } },
      ];
      const tcp = transport === "tcp";
      return run({
        name: "unread",
        transport,
        config: car,
        steps: [
          ...(tcp ? [{ expect: { ev: "hi" } }] : []),
          ...greet(1),
          { send: { op: "command", id: 2, ...runPair(2000, 40) } },
          { advance_ms: 400 },
          { send: { op: "stop", id: 3 } },
          { world: { unread: true } },
          { advance_ms: 700 },
          { world: { unread: false } },
          ...(tcp ? [{ expect: { ev: "closed" } }, { world: { client: "b" } }, { expect: { ev: "hi" } }] : []),
          ...greet(4),
          { send: { op: "command", id: 5, ...runPair(2000, 40) } },
          { advance_ms: 400 },
          // nothing is pending but the motion: it ends by the hb that finds nobody
          { world: { unread: true } },
          { send: { op: "hb" } },
          { world: { unread: false } },
          ...(tcp ? [{ expect: { ev: "closed" } }, { world: { client: "c" } }, { expect: { ev: "hi" } }] : []),
          { advance_ms: 100 },
          ...greet(6),
          // 400 ms of driving and a brake, not more, and the counts of the new hello stand still
          { send: { op: "read_many", id: 7, reads: [{ device: "pair" }, { device: "front" }] } },
          {
            expect: {
              id: 7,
              result: {
                results: [
                  { result: { readings: [{ value: 0 }, { value: 0 }] } },
                  { result: { readings: [{ value: { near: 81, tol: 4 } }] } },
                ],
              },
            },
          },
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
