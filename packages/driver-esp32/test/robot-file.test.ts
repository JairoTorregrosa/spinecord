// The ESP32's part of a robot file: what it takes, and what it refuses by the file's and the field's name.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { transcripts, type Fields } from "../../../firmware/esp32/conformance/run";
import { pinWarnings, readBoardConfig, type BoardConfig } from "../src/board-config";
import { boardConfig, parseAddress, parseEsp32File, showAddress } from "../src/robot-file";

const CAR = JSON.parse(
  readFileSync(join(import.meta.dir, "..", "..", "..", "deployments", "example", "robots", "car.json"), "utf8"),
);
const parse = (edit: (raw: any) => void = () => {}) => {
  const raw = structuredClone(CAR);
  edit(raw);
  return parseEsp32File(raw, "my car.json");
};

describe("the example car", () => {
  test("is wired as the firmware's README and transcripts say", () => {
    const wiring = transcripts().find((t) => t.name === "opening-serial")!.config as Fields;
    const file = parse();
    expect(JSON.parse(JSON.stringify(file.hardware))).toEqual(wiring.hardware as any);
    expect(file.pair).toEqual(wiring.pair as any);
  });
  test("tells the board its limits, its pair and the gyro its heading comes from", () => {
    const file = parse();
    expect(boardConfig(file, file.profile)).toEqual({
      bounds: { max_speed_pct: 40, max_op_ms: 3000 },
      hardware: file.hardware,
      pair: { left: "left", right: "right" },
      heading: "gyro",
    });
    expect(file.address).toEqual({ host: "car.local", port: 8770 });
  });
  test("a heading named by its device id is the same, and one of another provider is not the board's", () => {
    const own = parse((r) => (r.profile.drivetrain.heading.device = "esp32.gyro"));
    expect(boardConfig(own, own.profile).heading).toBe("gyro");
    const other = parse((r) => (r.profile.drivetrain.heading.device = "phone.compass"));
    expect(boardConfig(other, other.profile).heading).toBeUndefined();
    const short = parse((r) => (r.profile.limits.max_command_ms = 800));
    expect(boardConfig(short, short.profile).bounds.max_op_ms).toBe(800);
  });
});

test("a robot with nothing but a motor is one too", () => {
  const file = parse((r) => {
    delete r.pair;
    delete r.address;
    delete r.profile.drivetrain;
    delete r.hardware.motors.right;
    r.hardware.sensors = {};
    r.profile.roles = {};
  });
  expect(file).not.toHaveProperty("pair");
  expect(file).not.toHaveProperty("address");
});

describe("refused, naming the file and the field", () => {
  const cases: [string, (r: any) => void, string][] = [
    ["no hardware", (r) => delete r.hardware, "hardware: expected an object"],
    ["no sensors", (r) => delete r.hardware.sensors, "hardware.sensors: expected an object"],
    [
      "a pin of the flash",
      (r) => (r.hardware.motors.left.in1 = 6),
      "hardware.motors.left.in1: GPIO 6 belongs to the flash memory",
    ],
    ["an output that is input only", (r) => (r.hardware.motors.left.in2 = 36), "left.in2: GPIO 36 is input only"],
    ["a pin twice", (r) => (r.hardware.sensors.front.trig = 25), "sensors.front.trig: GPIO 25 is used twice"],
    [
      "no rated speed",
      (r) => delete r.hardware.motors.right.rated_deg_s,
      "hardware.motors.right.rated_deg_s: expected",
    ],
    ["a typo", (r) => (r.hardware.motors.left.gear = 3), 'hardware.motors.left: unknown field "gear"'],
    ["another sensor", (r) => (r.hardware.sensors.front.type = "vl53l0x"), 'front.type: expected "hc-sr04"'],
    ["a pair of nobody", (r) => (r.pair.right = "rihgt"), "pair.right: names no motor"],
    [
      "a name no device id takes",
      (r) => (r.hardware.sensors["rear-left"] = { type: "digital", pin: 4 }),
      'hardware.sensors names a device "rear-left"',
    ],
    ["a role of a device it has not", (r) => (r.profile.roles.arm = "esp32.arm"), "profile.roles.arm names esp32.arm"],
    [
      "a heading without a gyro",
      (r) => (r.profile.drivetrain.heading.device = "front"),
      "profile.drivetrain.heading must be",
    ],
    [
      "a heading that is not an angle",
      (r) => (r.profile.drivetrain.heading.channel = "rate_deg_s"),
      "profile.drivetrain.heading must be",
    ],
    [
      "a heading of a device it has not",
      (r) => (r.profile.drivetrain.heading.device = "esp32.compass"),
      "profile.drivetrain.heading.device names esp32.compass",
    ],
    ["another pair device", (r) => (r.profile.drivetrain.pair_device = "ev3.pair"), 'pair_device must be "esp32.pair"'],
    [
      "motors turned around in the profile",
      (r) => (r.profile.drivetrain.forward_sign = -1),
      "profile.drivetrain.forward_sign must be 1",
    ],
    ["a drivetrain without a pair", (r) => delete r.pair, "profile.drivetrain needs `pair`"],
    ["too fast", (r) => (r.profile.limits.max_speed_pct = 120), "profile.limits.max_speed_pct must be 1 to 100"],
    ["no address", (r) => (r.address = "http://car.local"), "address must be <host>"],
  ];
  for (const [what, edit, why] of cases)
    test(what, () => {
      expect(() => parse(edit)).toThrow(why);
      expect(() => parse(edit)).toThrow("my car.json: ");
    });
});

