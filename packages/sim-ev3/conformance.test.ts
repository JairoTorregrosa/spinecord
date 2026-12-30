// The real Ev3Provider keeps the contract of a Provider, on the byte-level brick, in emulated time.
import { describe, test } from "bun:test";
import { EmulatedClock } from "../driver-ev3/fake";
import { EXAMPLE_EV3_HARDWARE, Ev3Provider } from "../driver-ev3/provider";
import type { Transport } from "../driver-ev3/transport";
import { PROVIDER_CHECKS, runCheck, type ProviderRig } from "../protocol/conformance";
import { config, EXAMPLES, quietWorld } from "../sim-world/testkit";
import { LARGE_DEG_S, MEDIUM_DEG_S, SimBrick } from "./brick";
import { DRIVETRAIN } from "./testkit";

const LIMIT = 60;
function rig(): ProviderRig {
  const clock = new EmulatedClock();
  const world = quietWorld(EXAMPLES.lineOval, { boxes: [] });
  const brick = new SimBrick({ world, drivetrain: DRIVETRAIN, now: clock.now });
  // one round trip of a USB cable, and a cable that can be pulled
  let pulled = false;
  const cable: Transport = {
    send: async (packet) => {
      if (!pulled) {
        const reply = await brick.send(packet);
        await clock.sleep(2);
        if (!pulled) return reply;
      }
      throw new Error("the cable was pulled");
    },
  };
  return {
    provider: new Ev3Provider(cable, {
      limits: { max_speed_pct: LIMIT, max_command_ms: 15000 },
      hardware: EXAMPLE_EV3_HARDWARE,
      pair: { left: DRIVETRAIN.left, right: DRIVETRAIN.right },
      degPerSecAt100: LARGE_DEG_S,
      mediumDegPerSecAt100: MEDIUM_DEG_S,
      now: clock.now,
      sleep: clock.sleep,
    }),
    now: clock.now,
    sleep: clock.sleep,
    max_speed_pct: LIMIT,
    slack_ms: 60, // a poll and the exchanges of the brake
    plant: {
      // a box across the way, touching the front: a build that does not say what it weighs stalls against it
      block: (on) => {
        const { x, y } = world.pose;
        const box = { x: x + config().body.front_cm + 0.01, y: y - 20, w: 10, h: 40 };
        world.setObstacles(on ? [box] : []);
      },
      closeLink: () => void (pulled = true),
    },
  };
}

describe("Ev3Provider on SimBrick is a Provider", () => {
  for (const c of PROVIDER_CHECKS) test(c.name, () => runCheck(c, rig));
});
