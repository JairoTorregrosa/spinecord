// Esp32Provider: the contract `Provider` (packages/protocol/types.ts) for a robot whose ESP32 runs firmware/esp32. It
// speaks the firmware's JSON lines (firmware/esp32/PROTOCOL.md) over any LineTransport: a TCP socket (tcp.ts), the
// emulator (packages/sim-esp32), or the firmware's core on this computer in tests. No I/O and no timer of its own: the
// clock is the caller's.
//
// Link: closed -> opening -> ready -> closed. Opening waits for the board's `hi`, answers its nonce and sends the robot's
// configuration. A transport that closes, a silent board or an answer that does not come moves to closed and fails
// every pending call with robot_offline. The next call opens again, until close(): a closed provider opens nothing.
//
// What a board says is data from the network, and a model reads what this driver passes on: names, kinds and values are
// taken only where they are what the configuration asks for, and the board's own words only as a short marked quote.
//
// The provider never chunks and never retries a motion: the runtime does the first, nobody the second.
import { firstViolation } from "../../protocol/schema";
import { RETRYABLE, RuntimeError } from "../../protocol/types";
import type {
  ChannelSpec,
  CommandResult,
  CommandSpec,
  DeviceSpec,
  ErrorCode,
  JsonSchema,
  Provider,
  Reading,
  StopReason,
  Value,
} from "../../protocol/types";
import { countsPerTurn, type BoardConfig } from "./board-config";
import { ESP32 } from "./robot-file";
import type { BoardToken } from "./token";

/** The protocol this driver speaks. */
export const PROTO = 1;
/** The board brakes and closes the link after this long without a line. Fixed in the firmware. */
export const BOARD_WATCHDOG_MS = 1000;
/** A heartbeat goes out this often: three may be late before the board gives up. */
export const HEARTBEAT_MS = 250;
/** The board says hi as soon as a connection opens. */
const HI_MS = 3000;
/** The longest the board takes to answer a hello: 800 ms to be still and 900 ms for its sensors. */
const HELLO_MS = 1700;
/** After a motion's bound the board brakes and waits for the wheels before it answers. */
const SETTLE_MS = 500;
/** What a slow Wi-Fi link may add to an answer. */
const LINK_MS = 700;
/** The board's own bound of a stop. */
const STOP_MS = 800;
/** The board answers every heartbeat: without a line for this long the link is lost. */
const SILENCE_MS = 1500;
const MAX_READS = 16;

