// `--ev3`: a LEGO EV3 on stock firmware, over USB. The real Ev3Provider talks through the bridge page's socket; its
// runtime is built each time the page opens an EV3.
import { EV3_USB_LOOP_RATE_HZ, Ev3Provider } from "../../../../packages/driver-ev3/provider";
import type { RobotFile } from "../../../../packages/driver-ev3/robot-file";
import type { Transport } from "../../../../packages/driver-ev3/transport";
import type { Provider } from "../../../../packages/protocol/types";
import { createRuntime, type LocalRuntime } from "../../../../packages/runtime/runtime";
import { buildBridgePage } from "../../../robot-page/bridge-build";
import { greet } from "../attach";
import { serveBridge } from "../hid-bridge";
import { DEFAULT_PORT, EXAMPLE_ROBOT } from "../inputs";
import type { LocalRobot } from "../robot";
import type { Driver, HardwareSource } from "./driver";
import { EV3_FAMILY } from "./ev3-family";

export interface Ev3Source extends HardwareSource {
  source: "ev3";
  robot: RobotFile;
}

/** The runtime of a stock-firmware EV3 reached through `transport` (the bridge page's socket, or a fake brick). */
export function ev3Runtime(s: Ev3Source, transport: Transport, lent: Provider[] = []): LocalRuntime {
  const { pair, hardware } = s.robot;
  const profile = { ...s.robot.profile, id: s.id };
  return createRuntime({
    profile,
    providers: [
      (limits) =>
        new Ev3Provider(transport, { limits, hardware, pair, roles: profile.roles, loopRateHz: EV3_USB_LOOP_RATE_HZ }),
      ...lent,
    ],
  });
}

export const ev3: Driver<Ev3Source> = {
  id: "ev3",
  family: EV3_FAMILY,
  help: {
    flags: `\
  --ev3 [robot.json]             a stock-firmware EV3 on USB, lent by a page in Chrome or Edge (WebHID)
    --port <n>                   port of that page on 127.0.0.1 (default ${DEFAULT_PORT})`,
    config: `{"source": "ev3", "robot": path, "id"?: s}`,
  },
  example: EXAMPLE_ROBOT,
  flags: {},
  fromFlags: () => ({}),
  fields: [],
  fromEntry: () => ({}),
  single: "one stock-firmware EV3 per process: the page lends one brick",
  page: { what: "the EV3 bridge page, --port" },
  browser: "--ev3 needs one: WebHID, the USB link of a stock EV3, runs in Chrome and Edge only.",
  async attach(s, c) {
    const page = c.page ?? (await buildBridgePage());
    let robot!: LocalRobot;
    // attach and detach are serialized: a page that flaps must not interleave two handshakes
    let chain: Promise<void> = Promise.resolve();
    const bridge = serveBridge(page, c.port, {
      onDevice(transport, info) {
        chain = chain.then(async () => {
          robot.detach("the page opened an EV3 again");
          try {
            await robot.attach(ev3Runtime(s, transport, c.lent));
            c.log("ev3_ready", { robot_id: s.id, ...info });
            await greet(robot, EV3_FAMILY.screen, c.log);
          } catch (e) {
            c.log("ev3_attach_failed", { robot_id: s.id, error: (e as Error).message });
          }
        });
      },
      onGone(why) {
        chain = chain.then(() => {
          robot.detach(why);
          c.log("ev3_gone", { robot_id: s.id, why });
        });
      },
    });
    robot = c.robot(
      `Ask the person at this computer to open ${bridge.url} in Chrome or Edge, plug the EV3 in over USB, turn it on and press "Connect EV3".`,
    );
    return {
      robot,
      bridge,
      close: () => bridge.stop(),
      notice: `to lend the EV3, open ${bridge.url} in Chrome or Edge and press "Connect EV3"`,
    };
  },
};
