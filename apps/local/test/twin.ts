// The runtime of an EV3's twin with its simulated brick at hand, built as buildFleet builds it.
import type { PageHub } from "../../../packages/page-hub/hub";
import type { Clock } from "../../../packages/runtime/clock";
import type { TwinSource } from "../src/drivers/driver";
import { EV3_FAMILY, ev3Twin } from "../src/drivers/ev3-family";
import { startTwin } from "../src/sources";

export const twinRuntime = (s: TwinSource, clock?: Clock, hub?: PageHub) =>
  startTwin({ ...EV3_FAMILY.twin!, build: ev3Twin }, s, clock, hub);
