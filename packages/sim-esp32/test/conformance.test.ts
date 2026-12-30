// The real Esp32Provider keeps the contract of a Provider, on the emulated board in a world, in emulated time.
import { afterEach, describe, test } from "bun:test";
import { PROVIDER_CHECKS, runCheck, type ProviderRig } from "../../protocol/conformance";
import { LIMIT, onSim, TestClock } from "../testkit";

afterEach(TestClock.stopAll);
async function rig(): Promise<ProviderRig> {
  const { clock, sim, link, provider } = onSim();
  await provider.devices();
  return {
    provider,
    now: clock.now,
    sleep: clock.sleep,
    max_speed_pct: LIMIT,
    slack_ms: 420, // a brake waits up to 150 ms for the encoders, a turn 400 ms for the gyro; and a pump of the emulator
    plant: {
      block: (on) => {
        const { x, y } = sim.world.pose;
        const box = { x: x + sim.world.cfg.body.front_cm + 0.01, y: y - 20, w: 10, h: 40 };
        sim.world.setObstacles(on ? [box] : []);
      },
      silenceHeading: () => sim.silenceGyro(true),
      closeLink: async () => {
        link.open = () => Promise.reject(new Error("no connection"));
        await link.close();
      },
    },
    close: () => provider.close(),
  };
}

describe("Esp32Provider on SimEsp32 is a Provider", () => {
  for (const c of PROVIDER_CHECKS) test(c.name, () => runCheck(c, rig));
});