/** A duplex stream of text lines to the board. */
export interface LineTransport {
  /** Resolves when lines can be sent; rejects, saying why, when there is no board. */
  open(): Promise<void>;
  /** Sends one line (no newline inside). Throws when the transport is not open. */
  send(line: string): void;
  onLine(cb: (line: string) => void): void;
  /** Called once per open() when the link ends, with the reason. */
  onClose(cb: (reason: string) => void): void;
  close(): Promise<void>;
}
export interface Esp32ProviderOptions {
  /** What the hello tells the board (robot-file.ts, boardConfig). */
  config: BoardConfig;
  /** Absent only on a link where the board asks for none (its USB serial port). */
  token?: BoardToken;
  /** role -> device id; copied into DeviceSpec.roles. */
  roles?: Record<string, string>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /**
   * Asked before each hello: may it take the board from a client that drives it? Default: the first hello of this
   * provider may, and the later ones are polite. Two programs that both took the board back would never let either work.
   */
  takeOver?(): boolean;
  /** The link went down, by itself or because this driver gave the board up. */
  onDown?(reason: string): void;
  /** The board does not know this token. */
  onRefused?(error: RuntimeError): void;
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const err = (code: ErrorCode, message: string, measured?: Record<string, Value>) =>
  new RuntimeError(code, `esp32: ${message}`, RETRYABLE.includes(code), measured);
/** The board's codes: the contract's, and what each means. */
const CODES = new Map<unknown, [ErrorCode, string]>([
  ["invalid_argument", ["invalid_argument", "the board refuses an argument"]],
  ["misconfigured", ["misconfigured", "the robot is not as its file says"]],
  ["unauthorized", ["misconfigured", "the board does not take this client"]],
  ["unknown_device", ["unknown_device", "the board has no such device"]],
  ["unsupported", ["unsupported", "the board does not do that"]],
  ["busy", ["busy", "the board is busy"]],
  ["sensor_lost", ["device_offline", "the heading sensor gives no angle"]],
]);
const QUOTE_MAX = 120;
/** Text of the board, as a reader may see it: printable ASCII, short, and marked as the board's. */
function quoted(text: unknown): string {
  const plain = String(text)
    .replace(/[^\x20-\x7e]+/g, "?")
    .replaceAll('"', "'");
  return `the board says "${plain.length > QUOTE_MAX ? `${plain.slice(0, QUOTE_MAX)}...` : plain}"`;
}
/** The board is on and well: another program with its token has it. */
const TAKEN = "another server drives this robot";
const NAME = /^[a-z][a-z0-9-]{0,30}$/;
const NONCE = /^[0-9a-f]{32}$/;
/** What a motion may measure; anything else a board sends with it is left out. */
const MEASURES = ["degrees", "left_deg", "right_deg", "angle_deg"];
function measuredOf(sent: unknown): Record<string, Value> | undefined {
  if (!isObj(sent)) return undefined;
  const out: Record<string, Value> = {};
  for (const k of MEASURES) if (Number.isFinite(sent[k])) out[k] = sent[k] as number;
  if (sent.time_limited === true) out.time_limited = true;
  return out;
}
/** How an operation on the board can end. */
const REASONS: readonly unknown[] = ["completed", "timeout", "stalled", "preempted"] satisfies StopReason[];

const SENSOR_KINDS = { "hc-sr04": "ultrasonic", mpu6050: "gyro", digital: "touch", analog: "analog" } as const;
type Kind = "motor" | "motor_pair" | "battery" | (typeof SENSOR_KINDS)[keyof typeof SENSOR_KINDS];
/** What the board has to list for a configuration, in its order. */
function wired({ hardware, pair }: BoardConfig): { name: string; kind: Kind }[] {
  return [
    ...Object.keys(hardware.motors).map((name) => ({ name, kind: "motor" as const })),
    ...(pair ? [{ name: "pair", kind: "motor_pair" as const }] : []),
    ...Object.entries(hardware.sensors).map(([name, s]) => ({ name, kind: SENSOR_KINDS[s.type] })),
    ...(hardware.battery ? [{ name: "battery", kind: "battery" as const }] : []),
  ];
}
interface Announced {
  name: string;
  kind: Kind;
  rotate: boolean;
  /** Why it does not answer, quoted. */
  error?: string;
}
interface Pending {
  op: string;
  until: number;
  resolve(result: Obj): void;
  reject(e: Error): void;
}
interface QueuedRead {
  device: string;
  channels: string[];
  resolve(result: Obj): void;
  reject(e: Error): void;
}

export class Esp32Provider implements Provider {
  readonly id = ESP32;
  readonly backend = ESP32;
  readonly stop_worst_ms = STOP_MS + LINK_MS;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private state: "closed" | "opening" | "ready" = "closed";
  private opening: Promise<void> | null = null;
  private ended = false;
  /** One number per link: what belongs to an older one finds out by it. */
  private link = 0;
  private closedWhy = "the link was never opened";
  private greet: ((hi: Obj) => void) | null = null;
  private failOpening: ((e: Error) => void) | null = null;
  private readonly pending = new Map<number, Pending>();
  private queue: QueuedRead[] = [];
  private nextId = 1;
  private heard = 0;
  private starved = false;
  /** The latest link ended, or was refused, because another client drives the board. */
  taken = false;
  private greeted = false;
  private specs: DeviceSpec[] = [];
  private readonly listeners = new Set<() => void>();

  constructor(
    private readonly transport: LineTransport,
    private readonly o: Esp32ProviderOptions,
  ) {
    this.now = o.now ?? (() => performance.now());
    this.sleep = o.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    transport.onLine((line) => this.onLine(line));
    transport.onClose((reason) => this.teardown(this.whyClosed(reason)));
  }

