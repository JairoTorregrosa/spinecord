// The real Ev3devProvider keeps the contract of a Provider, on the real bridge over a fake sysfs tree whose motors
// turn. Real time: the bridge is a process.
import { describe, test } from "bun:test";
import { PROVIDER_CHECKS, runCheck, type ProviderRig } from "../../protocol/conformance";
import { Ev3devProvider, EXAMPLE_EV3DEV_HARDWARE } from "../src/provider";
import { FakeBrick, findPython } from "./fake-brick";

// The bridge only ever runs on the brick (Linux); on Windows a file that is open cannot be replaced, so the fake
// tree cannot behave like sysfs there.
const python = process.platform === "win32" ? null : findPython();
if (!python) console.warn("SKIPPED: the conformance checks of Ev3devProvider run its bridge with a local Python 3.");

const LIMIT = 60;
const OP_MS = 600; // long enough for half of it to be under way on a loaded machine
function rig(): ProviderRig {
  const brick = new FakeBrick({
    motors: [{ port: "A" }, { port: "B" }, { port: "C" }],
    sensors: [
      { port: 2, driver: "lego-ev3-gyro", mode: "GYRO-ANG", modes: ["GYRO-ANG", "GYRO-RATE"], values: [90] },
      { port: 3, driver: "lego-ev3-us", mode: "US-DIST-CM", modes: ["US-DIST-CM"], values: [2550], decimals: 1 },
    ],
    battery_uv: 7654321,
  });
  const shafts = [0, 1, 2].map((i) => brick.turnMotor(i));
  const provider = new Ev3devProvider(brick.transport(python!), {
    maxOpMs: OP_MS,
    limits: { max_speed_pct: LIMIT, max_command_ms: 15000 },
    hardware: EXAMPLE_EV3DEV_HARDWARE,
    pair: { left: "B", right: "C" },
  });
  return {
    provider,
    now: () => performance.now(),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    max_speed_pct: LIMIT,
    slack_ms: 400, // a process and a file system on a shared machine
    plant: {
      block: (on) => shafts.forEach((s) => s.block(on)),
      closeLink: () => provider.close(),
    },
    close: async () => {
      await provider.close();
      shafts.forEach((s) => s.stop());
      brick.dispose();
    },
  };
}

describe("Ev3devProvider on the fake brick is a Provider", () => {
  for (const c of PROVIDER_CHECKS) test.skipIf(!python)(c.name, () => runCheck(c, rig), 20_000);
});
