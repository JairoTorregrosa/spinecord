// The drivers of this server, one line each (driver.ts says what one is). `--robot <file>` takes the first of the
// file's family.
import type { Driver, SourceOf } from "./driver";
import { esp32 } from "./esp32";
import { ev3 } from "./ev3";
import { ev3dev } from "./ev3dev";

export const DRIVERS = [ev3, ev3dev, esp32] as const satisfies readonly Driver[];
/** The robots on hardware a config can hold. */
export type DriverSource = SourceOf<(typeof DRIVERS)[number]>;