  // ------------------------------------------------------------- link

  private ensure(): Promise<void> {
    if (this.state === "ready") return Promise.resolve();
    if (this.ended) return Promise.reject(err("robot_offline", "this link was closed"));
    this.opening ??= this.open().finally(() => (this.opening = null));
    return this.opening;
  }
  private async open(): Promise<void> {
    const link = ++this.link;
    this.state = "opening";
    this.starved = this.taken = false;
    try {
      const greeting = new Promise<Obj>((resolve, reject) => {
        this.greet = resolve;
        this.failOpening = reject;
      });
      greeting.catch(() => {}); // told below, or by the transport's own failure
      await this.transport.open().catch((e: unknown) => {
        throw err("robot_offline", (e as Error).message);
      });
      void this.sleep(HI_MS).then(() => {
        if (link === this.link && this.greet)
          this.teardown(`what answers there says nothing in ${HI_MS} ms: is it a board with firmware/esp32?`);
      });
      const hi = await greeting;
      if (hi.proto !== PROTO)
        throw err(
          "misconfigured",
          `the board speaks protocol ${Number(hi.proto)}, and this driver ${PROTO}: flash the board with this repository's firmware/esp32`,
        );
      if (typeof hi.name !== "string" || !NAME.test(hi.name))
        throw err("misconfigured", "what answers there has a name no board can have: is that the board's address?");
      if (hi.auth !== true && this.o.token)
        throw err(
          "misconfigured",
          "what answers there asks for no token, and a board on the network always does: it is not the board, or not its firmware",
        );
      const mac = hi.auth === true ? this.answer(hi) : undefined;
      this.heard = this.now();
      const polite = !(this.o.takeOver?.() ?? !this.greeted);
      this.greeted = true;
      const answer = this.request({ op: "hello", mac, polite, config: this.o.config }, HELLO_MS + LINK_MS);
      void this.pulse(link); // after the hello: the board takes no other line first
      const hello = await answer;
      const before = JSON.stringify(this.specs);
      this.specs = this.manifest(hello);
      this.state = "ready";
      if (before !== "[]" && before !== JSON.stringify(this.specs)) for (const cb of this.listeners) cb();
    } catch (e) {
      this.teardown((e as Error).message.replace(/^esp32: /, ""));
      await this.transport.close().catch(() => {});
      throw e;
    }
  }
  private answer(hi: Obj): string {
    if (!this.o.token)
      throw err("misconfigured", "the board asks who this is, and this link has no token to answer with");
    if (typeof hi.nonce !== "string" || !NONCE.test(hi.nonce))
      throw err("misconfigured", "what answers there asks for a token as no board does: is that the board's address?");
    return this.o.token.answer(hi.nonce);
  }
  /** Keeps the board's watchdog fed and notices a board that is gone, for as long as this link lasts. */
  private async pulse(link: number): Promise<void> {
    while (link === this.link && this.state !== "closed") {
      const { now } = this;
      const late = [...this.pending.values()].find((p) => now() > p.until);
      if (late) return this.giveUp(`the board did not answer ${late.op} in time`);
      if (now() - this.heard > SILENCE_MS) return this.giveUp(`no line from the board for ${SILENCE_MS} ms`);
      try {
        this.transport.send('{"op":"hb"}');
      } catch (e) {
        return this.giveUp(`cannot send to the board: ${(e as Error).message}`);
      }
      await this.sleep(HEARTBEAT_MS);
    }
  }
  private giveUp(why: string): void {
    this.teardown(why);
    void this.transport.close().catch(() => {});
  }
  /** What a closed transport means where the link was: the board closes without a word in several cases. */
  private whyClosed(reason: string): string {
    if (this.taken) return TAKEN;
    if (this.starved)
      return `the board heard nothing from this computer for ${BOARD_WATCHDOG_MS} ms, braked and closed the link`;
    if (this.greet)
      return `the connection closed before the board said hi (${reason}): it has no token yet (provision it over USB), or it refuses everybody for 10 s after five wrong tokens`;
    if (this.state === "ready")
      return `the link to the board closed (${reason}): the board restarted, was provisioned again or lost its network`;
    return `the link to the board closed: ${reason}`;
  }
  private teardown(why: string): void {
    if (this.state === "closed") return; // the first reason is why; what follows is cleanup
    this.closedWhy = why;
    this.state = "closed";
    this.link++;
    this.greet = null;
    const gone = () => err("robot_offline", why);
    this.failOpening?.(gone());
    this.failOpening = null;
    for (const p of [...this.pending.values(), ...this.queue.splice(0)]) p.reject(gone());
    this.pending.clear();
    this.o.onDown?.(why);
  }

