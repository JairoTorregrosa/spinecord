// The mock keeps the contract of a Provider, as every driver must: the runtime's tests stand on it.
import { describe, expect, test } from "bun:test";
import { PROVIDER_CHECKS, runCheck, type ProviderRig } from "../protocol/conformance";
import { RuntimeError, type DeviceSpec } from "../protocol/types";
import { FakeClock } from "./clock";
import { MockProvider, type MockOptions } from "./mock";

const KINDS: Record<string, Partial<MockOptions>> = {
  "whole degrees, 250 ms operations": {},
  "18 degrees per count, rotate, 3 s operations, a 30 ms link": {
    resolution_deg: 18,
    rotate_ms: 3000,
    op_ms: 3000,
    latency_ms: 30,
    deg_s_per_pct: 12,
  },
};
const rig =
  (o: Partial<MockOptions>, change?: (p: MockProvider) => void) => (): ProviderRig & { mock: MockProvider } => {
    const clock = new FakeClock();
    const mock = new MockProvider({
      clock,
      gyro: { heading_per_wheel_deg: 6.5 / 13.8 },
      complete: true,
      max_speed_pct: 60,
      ...o,
    });
    change?.(mock);
    return {
      mock,
      provider: mock,
      now: () => clock.now(),
      sleep: (ms) => clock.sleep(ms),
      max_speed_pct: 60,
      slack_ms: 31,
      plant: {
        block: (on) => void (mock.jammed = on),
        closeLink: () => mock.closeLink(),
        silenceHeading: () => mock.silenceHeading(),
      },
    };
  };
for (const [name, o] of Object.entries(KINDS))
  describe(`the mock is a Provider: ${name}`, () => {
    for (const c of PROVIDER_CHECKS) test(c.name, () => runCheck(c, rig(o)));
  });

test("a machine that stalls during one operation does not fail the checks that compare speeds", async () => {
  const checks = PROVIDER_CHECKS.filter((c) => /speed limit holds|sets the speed/.test(c.name));
  expect(checks).toHaveLength(2);
  for (const c of checks) {
    let stalls = 1;
    const slow = rig({}, (m) => {
      const run = m.command.bind(m);
      m.command = (d, name, a, s) => run(d, name, a.speed_pct === 60 && stalls-- > 0 ? { ...a, speed_pct: 10 } : a, s);
    });
    await runCheck(c, slow);
    expect(stalls).toBeLessThan(0);
  }
});