test("the board's own checks and this driver's are the same words", () => {
  // the transcripts bad-config and bad-pins hold the firmware and the emulator to these; here, that a file gets them
  for (const t of transcripts().filter((x) => /^bad-(config|pins)$/.test(x.name)))
    for (const [i, step] of t.steps.entries()) {
      const next = t.steps[i + 1];
      if (!("send" in step) || step.send.op !== "hello" || step.send.config === "$config") continue;
      if (!next || !("expect" in next) || next.expect.code !== "misconfigured") continue;
      const said = (next.expect.message as { contains?: string }).contains ?? "";
      expect(() => readBoardConfig(step.send.config, { serial: (t.transport ?? "serial") === "serial" })).toThrow(said);
    }
});

test("the longest hello a robot file makes fits in the 2048 bytes the board takes", () => {
  const long = (name: string) => name.padEnd(24, "x");
  const motors = [0, 2, 12, 14].map((in1, i) => [
    long(`motor${i}`),
    {
      in1,
      in2: [4, 5, 13, 15][i],
      encoder: { a: [34, 36, 38, 16][i], b: [35, 37, 39, 17][i], counts_per_rev: 100_000 },
      rated_deg_s: 99_999 + 1 / 3,
      min_duty_pct: 15 + 1 / 3,
      invert: false,
    },
  ]);
  const sensors = [18, 19, 21, 22, 23, 25, 26, 27].map((pin, i) => [
    long(`switch${i}`),
    { type: "digital", pin, pull: "down", active: "high" },
  ]);
  const config = readBoardConfig(
    {
      bounds: { max_speed_pct: 40 + 1 / 3, max_op_ms: 3000 },
      hardware: {
        motors: Object.fromEntries(motors),
        sensors: Object.fromEntries(sensors),
        battery: { pin: 32, ratio: 4 + 1 / 3, low_v: 6 + 1 / 3 },
      },
      pair: { left: long("motor0"), right: long("motor1") },
    },
    { serial: false },
  );
  const line = JSON.stringify({ op: "hello", id: Number.MAX_SAFE_INTEGER, mac: "0".repeat(64), config });
  expect(Buffer.byteLength(line)).toBeLessThan(2048);
});

test("pins that change something else are warned of", () => {
  const c = structuredClone(CAR);
  c.hardware.motors.left.in1 = 5;
  c.hardware.sensors.front.trig = 1;
  const config: BoardConfig = { bounds: { max_speed_pct: 40, max_op_ms: 3000 }, hardware: c.hardware };
  expect(pinWarnings(config)).toEqual([
    "GPIO 1 is the USB serial port: it is off until the board restarts",
    "GPIO 5 is a strapping pin: its level at power-on changes how the board starts",
  ]);
});

test("addresses", () => {
  const at = (v: unknown) => showAddress(parseAddress(v, "--address"));
  expect(at("car.local")).toBe("car.local:8770");
  expect(at("192.168.1.40:9000")).toBe("192.168.1.40:9000");
  expect(at("[fe80::1]:9000")).toBe("[fe80::1]:9000");
  for (const bad of ["", "a b", "car:0", "car:99999", "tcp://car", "car/", 7, undefined])
    expect(() => at(bad)).toThrow("--address must be <host> or <host>:<port>");
});