  private onLine(line: string): void {
    let msg: unknown;
    try {
      msg = JSON.parse(line);
    } catch {
      msg = undefined;
    }
    if (!isObj(msg))
      return void (this.state !== "closed" && this.giveUp("what answers there does not speak JSON lines"));
    this.heard = this.now();
    if (msg.ev === "hi") {
      this.greet?.(msg);
      this.greet = null;
    }
    if (msg.ev === "watchdog") this.starved = true;
    if (msg.ev === "taken_over") this.taken = true;
    if (msg.ev !== undefined) return;
    // a refusal without an id ends the link: it is about the hello
    const id = typeof msg.id === "number" ? msg.id : [...this.pending].find(([, p]) => p.op === "hello")?.[0];
    const p = id === undefined ? undefined : this.pending.get(id);
    if (!p) return;
    this.pending.delete(id!);
    if (msg.ok === true && isObj(msg.result)) p.resolve(msg.result);
    else p.reject(this.refused(p.op, msg));
  }
  private refused(op: string, msg: Obj): RuntimeError {
    if (msg.code === "unauthorized" && op === "hello") {
      const error = err(
        "misconfigured",
        `the board refused the token of ${this.o.token?.from ?? "this link"}: it was provisioned with another one. Give the one it has, or provision the board again over USB`,
      );
      this.o.onRefused?.(error);
      return error;
    }
    if (msg.code === "busy" && op === "hello") {
      this.taken = true;
      return err("robot_offline", TAKEN);
    }
    const [code, what] = CODES.get(msg.code) ?? ["internal", "the board failed"];
    const sensor = msg.code === "sensor_lost" ? `${ESP32}.${this.o.config.heading}: ` : "";
    const words =
      op === "hello" && code === "misconfigured" ? "the board refuses the configuration the robot file gives it" : what;
    return err(code, `${sensor}${words}; ${quoted(msg.message)}`, measuredOf(msg.measured));
  }
  /** Sends one request; its answer, or why there is none. */
  private request(body: Obj, ms: number): Promise<Obj> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      if (this.state === "closed") return reject(err("robot_offline", this.closedWhy));
      this.pending.set(id, { op: String(body.op), until: this.now() + ms, resolve, reject });
      try {
        this.transport.send(JSON.stringify({ ...body, id }));
      } catch (e) {
        this.giveUp(`cannot send to the board: ${(e as Error).message}`);
      }
    });
  }
  /** The id the next request() gets. */
  private get upcoming(): number {
    return this.nextId;
  }

  // ------------------------------------------------------------- manifest

  async devices(): Promise<DeviceSpec[]> {
    await this.ensure();
    return this.specs;
  }
  onDevicesChanged(cb: () => void): () => void {
    this.listeners.add(cb);
    return () => void this.listeners.delete(cb);
  }
  private manifest(hello: Obj): DeviceSpec[] {
    const { config } = this.o;
    const list: unknown[] = Array.isArray(hello.devices) ? hello.devices : [];
    const asked = wired(config);
    const devices = asked.map(({ name, kind }): Announced => {
      const d = list.find((x) => isObj(x) && x.name === name && x.kind === kind) as Obj | undefined;
      if (!d) throw err("internal", `the board does not list ${ESP32}.${name}, a ${kind} the robot file wires to it`);
      return {
        name,
        kind,
        rotate: d.rotate === true && config.heading !== undefined,
        ...(d.error === undefined ? {} : { error: quoted(d.error) }),
      };
    });
    if (list.length !== asked.length)
      throw err("internal", "the board lists devices the robot file does not wire to it");
    if (typeof hello.name !== "string" || !NAME.test(hello.name))
      throw err("misconfigured", "what answers there has a name no board can have: is that the board's address?");
    if (hello.watchdog_ms !== BOARD_WATCHDOG_MS)
      throw err(
        "misconfigured",
        `the board's watchdog is ${Number(hello.watchdog_ms)} ms, and this driver feeds one of ${BOARD_WATCHDOG_MS}: flash this repository's firmware/esp32`,
      );
    const bound = Math.min(this.o.config.bounds.max_op_ms, Number(hello.max_op_ms));
    if (!(bound > 0)) throw err("internal", "the board's hello has no max_op_ms");
    const roles = this.o.roles ?? {};
    return devices.map((d): DeviceSpec => {
      const id = `${ESP32}.${d.name}`;
      return {
        id,
        provider: ESP32,
        kind: d.kind,
        roles: Object.keys(roles).filter((r) => roles[r] === id),
        ...describe(d, config, bound),
      };
    });
  }

  // ------------------------------------------------------------- calls

  private async spec(device: string): Promise<DeviceSpec> {
    // not awaited when the link is up: calls go out in the order they were made
    if (this.state !== "ready") await this.ensure();
    const spec = this.specs.find((d) => d.id === device);
    if (!spec)
      throw err(
        "unknown_device",
        `no device "${device}"; there are ${this.specs.map((d) => d.id).join(", ") || "none"}`,
      );
    return spec;
  }
  read(device: string, channels?: string[]): Promise<Reading[]> {
    return this.state === "ready"
      ? this.readNow(device, channels)
      : this.ensure().then(() => this.readNow(device, channels));
  }
  private async readNow(device: string, channels?: string[]): Promise<Reading[]> {
    const spec = this.specs.find((d) => d.id === device);
    if (!spec) await this.spec(device); // throws
    const wanted = channels ?? spec!.channels.map((c) => c.name);
    const unknown = wanted.find((c) => !spec!.channels.some((x) => x.name === c));
    if (unknown !== undefined)
      throw err(
        "unknown_channel",
        `${device} has no channel "${unknown}"; it has ${spec!.channels.map((c) => c.name).join(", ")}`,
      );
    if (!wanted.length) return [];
    const got = await new Promise<Obj>((resolve, reject) => {
      this.queue.push({ device: device.slice(ESP32.length + 1), channels: wanted, resolve, reject });
      // reads made together travel together
      if (this.queue.length === 1) queueMicrotask(() => this.flush());
    });
    const ts = this.now();
    const readings: unknown[] = Array.isArray(got.readings) ? got.readings : [];
    const type = (i: number) => spec!.channels.find((c) => c.name === wanted[i])!.type;
    const fits = (r: unknown, i: number): r is Obj => isObj(r) && (r.value == null || typeof r.value === type(i));
    if (readings.length !== wanted.length || !readings.every(fits))
      throw err("internal", `the board answered a read of ${device} with something else than its values`);
    return readings.map((r, i): Reading => {
      const { unit } = spec!.channels.find((c) => c.name === wanted[i])!;
      return {
        device,
        channel: wanted[i]!,
        value: (r.value ?? null) as Value | null,
        ts,
        ...(unit === undefined ? {} : { unit }),
        ...(r.error === undefined ? {} : { error: quoted(r.error) }),
        ...(r.absent === true ? { absent: true as const } : {}),
      };
    });
  }
  /** Sends the reads made so far, 16 to a line. */
  private flush(): void {
    const queue = this.queue.splice(0);
    for (let i = 0; i < queue.length; i += MAX_READS) {
      const some = queue.slice(i, i + MAX_READS);
      const reads = some.map(({ device, channels }) => ({ device, channels }));
      this.request({ op: "read_many", reads }, STOP_MS + LINK_MS).then(
        ({ results }) => {
          some.forEach((q, k) => {
            const r = Array.isArray(results) ? (results[k] as unknown) : undefined;
            if (isObj(r) && r.ok === true && isObj(r.result)) q.resolve(r.result);
            else q.reject(isObj(r) ? this.refused("read", r) : err("internal", "the board left out a read's answer"));
          });
        },
        (e: Error) => some.forEach((q) => q.reject(e)),
      );
    }
  }
  async command(
    device: string,
    command: string,
    args: Record<string, Value>,
    signal: AbortSignal,
  ): Promise<CommandResult> {
    if (this.state !== "ready") await this.ensure();
    const spec = this.specs.find((d) => d.id === device) ?? (await this.spec(device));
    const cmd = spec.commands.find((c) => c.name === command);
    if (!cmd)
      throw err(
        "unknown_command",
        `${device} has no command "${command}"; it has ${spec.commands.map((c) => c.name).join(", ") || "none"}`,
      );
    const wrong =
      firstViolation(cmd.params, args, "args") ?? (args.speed_pct === 0 ? "args.speed_pct must not be 0" : null);
    if (wrong) throw err("invalid_argument", `${device} ${command}: ${wrong}`);
    const requested = { ...args };
    if (signal.aborted) return { requested, measured: {}, clamped: false, reason: "preempted", ms: 0 };
    this.flush(); // a read made before this command shows the device before it
    const target = this.upcoming;
    const abort = () => {
      if (!this.pending.has(target)) return;
      try {
        this.transport.send(JSON.stringify({ op: "abort", target }));
      } catch (e) {
        this.giveUp(`cannot send to the board: ${(e as Error).message}`);
      }
    };
    const ms = cmd.bound.kind === "ms" ? cmd.bound.max + SETTLE_MS : 0;
    const answer = this.request(
      { op: "command", device: spec.id.slice(ESP32.length + 1), command, args },
      ms + LINK_MS,
    );
    signal.addEventListener("abort", abort, { once: true });
    try {
      const r = await answer;
      const measured = measuredOf(r.measured);
      if (!measured || !REASONS.includes(r.reason) || !Number.isFinite(r.ms))
        throw err("internal", `the board answered ${device} ${command} with something else than a result`);
      return {
        requested,
        measured,
        clamped: r.clamped === true,
        reason: r.reason as StopReason,
        ms: r.ms as number,
        ...(r.reason === "stalled" ? { check: this.stallCheck(spec, args) } : {}),
      };
    } finally {
      signal.removeEventListener("abort", abort);
    }
  }
  /** What makes a wheel stall that nothing holds. Which of two driven wheels it was, the board's answer does not say. */
  private stallCheck({ id, kind }: DeviceSpec, args: Record<string, Value>): string {
    const { pair } = this.o.config;
    const pivot = args.left_deg === 0 ? pair?.right : args.right_deg === 0 ? pair?.left : undefined;
    const both = kind === "motor_pair" && pair ? [pair.left, pair.right] : [id.slice(ESP32.length + 1)];
    const names = pivot === undefined ? both : [pivot];
    const where = names.map((n) => `hardware.motors.${n}.min_duty_pct`).join(" and ");
    return `If nothing holds the wheel, its motor needs more power to start than the robot file says (raise ${where}), or its encoder does not count (check the wire).`;
  }
  async stop(): Promise<{ motors_stopped: boolean }> {
    if (this.state !== "ready") await this.ensure();
    this.flush();
    const r = await this.request({ op: "stop" }, STOP_MS + LINK_MS - HEARTBEAT_MS);
    return { motors_stopped: r.motors_stopped === true };
  }
  async close(): Promise<void> {
    this.ended = true;
    this.teardown("it was closed here");
    await this.transport.close();
  }
}

