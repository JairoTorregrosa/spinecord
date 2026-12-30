// What the emulated board needs from the robot around it: the C++ core's Hal (firmware/esp32/core/hal.h) in TypeScript.
// Times are µs of the board's clock. Every call returns at once.
import type { BoardConfig } from "../driver-esp32/src/board-config";

/** Connection 0 is the USB serial port, which is always there; 1 to 3 are TCP. */
export const SERIAL = 0;
export const MAX_CONNS = 4;
export const MS = 1000;

export interface Provision {
  ssid: string;
  password: string;
  token: string;
  name: string;
}
/** `absent`: no object answered. `dead`: the echo pin never rose. */
export type Echo = { kind: "pulse"; width_us: number } | { kind: "absent" } | { kind: "dead" };
export interface EncoderCount {
  count: number;
  /** Time of the last count, 0 before the first. */
  last_us: number;
}
export interface Hal {
  now(): number;
  random(n: number): Uint8Array;
  /** Queues a line. False when the client does not read: the board then closes the connection. */
  send(conn: number, line: string): boolean;
  close(conn: number): void;
  /** Takes the pins of a valid configuration. */
  begin(config: BoardConfig): void;
  /** Gives them back. */
  end(): void;
  /** Duty of the two inputs of a motor's driver, 0 to 1. Both 1 = brake, both 0 = coast. */
  drive(motor: number, in1: number, in2: number): void;
  encoder(motor: number): EncoderCount;
  /** Starts a measurement; echo() gives its result once, when it is over. */
  ping(sensor: number): void;
  echo(sensor: number): Echo | null;
  gyroAnswers(sensor: number): boolean;
  /** The oldest sample not yet taken. */
  gyroSample(sensor: number): { t_us: number; rate_deg_s: number } | null;
  /** The level of a digital input. */
  level(sensor: number): boolean;
  volts(sensor: number): number;
  batteryVolts(): number;
  /** Stores (null: forgets) the provisioning; stored() says when it is done. */
  store(p: Provision | null): void;
  stored(): boolean;
  wifi(): { state: "off" | "joining" | "on"; ip?: string };
}
