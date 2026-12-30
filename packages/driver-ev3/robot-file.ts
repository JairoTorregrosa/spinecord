// The robot file of an EV3 (deployments/<name>/robots/<robot>.json): what an EV3 provider needs beyond the part every
// family shares (packages/protocol/robot-file.ts). One shape and one validator for everything
// that builds an Ev3Provider from data (a twin, a stock EV3 behind the bridge page). Pure: no I/O.
import { fieldReaders, parseProfile, type RobotFileBase } from "../protocol/robot-file";
import type { OutputPort } from "./encode";
import { IR_CHANNELS, type Ev3Hardware, type IrChannel } from "./provider";

export interface RobotFile extends RobotFileBase {
  /** Ports of the synced motor pair `<id>.pair`. Absent: the robot has no pair, and no such device is announced. */
  pair?: { left: OutputPort; right: OutputPort };
  hardware: Ev3Hardware;
}

/** Validates a robot file. `where` prefixes every message (the path it was read from). */
export function parseRobotFile(json: unknown, where: string): RobotFile {
  const { fail, obj, positive } = fieldReaders(where);
  const port = (v: unknown, field: string): OutputPort =>
    v === "A" || v === "B" || v === "C" || v === "D"
      ? v
      : fail(field, `must be a motor port A, B, C or D, got ${JSON.stringify(v)}`);

  const root = obj(json, "the file");
  let pair: RobotFile["pair"];
  if (root.pair !== undefined) {
    const pairIn = obj(root.pair, "pair");
    pair = { left: port(pairIn.left, "pair.left"), right: port(pairIn.right, "pair.right") };
    if (pair.left === pair.right) fail("pair", `needs two different ports, got ${pair.left} twice`);
  }

  const hw = obj(root.hardware, "hardware");
  const hardware: Ev3Hardware = {
    low_battery_v: positive(hw.low_battery_v, "hardware.low_battery_v"),
    max_tone_ms: positive(hw.max_tone_ms, "hardware.max_tone_ms"),
    tone_volume_pct: positive(hw.tone_volume_pct, "hardware.tone_volume_pct"),
  };
  if (hw.ir_channel !== undefined) {
    if (!IR_CHANNELS.includes(hw.ir_channel as IrChannel))
      fail(
        "hardware.ir_channel",
        `must be 1, 2, 3 or 4 (the channel switch of the remote), got ${JSON.stringify(hw.ir_channel)}`,
      );
    hardware.ir_channel = hw.ir_channel as IrChannel;
  }

  const profile = parseProfile(root.profile, where, { pair: pair !== undefined, device: "ev3.S2" });
  return { ...(pair ? { pair } : {}), hardware, profile };
}
