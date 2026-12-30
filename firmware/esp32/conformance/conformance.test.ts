import { afterAll, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildHost, findCompiler, HostPeer } from "./host.ts";
import {
  mismatch,
  runTranscript,
  TEST_TOKEN,
  transcripts,
  type Fields,
  type Json,
  type Step,
  type Transcript,
} from "./run.ts";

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
  const runPair = (deg: number, speed_pct: number, right = deg) => ({
    device: "pair",
    command: "run_pair",
    args: { left_deg: deg, right_deg: right, speed_pct },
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

  test("a released motor coasts, one that turns with any power too", async () => {
    for (const dead_duty_pct of [15, 0])
      await run({
        name: `dead under ${dead_duty_pct} %`,
        config: car,
        steps: [
          ...hello,
          { expect: { id: 1, ok: true } },
          { world: { dead_duty_pct } },
          {
            send: {
              op: "command",
              id: 2,
              device: "left",
              command: "run_time",
              args: { ms: 900, speed_pct: 50, brake: false },
            },
          },
          { advance_ms: 950 },
          { expect: { id: 2, ok: true } },
          { send: { op: "command", id: 3, device: "left", command: "reset_position" } },
          { expect: { id: 3, ok: true } },
          { advance_ms: 500 },
          { send: { op: "read", id: 4, device: "left", channels: ["position_deg"] } },
          { expect: { id: 4, result: { readings: [{ value: { min: 36, max: 90 } }] } } },
        ],
      });
  });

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

  const beats = (n: number): Step[] =>
    Array.from({ length: n }, (): Step[] => [{ advance_ms: 500 }, { send: { op: "hb" } }]).flat();

  test("a motor that needs 35 % of its power to turn arrives at every speed", async () => {
    for (const speed_pct of [10, 15, 20, 25, 40])
      await after(
        car,
        [{ world: { dead_duty_pct: 35 } }],
        { device: "left", command: "run_degrees", args: { degrees: 360, speed_pct } },
        3100,
        [
          {
            id: 2,
            // near its speed, 30 s at 1 %: the power that broke it loose does not stay
            result: {
              reason: "completed",
              ms: { min: 24000 / speed_pct, max: 36000 / speed_pct },
              measured: { degrees: { near: 360, tol: 18 } },
            },
          },
        ],
      );
  });

  const withMotors = (max_speed_pct: number, min_duty_pct: number) => {
    const config = structuredClone(car) as { bounds: Fields; hardware: { motors: { [name: string]: Fields } } };
    config.bounds.max_speed_pct = max_speed_pct;
    for (const m of Object.values(config.hardware.motors)) m.min_duty_pct = min_duty_pct;
    return config as Json;
  };
  const read = (id: number, device: string, channel: string, value: Json): Step[] => [
    { send: { op: "read", id, device, channels: [channel] } },
    { expect: { id, result: { readings: [{ value }] } } },
  ];

  test("a wheel without a count gets 60 % of the power, or max_speed_pct or min_duty_pct when one is higher", async () => {
    for (const [max_speed_pct, min_duty_pct, most] of [
      [30, 15, 60],
      [80, 15, 80],
      [30, 75, 75],
    ] as const)
      await run({
        name: `at most ${most} %`,
        config: withMotors(max_speed_pct, min_duty_pct),
        steps: [
          ...hello,
          { expect: { id: 1, ok: true } },
          { world: { unplugged: "left" } },
          { send: { op: "command", id: 2, device: "left", command: "run_time", args: { ms: 2000, speed_pct: 20 } } },
          { advance_ms: 550 },
          ...read(3, "left", "power_pct", { near: most, tol: 0.5 }),
          { advance_ms: 100 },
          { expect: { id: 2, result: { reason: "stalled" } } },
        ],
      });
  });

  test("the bound holds before the first count of a coarse encoder, and when the wire breaks in a run", async () => {
    const coarse = structuredClone(withMotors(30, 15)) as { hardware: { motors: { left: { encoder: Fields } } } };
    coarse.hardware.motors.left.encoder.counts_per_rev = 1;
    const start: Step = {
      send: { op: "command", id: 2, device: "left", command: "run_time", args: { ms: 3000, speed_pct: 30 } },
    };
    const watch = (n: number): Step[] =>
      Array.from({ length: n }, (_, i): Step[] => [
        { advance_ms: 50 },
        { send: { op: "hb" } },
        ...read(10 + i, "left", "power_pct", { min: 0, max: 60 }),
      ]).flat();
    const unplug: Step = { world: { unplugged: "left" } };
    const end: Step[] = [{ advance_ms: 300 }, { expect: { id: 2, result: { reason: "stalled" } } }];
    const before = [...hello, { expect: { id: 1, ok: true } } satisfies Step];
    await run({
      name: "coarse",
      config: coarse as unknown as Json,
      steps: [...before, unplug, start, ...watch(38), ...end],
    });
    await run({
      name: "breaks",
      config: withMotors(30, 15),
      steps: [...before, start, { advance_ms: 400 }, unplug, ...watch(9), ...end],
    });
  });

  test("a motor that needs 70 % of its power turns once min_duty_pct says so", async () => {
    const command = { device: "left", command: "run_degrees", args: { degrees: 360, speed_pct: 20 } };
    for (const [min_duty_pct, reason] of [
      [15, "stalled"],
      [75, "completed"],
    ] as const)
      await after(withMotors(30, min_duty_pct), [{ world: { dead_duty_pct: 70 } }], command, 1600, [
        { id: 2, result: { reason } },
      ]);
  });

  test("a robot whose encoder lost its wire turns less than 45 degrees, and again only 5 s later", () => {
    const attempt = (id: number): Step[] => [
      { send: { op: "command", id, ...runPair(720, 20) } },
      ...beats(2),
      { expect: { id, result: { reason: "stalled" } } },
      ...beats(1),
    ];
    return run({
      name: "right unplugged",
      config: withMotors(30, 15),
      steps: [
        ...hello,
        { expect: { id: 1, ok: true } },
        { world: { unplugged: "right" } },
        ...attempt(2),
        ...read(3, "gyro", "angle_deg", { min: 10, max: 45 }),
        ...[4, 5].flatMap(attempt), // 1.5 and 3 s after it
        ...read(6, "gyro", "angle_deg", { min: 10, max: 45 }),
        ...beats(2),
        ...attempt(7), // 5.5 s
        ...read(8, "gyro", "angle_deg", { min: 46, max: 90 }),
      ],
    });
  });

  test("the slower wheel of an arc is not pushed again either when both encoders lost their wire", () => {
    const arc = { device: "pair", command: "run_pair", args: { left_deg: 480, right_deg: 720, speed_pct: 20 } };
    return run({
      name: "both unplugged",
      config: withMotors(30, 15),
      steps: [
        ...hello,
        { expect: { id: 1, ok: true } },
        { world: { unplugged: "both" } },
        { send: { op: "command", id: 2, ...arc } },
        { advance_ms: 550 },
        ...read(3, "left", "power_pct", { min: 30, max: 60 }),
        { advance_ms: 150 },
        { expect: { id: 2, result: { reason: "stalled" } } },
        { send: { op: "hb" } },
        { send: { op: "command", id: 4, ...arc } },
        { advance_ms: 550 },
        ...read(5, "left", "power_pct", { min: 10, max: 20 }),
        { advance_ms: 150 },
        { expect: { id: 4, result: { reason: "stalled" } } },
      ],
    });
  });

  test("a wheel that turned beside a stalled one is still pushed", () =>
    run({
      name: "heavy and free",
      config: car,
      steps: [
        ...hello,
        { expect: { id: 1, ok: true } },
        { world: { dead_duty_pct: 35 } },
        { world: { block: "left" } },
        { send: { op: "command", id: 2, ...runPair(720, 20) } },
        ...beats(2),
        { expect: { id: 2, result: { reason: "stalled" } } },
        { world: { block: null } },
        {
          send: { op: "command", id: 3, device: "right", command: "run_degrees", args: { degrees: 90, speed_pct: 20 } },
        },
        ...beats(2),
        { expect: { id: 3, result: { reason: "completed" } } },
        // and the other one is not: it was, less than 5 s ago
        {
          send: { op: "command", id: 4, device: "left", command: "run_degrees", args: { degrees: 90, speed_pct: 20 } },
        },
        ...beats(2),
        { expect: { id: 4, result: { reason: "stalled", measured: { degrees: 0 } } } },
      ],
    }));

  test("nor is a wheel given up that stood still by command while the other one stalled", () =>
    run({
      name: "pivot",
      config: car,
      steps: [
        ...hello,
        { expect: { id: 1, ok: true } },
        { world: { dead_duty_pct: 35, block: "right" } },
        // held, and stopped while it has all the power of a push
        { send: { op: "command", id: 2, device: "right", command: "run_time", args: { ms: 1000, speed_pct: 10 } } },
        { advance_ms: 600 },
        { send: { op: "stop", id: 3 } },
        { advance_ms: 100 },
        { expect: { id: 2, result: { measured: { degrees: 0 } } } },
        { expect: { id: 3 } },
        { world: { block: "left" } },
        {
          send: {
            op: "command",
            id: 4,
            device: "pair",
            command: "run_pair",
            args: { left_deg: 360, right_deg: 0, speed_pct: 20 },
          },
        },
        ...beats(2),
        { expect: { id: 4, result: { reason: "stalled" } } },
        {
          send: { op: "command", id: 5, device: "right", command: "run_degrees", args: { degrees: 90, speed_pct: 20 } },
        },
        ...beats(2),
        { expect: { id: 5, result: { reason: "completed" } } },
      ],
    }));

  test("nor one whose push had just begun, or just got to its limit, when the other one stalled", async () => {
    for (const [dead_duty_pct, speed_pct, left, right] of [
      [55, 20, 360, 120],
      [55, 10, 720, 432],
      [58, 10, 720, 432],
    ] as const)
      await run({
        name: `turns with ${dead_duty_pct} %, ${left} and ${right} deg`,
        config: car,
        steps: [
          ...hello,
          { expect: { id: 1, ok: true } },
          { world: { dead_duty_pct, block: "left" } },
          { send: { op: "command", id: 2, ...runPair(left, speed_pct, right) } },
          ...beats(2),
          { expect: { id: 2, result: { reason: "stalled", measured: { left_deg: 0, right_deg: 0 } } } },
          {
            send: { op: "command", id: 3, device: "right", command: "run_degrees", args: { degrees: 90, speed_pct } },
          },
          ...beats(6),
          { expect: { id: 3, result: { reason: "completed" } } },
        ],
      });
  });

  test("a motion that ends in the middle of a push costs the next one nothing", async () => {
    const moved = { reason: "completed", measured: { degrees: { min: 180, max: 216 } } };
    // min_duty_pct is its default, 15
    for (const dead_duty_pct of [18, 25, 45])
      for (let ms = 300; ms <= 1200; ms += 60)
        await run({
          name: `turns with ${dead_duty_pct} %, ${ms} ms before`,
          config: car,
          steps: [
            ...hello,
            { expect: { id: 1, ok: true } },
            { world: { dead_duty_pct } },
            { send: { op: "command", id: 2, device: "left", command: "run_time", args: { ms, speed_pct: 10 } } },
            ...beats(3),
            { expect: { id: 2, result: { reason: "completed" } } },
            {
              send: {
                op: "command",
                id: 3,
                device: "left",
                command: "run_degrees",
                args: { degrees: 180, speed_pct: 10 },
              },
            },
            ...beats(7),
            { expect: { id: 3, result: moved } },
          ],
        });
  });

  test("a robot held once drives back at once, and forward again within 5 s, whatever its motors need to start", async () => {
    // min_duty_pct is its default, 15
    for (const dead_duty_pct of [18, 25, 35, 45])
      for (const speed_pct of [10, 15, 20, 30, 40]) {
        const go = (id: number, deg: number, reads: Json, seconds: number): Step[] => [
          { send: { op: "command", id, ...runPair(deg, speed_pct) } },
          ...beats(2 * seconds),
          { expect: { id, result: reads as Fields } },
        ];
        const moved = (sign: 1 | -1, reason?: string): Json => ({
          ...(reason ? { reason } : {}), // the slowest reach their time bound first
          measured: { left_deg: sign > 0 ? { min: 180, max: 360 } : { min: -360, max: -180 } },
        });
        const blocked = { reason: "stalled", measured: { left_deg: 0, right_deg: 0 } };
        await run({
          name: `turns with ${dead_duty_pct} %, asked ${speed_pct} %`,
          config: withMotors(40, 15),
          steps: [
            ...hello,
            { expect: { id: 1, ok: true } },
            { world: { dead_duty_pct, block: "both" } },
            ...go(2, 360, blocked, 1),
            { world: { block: null } },
            ...go(3, -360, moved(-1), 4),
            { world: { block: "both" } },
            ...go(4, -360, blocked, 1),
            // the jam is gone, and nothing says so: the wheel is pushed again 5 s after the last time
            { world: { block: null } },
            ...beats(10),
            ...go(5, -360, moved(-1), 4),
          ],
        });
      }
  });

  test("a blocked wheel is off when PROTOCOL.md says, 40 ms of settling included", async () => {
    for (const speed_pct of [5, 10, 30, 60, 100]) {
      const count_ms = (18 / ((speed_pct / 100) * 1200)) * 1000;
      await after(
        { ...fast, hardware: (car as Fields).hardware } as unknown as Json,
        [{ world: { block: "left" } }],
        { device: "left", command: "run_time", args: { ms: 2000, speed_pct } },
        1200,
        [
          {
            id: 2,
            result: {
              reason: "stalled",
              ms: { min: Math.max(300, 3 * count_ms), max: Math.max(3 * count_ms, 1.5 * count_ms + 450) + 50 },
            },
          },
        ],
      );
    }
  });

  test("no free wheel of an arc is taken for a stalled one", async () => {
    for (const radius_cm of [8, 12, 20, 40])
      for (const angle_deg of [30, 180])
        for (const speed_pct of [10, 20, 60])
          for (const dead_duty_pct of [15, 35])
            for (const way of [1, -1]) {
              // the wheels of the example: 6.5 cm, 13.8 cm apart
              const [inner, outer] = [-6.9, 6.9].map((side) => (way * (radius_cm + side) * angle_deg) / 3.25);
              await run({
                name: `radius ${radius_cm} cm, ${way * angle_deg} deg, ${speed_pct} %, dead under ${dead_duty_pct} %`,
                config: blind,
                steps: [
                  ...hello,
                  { expect: { id: 1, ok: true } },
                  { world: { dead_duty_pct } },
                  {
                    send: {
                      op: "command",
                      id: 2,
                      device: "pair",
                      command: "run_pair",
                      args: { left_deg: inner!, right_deg: outer!, speed_pct },
                    },
                  },
                  ...beats(7),
                  // `completed`, or `timeout` for the longest ones
                  { expect: { id: 2, ok: true } },
                  { send: { op: "read", id: 3, device: "left", channels: ["stalled"] } },
                  { expect: { id: 3, result: { readings: [{ value: false }] } } },
                  { send: { op: "read", id: 4, device: "right", channels: ["stalled"] } },
                  { expect: { id: 4, result: { readings: [{ value: false }] } } },
                ],
              });
            }
  });

  test("a blocked wheel too slow for one motion is found out in the next", () => {
    const arc = (id: number): Step => ({
      send: {
        op: "command",
        id,
        device: "pair",
        command: "run_pair",
        args: { left_deg: 40, right_deg: 600, speed_pct: 8 },
      },
    });
    return run({
      name: "slow and blocked",
      config: blind,
      steps: [
        ...hello,
        { expect: { id: 1, ok: true } },
        { world: { block: "left" } },
        arc(2),
        ...beats(7),
        { expect: { id: 2, result: { reason: "timeout", measured: { left_deg: 0 } } } },
        arc(3),
        ...beats(3),
        { expect: { id: 3, result: { reason: "stalled", ms: { min: 300, max: 1500 } } } },
      ],
    });
  });

  test("a wheel that rocks within a slot is not overdue", () => {
    const rock = (id: number): Step[] => [
      {
        send: {
          op: "command",
          id,
          device: "left",
          command: "run_time",
          args: { ms: 200, speed_pct: id % 2 ? 5 : -5 },
        },
      },
      { advance_ms: 190 },
      { send: { op: "read", id: 100 + id, device: "left", channels: ["power_pct"] } },
      { expect: { id: 100 + id, result: { readings: [{ value: { min: -25, max: 25 } }] } } },
      { advance_ms: 100 },
      { expect: { id } },
    ];
    return run({
      name: "rocking",
      config: car,
      steps: [
        ...hello,
        { expect: { id: 1, ok: true } },
        { world: { block: "left" } },
        ...[2, 3, 4, 5, 6, 7, 8].flatMap(rock),
      ],
    });
  });

  test("a stopped rotation does not wait for a robot that still turns", () =>
    run({
      name: "stop on a turntable",
      config: car,
      steps: [
        ...hello,
        { expect: { id: 1, ok: true } },
        { send: { op: "command", id: 2, device: "pair", command: "rotate", args: { angle_deg: 360, speed_pct: 30 } } },
        { advance_ms: 400 },
        { world: { spin_deg_s: 40 } },
        { send: { op: "stop", id: 3 } },
        { advance_ms: 250 },
        { expect: { id: 2, result: { reason: "preempted" } } },
        { expect: { id: 3, result: { motors_stopped: true } } },
      ],
    }));

  test("a wheel that somebody keeps turning bounds the reversing brake to 200 ms and the stop to 800 ms", () => {
    const power = (id: number, value: Json): Step[] => [
      { send: { op: "read", id, device: "left", channels: ["power_pct"] } },
      { expect: { id, result: { readings: [{ value }] } } },
    ];
    const left = (id: number, command: string, args: Fields): Step => ({
      send: { op: "command", id, device: "left", command, args },
    });
    return run({
      name: "pushed",
      config: car,
      steps: [
        ...hello,
        { expect: { id: 1, ok: true } },
        left(2, "run_time", { ms: 200, speed_pct: -30, brake: false }),
        { advance_ms: 210 },
        { expect: { id: 2 } },
        { world: { pushed_deg_s: -600 } },
        left(3, "run_degrees", { degrees: 360, speed_pct: 30 }),
        { advance_ms: 190 },
        ...power(4, 0),
        { advance_ms: 20 },
        ...power(5, { min: 15, max: 100 }),
        { send: { op: "stop", id: 6 } },
        { advance_ms: 790 },
        { expect: { id: 3, result: { reason: "preempted" } } },
        { expect_nothing: true },
        { advance_ms: 20 },
        { expect: { id: 6, result: { motors_stopped: false } } },
      ],
    });
  });

  const angle = (id: number, value: Json): Step[] => [
    { send: { op: "read", id, device: "gyro", channels: ["angle_deg"] } },
    { expect: { id, result: { readings: [{ value }] } } },
  ];
  test("a slow turn of a robot whose wheels are still is a turn, not a bias", () =>
    run({
      name: "turntable",
      config: car,
      steps: [
        ...hello,
        { expect: { id: 1, ok: true } },
        { world: { spin_deg_s: 2 } },
        ...beats(10),
        ...angle(2, { near: 10, tol: 0.5 }),
      ],
    }));

  test("the heading does not guess what happened while the gyro was silent", () =>
    run({
      name: "hole",
      config: car,
      steps: [
        ...hello,
        { expect: { id: 1, ok: true } },
        { world: { spin_deg_s: 40 } },
        ...beats(1),
        { world: { gyro: "silent" } },
        { advance_ms: 250 },
        { world: { gyro: "ok" } },
        ...beats(1),
        ...angle(2, { near: 40, tol: 1 }),
      ],
    }));

  test("a robot that spins steadily when it connects does not take its rate for the bias", () =>
    run({
      name: "spinning",
      config: car,
      steps: [
        { world: { spin_deg_s: 40 } },
        { send: { op: "hello", id: 1, config: "$config" } },
        { advance_ms: 950 },
        { expect: { id: 1, result: { warnings: [{ contains: "still" }] } } },
        ...angle(2, null),
      ],
    }));

  test("a gyro that was silent for most of a window has not found its bias", () =>
    run({
      name: "few samples",
      config: car,
      steps: [
        { send: { op: "hello", id: 1, config: "$config" } },
        { advance_ms: 100 },
        { world: { gyro: "silent" } },
        { advance_ms: 380 },
        { world: { gyro: "ok" } },
        { advance_ms: 150 },
        { expect_nothing: true },
        { advance_ms: 500 },
        { expect: { id: 1, result: { warnings: [] } } },
      ],
    }));

  const macOf = (token: string, line: string | null) =>
    createHmac("sha256", token)
      .update((JSON.parse(line ?? "{}") as { nonce: string }).nonce)
      .digest("hex");
  const answers = async (peer: HostPeer) => {
    const lines: string[] = [];
    for (let line = await peer.next(); line !== null; line = await peer.next()) lines.push(line);
    return lines.join("\n");
  };

  test("a mac wrong in one character, whichever, is wrong", async () => {
    for (let at = 0; at < 64; at++) {
      const peer = new HostPeer(program, "tcp");
      const mac = macOf(TEST_TOKEN, await peer.next());
      const wrong = mac.slice(0, at) + (mac[at] === "0" ? "1" : "0") + mac.slice(at + 1);
      await peer.send(JSON.stringify({ op: "hello", id: 1, mac: wrong, config: car }));
      expect(await answers(peer)).toContain("unauthorized");
      await peer.close();
    }
  });

  test("a token longer than a SHA-256 block opens the board, and no hello is taken while it is stored", async () => {
    for (const length of [64, 65, 128]) {
      const token = "t".repeat(length);
      const peer = new HostPeer(program, "serial");
      const given = { ssid: "example", password: "", name: "car", token };
      await peer.send(JSON.stringify({ op: "provision", id: 1, ...given }));
      await peer.send(JSON.stringify({ op: "hello", id: 2, config: car }));
      expect(await answers(peer)).toContain('"busy"');
      await peer.advance(100);
      expect(await answers(peer)).toContain('"provisioned":true');
      await peer.world('{"client":"a"}');
      await peer.send(JSON.stringify({ op: "hello", id: 3, mac: macOf(token, await peer.next()), config: car }));
      await peer.advance(800);
      expect(await answers(peer)).toContain('"id":3,"ok":true');
      await peer.close();
    }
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