// ------------------------------------------------------------- what each kind of device is

type Param = Record<string, unknown>;
const obj = (properties: Record<string, Param>, required: string[] = []): JsonSchema => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});
const r2 = (v: number) => Math.round(v * 100) / 100;

/** The part of a DeviceSpec its kind decides. `bound`: the longest one motion lasts on the board, ms. */
function describe(
  d: Announced,
  config: BoardConfig,
  bound: number,
): Pick<DeviceSpec, "description" | "channels" | "commands"> {
  const { motors, sensors, battery } = config.hardware;
  const broken = d.error ? ` It does not answer now; ${d.error}.` : "";
  const number = (name: string, unit: string, description: string, more: Partial<ChannelSpec> = {}): ChannelSpec => ({
    name,
    type: "number",
    unit,
    description,
    ...more,
  });
  const speed: Param = {
    type: "number",
    exclusiveMinimum: 0,
    maximum: config.bounds.max_speed_pct,
    description: "Percent of the motor's rated speed.",
  };
  const coast: Param = {
    type: "boolean",
    description: "Default true: brake at the end. false = let the wheels coast.",
  };
  const cut = `One operation lasts at most ${bound} ms: longer motions end there, braked, with reason timeout and measured.time_limited.`;
  const motion = { kind: "ms" as const, max: bound };
  const instant = { kind: "instant" as const, max: 0 };
  const step = (name: string) => 360 / countsPerTurn(motors[name]!.encoder);
  const encoder = (name: string) => {
    const e = motors[name]!.encoder;
    return "pin" in e
      ? `One pulse every ${r2(step(name))} degrees, on one channel: it does not know the direction, so its sign is the commanded one (and the last one while the wheel coasts or is pushed)`
      : `Steps of ${r2(step(name))} degrees, on two channels: it knows the direction`;
  };
  const rated = (name: string) => motors[name]!.rated_deg_s;

  switch (d.kind) {
    case "motor":
      return {
        description: `Motor "${d.name}" of an ESP32 robot, about ${rated(d.name)} deg/s at 100 %. ${encoder(d.name)}. Positive = the motor's forward.`,
        channels: [
          number("position_deg", "deg", "Shaft angle since the link opened or the last reset_position.", {
            resolution: step(d.name),
          }),
          number("speed_deg_s", "deg_s", "Shaft speed, from the time between pulses."),
          {
            name: "stalled",
            type: "boolean",
            description:
              "true when its last motion ended because its encoder counted nothing. With nothing holding the wheel, check two things: hardware.motors min_duty_pct in the robot file (too low, and the motor does not start: raise it) and the encoder's wire (the wheel turns uncounted).",
          },
          number("power_pct", "pct", "Power being applied, signed.", { range: [-100, 100] }),
        ],
        commands: [
          {
            name: "run_degrees",
            moves: true,
            bound: motion,
            params: obj(
              {
                degrees: {
                  type: "number",
                  minimum: -1e6,
                  maximum: 1e6,
                  description: "Relative to now; negative = backwards.",
                },
                speed_pct: speed,
                brake: coast,
              },
              ["degrees", "speed_pct"],
            ),
            description: `Turns by a number of degrees, rounded to whole steps of its encoder (${r2(step(d.name))} degrees). ${cut}`,
          },
          {
            name: "run_time",
            moves: true,
            bound: { ...motion, params: ["ms"] },
            params: obj(
              {
                ms: { type: "number", minimum: 1, maximum: bound, description: "How long." },
                speed_pct: {
                  type: "number",
                  minimum: -config.bounds.max_speed_pct,
                  maximum: config.bounds.max_speed_pct,
                  description: "Percent of the rated speed, not 0; negative = backwards.",
                },
                brake: coast,
              },
              ["ms", "speed_pct"],
            ),
            description: "Turns for a time. measured.degrees is how far it went.",
          },
          { name: "brake", moves: false, bound: instant, params: obj({}), description: "Brakes this motor." },
          {
            name: "reset_position",
            moves: false,
            bound: instant,
            params: obj({}),
            description: "Makes this position 0. Rejected with busy while the motor runs.",
          },
        ],
      };
    case "motor_pair": {
      const { left, right } = config.pair!;
      const heading = config.heading;
      const held = heading
        ? ` A straight run holds the heading of ${ESP32}.${heading} while that sensor answers, so the two wheels may end on different counts.`
        : "";
      return {
        description: `The drive wheels: ${ESP32}.${left} on the left and ${ESP32}.${right} on the right, run together. Positive = forward. Left: ${encoder(left)}. Right: ${encoder(right)}.`,
        channels: [
          number("left_deg", "deg", "Left wheel's angle since the link opened.", { resolution: step(left) }),
          number("right_deg", "deg", "Right wheel's angle since the link opened.", { resolution: step(right) }),
        ],
        commands: [
          {
            name: "run_pair",
            moves: true,
            bound: motion,
            params: obj(
              {
                left_deg: { type: "number", minimum: -1e6, maximum: 1e6, description: "Left wheel, relative to now." },
                right_deg: {
                  type: "number",
                  minimum: -1e6,
                  maximum: 1e6,
                  description: "Right wheel, relative to now.",
                },
                speed_pct: speed,
                brake: coast,
              },
              ["left_deg", "right_deg", "speed_pct"],
            ),
            description: `Turns both wheels so that they arrive together, by whole steps of their encoders.${held} ${cut}`,
          },
          ...(d.rotate === true
            ? [
                {
                  name: "rotate",
                  moves: true,
                  bound: motion,
                  params: obj(
                    {
                      angle_deg: {
                        type: "number",
                        minimum: -1e6,
                        maximum: 1e6,
                        description: "Counter-clockwise positive.",
                      },
                      speed_pct: speed,
                    },
                    ["angle_deg", "speed_pct"],
                  ),
                  description: `Turns in place until ${ESP32}.${heading} has turned by angle_deg, then brakes. ${cut}`,
                },
              ]
            : []),
          { name: "brake", moves: true, bound: instant, params: obj({}), description: "Brakes both wheels." },
        ],
      };
    }
    case "ultrasonic": {
      const shared = Object.values(sensors).filter((s) => s.type === "hc-sr04").length;
      return {
        description: `HC-SR04 distance sensor.${broken}`,
        channels: [
          number(
            "distance_cm",
            "cm",
            "Distance to what is in front of it; 2 = 2 cm or closer; null (absent) with no echo from within 400 cm.",
            {
              range: [2, 400],
              null_when_absent: true,
              max_rate_hz: r2(1000 / 60 / shared),
              noise: 1,
              approx:
                "about 0.3 cm on a hard wall square to it; soft or slanted things may give no echo or a longer one",
            },
          ),
        ],
        commands: [],
      };
    }
    case "gyro":
      return {
        description: `MPU6050 gyroscope, about the vertical axis; counter-clockwise positive. The board finds its bias whenever the robot rests.${broken}`,
        channels: [
          number("angle_deg", "deg", "Angle turned since the link opened or the last reset.", {
            noise: 0.5,
            approx: "drifts while the robot moves; a turn is good to a few degrees",
          }),
          number("rate_deg_s", "deg_s", "Speed of the turn.", { noise: 1 }),
        ],
        commands: [
          { name: "reset", moves: false, bound: instant, params: obj({}), description: "Makes this angle 0." },
        ] satisfies CommandSpec[],
      };
    case "touch":
      return {
        description: "A button or switch.",
        channels: [{ name: "pressed", type: "boolean", description: "true while it is pressed." }],
        commands: [],
      };
    case "analog":
      return {
        description: "Voltage on an analog pin.",
        channels: [
          number("volts", "v", "Voltage at the pin.", {
            range: [0, 3.3],
            noise: 0.05,
            approx: "the chip's converter is good to about 0.1 V",
          }),
        ],
        commands: [],
      };
    case "battery":
      return {
        description: "The battery, through a voltage divider.",
        channels: [
          number("voltage_v", "v", "Battery voltage.", { noise: 0.1 }),
          { name: "low", type: "boolean", description: `true under ${battery!.low_v} V.` },
        ],
        commands: [],
      };
  }
}
