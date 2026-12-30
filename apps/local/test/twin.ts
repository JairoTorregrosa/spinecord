// An EV3's twin with its simulated brick at hand: the runtime of one, built as buildFleet builds it, and a fleet's.
import type { PageHub } from "../../../packages/page-hub/hub";
import type { Clock } from "../../../packages/runtime/clock";
import { SimBrick } from "../../../packages/sim-ev3/brick";
import type { TwinSource } from "../src/drivers/driver";
import { EV3_FAMILY, ev3Twin } from "../src/drivers/ev3-family";
import { startTwin, type Fleet } from "../src/sources";

export const twinRuntime = (s: TwinSource, clock?: Clock, hub?: PageHub) =>
  startTwin({ ...EV3_FAMILY.twin!, build: ev3Twin }, s, clock, hub);

/** The simulated brick of a fleet's EV3 twin. */
export function brickOf(fleet: Pick<Fleet, "twins">, id = "r1-sim"): SimBrick {
  const host = fleet.twins.get(id)?.host;
  if (!(host instanceof SimBrick)) throw new Error(`${id} is no EV3 twin of this fleet`);
  return host;
}