// A suite nothing fails is worth nothing: each row breaks the mock in one way, and the check named must notice.
describe("the checks bite", () => {
  const COARSE = KINDS["18 degrees per count, rotate, 3 s operations, a 30 ms link"]!;
  type Command = MockProvider["command"];
  const around =
    (wrap: (run: Command, m: MockProvider) => Command) =>
    (m: MockProvider): void => {
      m.command = wrap(m.command.bind(m), m);
    };
  /** Changes the first device of a kind in the manifest. */
  const spec = (kind: string, change: (d: DeviceSpec) => DeviceSpec) => (m: MockProvider) => {
    const devices = m.devices.bind(m);
    m.devices = async () => (await devices()).map((d) => (d.kind === kind ? change(structuredClone(d)) : d));
  };
  const command = (d: DeviceSpec, name: string, change: object) => ({
    ...d,
    commands: d.commands.map((c) => (c.name === name ? { ...c, ...change } : c)),
  });
  const MANIFEST = "the manifest is valid";
  const GOES = "an operation goes where it is told";
  const EACH = "each wheel of a pair";
  const STEPS = "the encoders are read while an operation runs";
  const HEADING = "a heading read made before";
  const SILENT = "a heading sensor that falls silent";
  const SPEED = "speed_pct sets the speed";
  const BOUND = "an operation ends within its declared bound";
  const BLOCKED = "a blocked wheel does not outlast";
  const ONE = "one operation at a time";
  const ABORT = "an abort ends the operation";
  const STOP = "stop preempts what runs";
  const BRAKE = "brake{} stops a device";
  const ORDER = "calls are served in order";
  const READS = "reads change nothing";
  const BAD = "bad names and bad arguments";
  const LIMIT = "the profile's speed limit holds";
  const LINK = "a closed link";
  const BROKEN: [what: string, caught: string, change: (m: MockProvider) => void, o?: Partial<MockOptions>][] = [
    ["an id of another provider", MANIFEST, spec("gas", (d) => ({ ...d, id: "other.gas" }))],
    ["a pair without its brake", MANIFEST, () => {}, { pair_brake: false }],
    ["a motor without run_time", MANIFEST, spec("motor", (d) => ({ ...d, commands: d.commands.slice(0, 3) }))],
    [
      "a speed maximum over the profile's limit",
      MANIFEST,
      spec("motor_pair", (d) => {
        (d.commands[0]!.params.properties.speed_pct as { maximum: number }).maximum = 100;
        return d;
      }),
    ],
    [
      "a rotate bounded in degrees",
      MANIFEST,
      spec("motor_pair", (d) => command(d, "rotate", { bound: { kind: "degrees", params: ["angle_deg"], max: 360 } })),
      COARSE,
    ],
    [
      "a coarse encoder on operations bounded in degrees",
      MANIFEST,
      spec("motor_pair", (d) => ({ ...d, channels: d.channels.map((c) => ({ ...c, resolution: 18 })) })),
    ],
    [
      "a resolution of 0",
      MANIFEST,
      spec("motor_pair", (d) => ({ ...d, channels: d.channels.map((c) => ({ ...c, resolution: 0 })) })),
    ],
    ["wheels that turn the wrong way", GOES, (m) => void (m.reverseFromOp = 1)],
    ["wheels that slip under their encoders' target", GOES, (m) => void (m.slip = 0.4)],
    ["measured that repeats the request", GOES, (m) => Object.assign(m, { echo: true, slip: 0.8 })],
    [
      "a rotate that turns clockwise for a positive angle",
      GOES,
      around((run) => (d, c, a, s) => run(d, c, c === "rotate" ? { ...a, angle_deg: -Number(a.angle_deg) } : a, s)),
      COARSE,
    ],
    [
      "a brake that lets the wheels roll on",
      GOES,
      around((run, m) => async (...a) => {
        const r = await run(...a);
        void m["clock"].sleep(50).then(() => (m.left += 40));
        return r;
      }),
    ],
    [
      "a bound shorter than the operation",
      BOUND,
      spec("motor_pair", (d) => command(d, "run_pair", { bound: { kind: "ms", max: 1000 } })),
      COARSE,
    ],
    [
      "an operation cut at its bound that says completed",
      BOUND,
      around((run) => async (...a) => ({ ...(await run(...a)), reason: "completed" })),
    ],
    [
      "a blocked wheel that is waited for",
      BLOCKED,
      around((run, m) => async (...a) => {
        const r = await run(...a);
        if (m.jammed) await m["clock"].sleep(2000);
        return r;
      }),
    ],
    [
      "two operations on one device",
      ONE,
      around((run, m) => (...a) => {
        m["running"].clear();
        return run(...a);
      }),
    ],
    ["an abort nobody listens to", ABORT, around((run) => (d, c, a) => run(d, c, a, new AbortController().signal))],
    [
      "an aborted operation that says completed",
      ABORT,
      around((run) => async (...a) => {
        const r = await run(...a);
        return r.reason === "preempted" ? { ...r, reason: "completed" } : r;
      }),
    ],
    [
      "a stop that leaves the operation running",
      STOP,
      (m) => {
        m.stop = async () => ({ motors_stopped: true });
      },
    ],
    ["a stop slower than it declares", STOP, (m) => void (m.stopDelayMs = 150)],
    ["a stop that cannot be verified", STOP, (m) => void (m.stopVerified = false)],
    [
      "a brake{} that brakes nothing",
      BRAKE,
      around((run, m) => async (...a) => {
        const r = await run(...a);
        const roll = async () => {
          for (let i = 0; i < 20; i++, m.left += 5) await m["clock"].sleep(20);
        };
        if (a[2].brake === false) void roll();
        return r;
      }),
    ],
    [
      "a read that waits for the operation sent after it",
      ORDER,
      (m) => {
        const read = m.read.bind(m);
        m.read = async (...a) => {
          await m["clock"].sleep(20);
          return read(...a);
        };
      },
    ],
    [
      "a read that switches the mode unasked",
      READS,
      (m) => {
        const read = m.read.bind(m);
        m.read = (d, c) => read(d, c, { allow_mode_switch: true });
      },
    ],
    [
      "a null that does not say why",
      READS,
      (m) => {
        const read = m.read.bind(m);
        m.values.set("mock.gas.ppm", null);
        m.read = async (...a) => (await read(...a)).map((r) => ({ ...r, error: undefined }));
      },
    ],
    [
      "a read that ends the operation under way",
      READS,
      (m) => {
        const read = m.read.bind(m);
        m.read = (...a) => {
          for (const c of m["running"].values()) c.abort();
          return read(...a);
        };
      },
    ],
    [
      "an argument it does not know, ignored",
      BAD,
      around((run) => (d, c, a, s) => run(d, c, { ...a, nothing: undefined as never }, s)),
    ],
    [
      "a missing argument, guessed",
      BAD,
      around((run) => (d, c, a, s) => run(d, c, c === "run_pair" ? { left_deg: 0, ...a } : a, s)),
    ],
    [
      "a speed over the limit, obeyed",
      LIMIT,
      (m) => {
        const pair = m["specs"].find((d) => d.kind === "motor_pair")!;
        (pair.commands[0]!.params.properties.speed_pct as { maximum: number }).maximum = 1000;
      },
    ],
    [
      "left and right swapped",
      EACH,
      around(
        (run) => (d, c, a, s) =>
          run(d, c, c === "run_pair" ? { ...a, left_deg: a.right_deg!, right_deg: a.left_deg! } : a, s),
      ),
    ],
    [
      "right_deg ignored",
      EACH,
      around((run) => (d, c, a, s) => run(d, c, c === "run_pair" ? { ...a, right_deg: a.left_deg! } : a, s)),
    ],
    [
      "a coarse encoder that does not say so",
      STEPS,
      spec("motor_pair", (d) => ({ ...d, channels: d.channels.map((c) => ({ ...c, resolution: undefined })) })),
      COARSE,
    ],
    [
      "a read that waits for the running operation",
      STEPS,
      (m) => {
        const read = m.read.bind(m);
        m.read = async (...a) => {
          while (m["running"].size) await m["clock"].sleep(5);
          return read(...a);
        };
      },
    ],
    [
      "an abort lost in the first 40 ms",
      ABORT,
      around((run, m) => (d, c, a, s) => {
        const late = new AbortController();
        const t0 = m["clock"].now();
        if (s.aborted) late.abort();
        s.addEventListener("abort", () => m["clock"].now() - t0 > 40 && late.abort());
        return run(d, c, a, late.signal);
      }),
      COARSE,
    ],
    [
      "a gyro read overtaken by a later command",
      HEADING,
      (m) => {
        const read = m.read.bind(m);
        m.read = async (d, ...a) => {
          if (d === "mock.gyro") await m["clock"].sleep(60);
          return read(d, ...a);
        };
      },
    ],
    [
      "speed_pct ignored",
      SPEED,
      around(
        (run) => (d, c, a, s) =>
          run(d, c, "speed_pct" in a && Number(a.speed_pct) > 0 ? { ...a, speed_pct: 60 } : a, s),
      ),
    ],
    [
      "a rotate that does not measure the wheels",
      GOES,
      around((run) => async (d, c, a, s) => {
        const r = await run(d, c, a, s);
        return c === "rotate" ? { ...r, measured: { angle_deg: r.measured.angle_deg! } } : r;
      }),
      COARSE,
    ],
    [
      "a rotate that goes on without its heading sensor",
      SILENT,
      (m) => void (m.silenceHeading = () => void m.readErrors.set("mock.gyro.angle_deg", "no reply")),
      COARSE,
    ],
    [
      "a rotate that loses its heading sensor and does not say what it did",
      SILENT,
      around(
        (run) =>
          (...a) =>
            run(...a).catch((e: RuntimeError) => {
              throw new RuntimeError(e.code, e.message, e.retryable);
            }),
      ),
      COARSE,
    ],
    [
      "a closed link that answers the last values",
      LINK,
      (m) => {
        const read = m.read.bind(m);
        let last: Awaited<ReturnType<typeof read>> = [];
        m.read = (...a) =>
          read(...a).then(
            (r) => (last = r),
            () => last,
          );
      },
    ],
    [
      "a closed link that leaves the operation's result standing",
      LINK,
      around(
        (run) =>
          (...a) =>
            run(...a).catch(() => ({ requested: {}, measured: {}, clamped: false, reason: "preempted", ms: 0 })),
      ),
    ],
  ];
  for (const [what, caught, change, o] of BROKEN)
    test(what, async () => {
      const check = PROVIDER_CHECKS.find((c) => c.name.startsWith(caught))!;
      const make = rig(o ?? {}, change);
      const failure = await runCheck(check, make).then(
        () => "nothing",
        (e: Error) => e.message,
      );
      expect(failure).toStartWith("conformance: ");
    });
  test("every check has a provider it catches", () => {
    const named = new Set(BROKEN.map(([, caught]) => PROVIDER_CHECKS.find((c) => c.name.startsWith(caught))));
    expect(PROVIDER_CHECKS.filter((c) => !named.has(c)).map((c) => c.name)).toEqual([]);
  });
  test("a rig that lacks a control a check needs fails it, by name", async () => {
    const check = PROVIDER_CHECKS.find((c) => c.needs?.includes("closeLink"))!;
    const bare = () => ({ ...rig({})(), plant: {} });
    await expect(runCheck(check, bare)).rejects.toThrow("the rig has no plant.closeLink");
  });
});
