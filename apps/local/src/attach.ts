// What every driver's adapter does with a robot on hardware: keep it attached through links that close, and show its
// name on its screen once it is online.
import { RuntimeError } from "../../../packages/protocol/types";
import type { LocalRuntime } from "../../../packages/runtime/runtime";
import type { LocalRobot } from "./robot";

export type Log = (ev: string, fields?: Record<string, unknown>) => void;

/**
 * A robot the person named shows its name on `screen` (its family's, driver.ts) when it comes online, through the
 * same call a model makes (so its state machine sees it). A robot without a name or without that screen is left
 * alone, and a screen that refuses (the robot came online in fault) is logged and changes nothing else.
 */
export async function greet(robot: LocalRobot, screen: string | undefined, log: Log): Promise<void> {
  if (robot.name === null || screen === undefined) return;
  const device = robot
    .runtime()
    ?.devices()
    .find((d) => d.id === screen);
  if (!device?.commands.some((c) => c.name === "text")) return;
  try {
    await robot.call("command_device", { device: screen, command: "text", args: { lines: [robot.name] } });
  } catch (e) {
    log("greet_failed", { robot_id: robot.id, error: (e as Error).message });
  }
}
/** One link to a robot's hardware: the runtime that talks through it, and the news that it closed. */
export interface HardwareLink {
  runtime: LocalRuntime;
  onClose(cb: (reason: string) => void): void;
  /** The robot is well, and this link has ended or never held because another server drives it. */
  taken?(): boolean;
  close(): Promise<void>;
}
/**
 * Keeps a robot attached through links that can close. `connect` opens one and resolves when the robot is online
 * through it. `start` does the same without being waited for: the robot stays offline while the attempt runs, and
 * an attempt that fails is followed by the next. A link that closes, during the handshake or after it, puts the
 * robot offline, and a new one is opened every `reconnectMs` until one holds. `open` may do what a link needs
 * first (copy a bridge to the brick); when it throws, the attempt failed. Logs `gone`, `ready` and `attach_failed`.
 */
export function keepAttached(
  robot: LocalRobot,
  open: () => HardwareLink | Promise<HardwareLink>,
  o: { log: Log; reconnectMs?: number; screen?: string },
): { connect(): Promise<void>; start(): void; end(): void; close(): Promise<void> } {
  // The link the robot is online through; null while the robot is offline.
  let live: HardwareLink | null = null;
  let ended = false;
  /** The latest attempt found the robot in the hands of another server. */
  let taken = false;
  let retry: ReturnType<typeof setTimeout> | null = null;
  /** One attempt nobody waits for: online and `ready`, or the reason in `list_robots` and the next attempt. */
  const attempt = (): void => {
    if (ended) return;
    connect().then(
      () => {
        if (!ended) o.log("ready");
      },
      (e: unknown) => {
        // a configuration the attempts cannot change by themselves (a bridge of another version on the brick)
        const person = e instanceof RuntimeError && e.code === "misconfigured";
        robot.attachFailed((e as Error).message, taken ? "taken" : person ? "person" : undefined);
        o.log("attach_failed", { error: (e as Error).message });
        again();
      },
    );
  };
  const again = (): void => {
    if (ended) return;
    retry = setTimeout(() => {
      retry = null;
      attempt();
    }, o.reconnectMs ?? 2000);
    retry.unref?.();
  };
  const connect = async (): Promise<void> => {
    taken = false;
    const link = await open();
    if (ended) return void (await link.close().catch(() => {}));
    let closed: string | null = null;
    link.onClose((reason) => {
      closed ??= reason;
      if (live !== link || ended) return;
      live = null;
      const lost = link.taken?.(); // asked first: the stop that detach sends opens the link anew
      robot.detach(`the link to the robot closed: ${reason}`);
      if (lost) robot.attachFailed(reason, "taken");
      o.log("gone", { why: reason });
      void link.close().catch(() => {});
      again();
    });
    try {
      await robot.attach(link.runtime);
    } catch (e) {
      taken = link.taken?.() ?? false;
      await link.close().catch(() => {});
      throw e;
    }
    // a link that closed while the handshake ran is not a link: the robot must not stay online through it
    if (closed !== null || ended) {
      if (closed !== null) robot.detach(`the link to the robot closed during the handshake: ${closed}`);
      await link.close().catch(() => {});
      if (closed !== null) throw new Error(`the link closed during the handshake: ${closed}`);
      return;
    }
    live = link;
    await greet(robot, o.screen, o.log);
  };
  return {
    connect,
    start: attempt,
    end() {
      ended = true;
      if (retry) clearTimeout(retry);
    },
    close: async () => void (await live?.close()),
  };
}
