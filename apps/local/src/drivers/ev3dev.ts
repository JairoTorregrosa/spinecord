// `--ev3dev`: a LEGO EV3 running ev3dev, over the system ssh client. The robot starts offline and is connected in the
// background, at start and each time the link closes, until a link holds.
import { accessSync, constants, statSync } from "node:fs";
import type { RobotFile } from "../../../../packages/driver-ev3/robot-file";
import { Ev3devProvider, type Ev3devHardware } from "../../../../packages/driver-ev3dev/src/provider";
import { SshLineTransport, installBridge, type SshOptions } from "../../../../packages/driver-ev3dev/src/ssh";
import { createRuntime } from "../../../../packages/runtime/runtime";
import { keepAttached } from "../attach";
import { EXAMPLE_ROBOT, int, isObj } from "../inputs";
import type { Driver, HardwareSource, OptionsContext } from "./driver";
import { EV3_FAMILY } from "./ev3-family";

export interface Ev3devSource extends HardwareSource {
  source: "ev3dev";
  robot: RobotFile;
  hardware: Ev3devHardware;
  ssh: SshOptions;
  installBridge: boolean;
}

/** A private key ssh is told to use. Checked here: without the file, ssh itself goes on with its default keys. */
function keyFile(where: string, path: string): string {
  try {
    if (!statSync(path).isFile()) throw new Error("not a file");
    accessSync(path, constants.R_OK);
  } catch (e) {
    throw new Error(`${where}: cannot read ${path}: ${(e as Error).message}`, { cause: e });
  }
  return path;
}

function ev3devHardware({ where, robot, raw }: OptionsContext): Ev3devHardware {
  const file = robot as RobotFile; // parsed by EV3_FAMILY
  const speech = isObj(raw) && isObj(raw.hardware) ? raw.hardware.speech_volume_pct : undefined;
  if (typeof speech !== "number" || !(speech >= 1 && speech <= 100))
    throw new Error(
      `${where}: hardware.speech_volume_pct is required for an ev3dev brick (1..100), got ${JSON.stringify(speech)}`,
    );
  return {
    low_battery_v: file.hardware.low_battery_v,
    max_tone_ms: file.hardware.max_tone_ms,
    speech_volume_pct: speech,
    ...(file.hardware.ir_channel === undefined ? {} : { ir_channel: file.hardware.ir_channel }),
  };
}
/** "user@host" or "user@host:port". The driver checks the characters of each part. */
export function parseSshTarget(where: string, target: string): SshOptions {
  const m = target.match(/^([^@\s]+)@([^@\s:]+)(?::(\d+))?$/);
  if (!m) throw new Error(`${where} must look like user@host or user@host:port, got ${target}`);
  return { user: m[1]!, host: m[2]!, ...(m[3] ? { port: int(`${where} port`, m[3], 1, 65535) } : {}) };
}

export const ev3dev: Driver<Ev3devSource> = {
  id: "ev3dev",
  family: EV3_FAMILY,
  help: {
    flags: `\
  --ev3dev [robot.json]          an EV3 running ev3dev, over ssh; a brick that is off or out of reach is
                                 listed offline and connected as soon as it answers
    --ssh <user@host[:port]>     where it is (required with --ev3dev); ssh must connect with a key, without
                                 asking for a password or about the host key
    --ssh-key <file>             private key file, which must exist (default: ssh's own keys and agent)
    --install-bridge             copy the bridge to the brick before connecting`,
    config: `{"source": "ev3dev", "robot": path, "id"?: s, "install_bridge"?: bool,
                                    "ssh": {"host": s, "user": s, "port"?: n, "identity_file"?: path}}`,
  },
  example: EXAMPLE_ROBOT,
  flags: { ssh: { type: "string" }, "ssh-key": { type: "string", path: true }, "install-bridge": { type: "boolean" } },
  fromFlags(flags, c) {
    if (flags.ssh === undefined) throw new Error("--ev3dev needs --ssh <user@host>");
    const key = flags["ssh-key"];
    return {
      hardware: ev3devHardware(c),
      ssh: {
        ...parseSshTarget(c.at("ssh"), String(flags.ssh)),
        ...(key !== undefined ? { identityFile: keyFile(c.at("ssh-key"), c.path(key, "ssh-key")) } : {}),
      },
      installBridge: flags["install-bridge"] === true,
    };
  },
  fields: ["ssh", "install_bridge"],
  fromEntry({ ssh, install_bridge }, c) {
    if (!isObj(ssh) || typeof ssh.host !== "string" || typeof ssh.user !== "string")
      throw new Error(`${c.at("ssh")} must be {"host": string, "user": string, "port"?, "identity_file"?}`);
    if (install_bridge !== undefined && typeof install_bridge !== "boolean")
      throw new Error(`${c.at("install_bridge")} must be true or false`);
    const key = ssh.identity_file;
    return {
      hardware: ev3devHardware(c),
      ssh: {
        host: ssh.host,
        user: ssh.user,
        ...(ssh.port !== undefined ? { port: int(c.at("ssh.port"), ssh.port, 1, 65535) } : {}),
        ...(key !== undefined
          ? { identityFile: keyFile(c.at("ssh.identity_file"), c.path(key, "ssh.identity_file")) }
          : {}),
      },
      installBridge: install_bridge === true,
    };
  },
  attach(s, c) {
    const robot = c.robot(
      `Check that the brick is on and that "ssh ${s.ssh.user}@${s.ssh.host}" connects from this computer without asking for a password or about the host key; this server keeps trying by itself.`,
    );
    // --install-bridge: part of every attempt until one copy has succeeded, so a brick that is off at start
    // gets its bridge when it answers
    let bridgeToInstall = s.installBridge;
    const { pair } = s.robot;
    const profile = { ...s.robot.profile, id: s.id };
    const link = keepAttached(
      robot,
      async () => {
        if (bridgeToInstall) {
          c.log("bridge_installed", { robot_id: s.id, ...(await installBridge(s.ssh)) });
          bridgeToInstall = false;
        }
        const transport = new SshLineTransport(s.ssh);
        let provider!: Ev3devProvider;
        const runtime = createRuntime({
          profile,
          providers: [
            (limits) => {
              provider = new Ev3devProvider(transport, { limits, hardware: s.hardware, pair, roles: profile.roles });
              return provider;
            },
            ...c.lent,
          ],
        });
        // the ssh process ended: the brick, the network or the bridge went away
        return { runtime, onClose: (cb) => transport.onClose(cb), close: () => provider.close() };
      },
      {
        log: (ev, fields) => c.log(`ev3dev_${ev}`, { robot_id: s.id, ...fields }),
        reconnectMs: c.reconnectMs,
        screen: EV3_FAMILY.screen,
      },
    );
    link.start();
    return { robot, end: link.end, close: link.close };
  },
};
