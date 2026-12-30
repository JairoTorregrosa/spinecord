// The runtime executes every tool that addresses one robot, next to the hardware (CONTRACT.md §4). It knows devices only
// through their manifests and the Provider interface; the only kind it names is motor_pair (drivetrain);
// the heading of a drivetrain is the channel its profile names. Limits come from the profile. The process around it (apps/local) owns the link and activity state.
import { RETRYABLE, RuntimeError } from "../protocol/types";
import { newTraceId, stackOf } from "../protocol/types";
import type {
  BackendKind,
  Clamp,
  InternalFailure,
  CommandResult,
  CommandSpec,
  DeviceSpec,
  Drivetrain,
  ErrorCode,
  ImagePayload,
  Limits,
  ProgramNode,
  Provider,
  ProviderLoop,
  Reading,
  RobotActivity,
  RobotProfile,
  RobotTool,
  Runtime,
  RuntimeResult,
  StopReason,
  Value,
} from "../protocol/types";
import { TOOLS } from "../protocol/tools";
import { type Clock, linkAbort, realClock } from "./clock";
import { compileCondition, makeEvaluator, type CompiledCondition } from "./conditions";
import { validateLoop, validateProgram } from "../protocol/validate";
import { planLoop, type LoopContext } from "../protocol/loop";
import type { LoopPlan, LoopSpec } from "../protocol/types";
import { HostLoop, type HostLoopPart, type HostProviderLoop } from "./host-loop";
import { DeviceLoop, type DeviceProviderLoop, type RuntimeLoop } from "./device-loop";
import { validateSchema } from "../protocol/schema";

export const STALE_IMAGE_MS = 1500; // CONTRACT §7 stale_image
export const MAX_CHUNK_MS = 250; // CONTRACT §0.8: longest operation for a command that declares no time bound of its own
export const MAX_SAMPLE_HZ = 50;
// CONTRACT §4: while an operation runs under `until`, the condition is read again this often, or as often as
// one read takes when the link is slower. A channel's max_rate_hz does not slow it down: reading a sensor
// faster than it refreshes costs nothing (reads have no side effects) and shortens the wait for its next value.
export const UNTIL_POLL_MS = 10;
// How old a timed round trip may be and still let the first chunk of a move coast: about what a move itself
// relies on between two of its chunks. Older than this, the link is timed again before anything moves.
export const LINK_FRESH_MS = 2 * MAX_CHUNK_MS;
// Coasting is decided on the slow end of the link: the 90th percentile (nearest rank) of the latest
// LINK_WINDOW timed round trips of a provider. One fast answer on a slow link proves nothing.
export const LINK_WINDOW = 10;
export const LINK_PERCENTILE = 0.9;
// Fewer timed round trips than this say nothing about a link: no coasting on them.
export const LINK_MIN_SAMPLES = 3;
// A device re-scan that failed is tried again after this long, doubling after every failure up to the max.
export const SCAN_RETRY_MS = 250;
export const SCAN_RETRY_MAX_MS = 5000;
// CONTRACT §4: drive, turn and arc refuse a target under this much rotation of the leading wheel, or under the
// `resolution` its wheel channels declare when that is coarser: a smaller move can be neither commanded nor measured.
export const MIN_WHEEL_DEG = 1;
// CONTRACT §4, Coarse encoders: a pair that shows no count for as long as one takes at this speed, in degrees per
// second, stands still.
export const SLOWEST_WHEEL_DEG_S = 6;
// CONTRACT §4: a turn by the heading that ends farther than this many degrees from its target, and than a tenth of
// it, did not make the turn, whatever the device says.
export const TURN_OFF_DEG = 5;
// CONTRACT §4, Every wheel: how far a wheel with a fine encoder may stay behind in a move that is done, in degrees (or
// a tenth of its way when that is more). A coarse one may miss one count.
export const WHEEL_SHORT_DEG = 15;
const ROBOT_TOOLS: readonly RobotTool[] = [
  "describe_robot",
  "describe_device",
  "read_device",
  "read_all",
  "sample_device",
  "wait_until",
  "drive",
  "turn",
  "arc",
  "command_device",
  "reset_fault",
  "run_program",
];

type HeadingRead = { angle?: number; error?: string };
/** The wheels and the heading at one moment of a drivetrain move. */
type MoveReading = { enc: { l: number; r: number }; g: HeadingRead };

export function rerr(code: ErrorCode, message: string): RuntimeError {
  return new RuntimeError(code, message, RETRYABLE.includes(code));
}
/** An error whose fix is another tool: the envelope's `next` starts with those tools (CONTRACT §7). */
const fixedBy = (next: string[], e: RuntimeError): RuntimeError => Object.assign(e, { next });

export interface RuntimeOptions {
  profile: RobotProfile;
  // Providers, or factories that receive profile.limits (the only source of motion limits) to build one.
  providers: (Provider | ((limits: Limits) => Provider))[];
  clock?: Clock;
  chunk_ms?: number; // target motion time per chunk, ≤ 250 (default 200)
}
export interface LocalRuntime extends Runtime {
  readonly backend: BackendKind;
  readonly stop_worst_ms: number; // upper bound for stop(): slowest provider + runtime overhead
  ready(): Promise<void>; // first device scan done (throws if it failed)
  // Re-scans every provider's devices; rejects when the scan failed. The registry of the last scan that
  // succeeded stays in use meanwhile, calls keep working on it, and the scan is tried again by itself.
  refresh(): Promise<void>;
  dispose(): void; // unsubscribe from every provider
  /** Where a loop of this robot runs and its fastest rate (describe_robot's `loop`); null → none. */
  loopInfo(): { runs_on: "host" | "device"; max_rate_hz: number } | null;
  /**
   * Checks a loop against the devices as they stand, synchronously: every typed refusal (CONTRACT §5a, Planning)
   * is thrown here, and nothing has been sent.
   */
  planLoop(spec: unknown): PlannedLoop;
  /** Starts a planned loop on its executor. One loop at a time; `stop()` ends it with reason preempted. */
  startLoop(planned: PlannedLoop): RuntimeLoop;
}
/** A loop checked against the robot: each provider's share of a host tick, or the one provider that runs it on its device. */
export interface PlannedLoop {
  plan: LoopPlan;
  parts: HostLoopPart[];
  device?: Provider & { loop: DeviceProviderLoop };
}
export interface ProgramStep {
  path: string;
  tool: string;
  ok: boolean;
  reason?: string;
  error?: { code: ErrorCode; message: string; trace_id?: string };
  /** What the step's call measured: the `measured` of the same call made outside a program. */
  measured?: Record<string, Value>;
  /** true when the step's call cut an argument to a limit. */
  clamped?: true;
  /** Why the step's call sent nothing: its target is under the drivetrain's smallest move. */
  note?: string;
  /** What the step's call found wrong with its move: a wheel that is blocked, a sensor that turns the other way. */
  problem?: string;
  ms: number;
}
export interface ProgramResult {
  outcome: "succeeded" | "failed" | "aborted" | "timeout";
  reason: string;
  steps: ProgramStep[];
  steps_dropped: number;
  ms: number;
}

type Args = Record<string, unknown>;
type Run = ((signal: AbortSignal) => Promise<RuntimeResult>) & { moves?: boolean };
const STOP_OVERHEAD_MS = 50; // aborting calls and collecting the providers' answers
const moving = (run: Run): Run => Object.assign(run, { moves: true });
interface Entry {
  spec: DeviceSpec;
  provider: Provider;
}
// A condition being watched while operations run. `first` is the outcome of the poll made before anything
// moves; `state()` is what the watch knows now; `fresh()` waits for a poll that starts after the call.
// state() and fresh() throw what a poll threw (a channel that could not be read or needs a mode switch, an
// unknown device).
interface Monitor {
  readonly first: Promise<boolean>;
  state(): boolean;
  fresh(): Promise<boolean>;
  /** The readings of the poll that met the condition; undefined while it is not met. */
  readings(): Reading[] | undefined;
  stop(): void;
}
// Where a device really is during a chunked move, from a measurement of its own (wheel encoders).
// Fractions are of the whole move, signed along the commanded direction (negative = moved the wrong way).
interface Track {
  // Reads the position the next operation starts from; resolves to the fraction done there. Called right
  // before that operation is sent. The read and the operation travel the same link in that order, so the
  // caller awaits it only when it needs the answer before sending.
  mark(): Promise<number>;
  // After that operation ended with `measured`: the fraction done now, the fraction its reading showed when
  // it started, and the part that happened between operations (coasting on, or creeping after a brake),
  // which no operation's `measured` shows. `blocked` says which part of the device stands still while the rest goes on.
  done(
    measured: Record<string, Value> | undefined,
  ): Promise<{ f: number; start: number; drift: number; blocked?: string }>;
  // A reading of its own, with nothing running: the fraction done.
  settle(): Promise<number>;
}
const MAX_STEPS = 500;
const round1 = (x: number) => Math.round(x * 10) / 10;
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const WHEELS = ["left_deg", "right_deg", "position_deg"]; // the channels that read an encoder (CONTRACT §2.3)
/** Why a move that ran out of time may not be only too long: the angles it was asked and measured nothing of. */
function countedNothing(asked: Record<string, Value>, measured: Record<string, Value>): string | undefined {
  const still = Object.keys(asked).filter((k) => typeof asked[k] === "number" && asked[k] !== 0 && measured[k] === 0);
  if (!still.length) return undefined;
  const what = still.map((k) => `${k} counted nothing of the ${round1(Math.abs(asked[k] as number))} asked`);
  return `${what.join(" and ")} before the time ended: a wheel is blocked, its motor does not start or its encoder does not count.`;
}
/** The problem of a motion the device itself ended as stalled: what the runtime saw, and what the device would check. */
const withCheck = (problem: string | undefined, check: string | undefined): string | undefined =>
  [problem, check].filter(Boolean).join(" ") || undefined;
/** The coarsest `resolution` the named channels of a device declare; 0 when none declares one. */
const resolutionOf = (d: DeviceSpec, names: string[]): number =>
  Math.max(0, ...d.channels.filter((c) => names.includes(c.name)).map((c) => c.resolution ?? 0));
/** The clamp of one argument, or none when it was sent as asked. */
const cut = (arg: string, requested: number, applied: number, target: boolean): Clamp[] =>
  requested === applied ? [] : [{ arg, requested, applied, target }];
// How a command that reached its end reports clamping (CONTRACT §0.2): `clamped` is true when anything was cut,
// by the runtime (`clamps`) or by the device; the reason is "clamped" only when a target was cut, so that less
// was done than asked. A cut speed, or any other argument that is not the target, leaves the reason "completed".
// A device's own reason "clamped" is a completed operation: the runtime caps every bound parameter before it sends.
function clampFields(
  reason: StopReason,
  clamps: Clamp[],
  byDevice: boolean,
): { clamped: boolean; clamps?: Clamp[]; reason: StopReason } {
  const ended = reason === "clamped" ? "completed" : reason;
  return {
    clamped: clamps.length > 0 || byDevice,
    ...(clamps.length ? { clamps } : {}),
    reason: ended === "completed" && clamps.some((c) => c.target) ? "clamped" : ended,
  };
}

export function createRuntime(opts: RuntimeOptions): LocalRuntime {
  return new RuntimeImpl(opts);
}

/** The loop of a provider whose devices are signals only (a page's hub): it drives nothing. */
const inputsOnlyLoop = (l: ProviderLoop): boolean => l.runs_on === "host" && l.inputs === "pushed";

class RuntimeImpl implements LocalRuntime {
  private readonly prof: RobotProfile;
  private readonly local: Provider[];
  private readonly clock: Clock;
  private readonly chunkMs: number;
  private entries = new Map<string, Entry>();
  // Round trip of the latest timed read of each provider (what the link costs right now), and the latest
  // LINK_WINDOW of them, oldest first: the evidence for coasting between chunks.
  private readonly linkMs = new WeakMap<Provider, number>();
  private readonly linkSeen = new WeakMap<Provider, number[]>();
  private readonly linkAt = new WeakMap<Provider, number>(); // when that read came back
  private readonly inflight = new Set<AbortController>();
  // What every call waits for: the latest scan. It rejects only while no scan has ever succeeded.
  private scan: Promise<void>;
  private scanned = false; // `entries` comes from a scan that succeeded
  // A re-scan failed and `entries` is the registry of the last scan that succeeded; shown by describe_robot.
  private scanFailure: { message: string; attempts: number } | undefined;
  private retry: AbortController | undefined; // the wait before the next attempt
  private disposed = false;
  readonly backend: BackendKind;

  constructor(o: RuntimeOptions) {
    if (!o.profile) throw rerr("misconfigured", "createRuntime: profile is required");
    if (!o.providers?.length) throw rerr("misconfigured", "createRuntime: at least one provider is required");
    for (const k of ["max_speed_pct", "max_command_ms", "max_program_ms", "max_loop_ms"] as const) {
      if (!(o.profile.limits?.[k] > 0))
        throw rerr("misconfigured", `createRuntime: profile.limits.${k} must be a positive number`);
    }
    const dt = o.profile.drivetrain;
    if (dt) {
      for (const k of ["max_drive_cm", "max_turn_deg"] as const)
        if (!(dt[k] > 0))
          throw rerr("misconfigured", `createRuntime: profile.drivetrain.${k} must be a positive number`);
      const h: unknown = dt.heading;
      if (h !== undefined) {
        const { device, channel } = (typeof h === "object" && h !== null ? h : {}) as Record<string, unknown>;
        if (typeof device !== "string" || device === "" || typeof channel !== "string" || channel === "")
          throw rerr(
            "misconfigured",
            `createRuntime: profile.drivetrain.heading must be {device, channel} (a device id or a role, and one of its channels), got ${JSON.stringify(h)}`,
          );
      }
    }
    const built = o.providers.map((p) => (typeof p === "function" ? p(o.profile.limits) : p));
    const ids = built.map((p) => p.id);
    if (new Set(ids).size !== ids.length)
      throw rerr("misconfigured", `createRuntime: duplicate provider ids: ${ids.join(", ")}`);
    this.prof = o.profile;
    this.local = built;
    for (const p of built)
      if (!(p.stop_worst_ms > 0))
        throw rerr("misconfigured", `createRuntime: provider ${p.id} must declare stop_worst_ms > 0`);
    this.clock = o.clock ?? realClock;
    this.chunkMs = o.chunk_ms ?? 200;
    if (!(this.chunkMs > 0 && this.chunkMs <= MAX_CHUNK_MS))
      throw rerr("misconfigured", `createRuntime: chunk_ms must be in (0, ${MAX_CHUNK_MS}]`);
    this.backend = built[0]!.backend;
    this.scan = this.rescan();
    this.scan.catch(() => {}); // surfaced by ready() and by every call()
    for (const p of built) {
      const off = p.onDevicesChanged?.(() => {
        // A failed re-read is not hidden: describe_robot reports it until a later scan succeeds.
        void this.refresh().catch(() => {});
      });
      if (off) this.unsubscribe.push(off);
    }
  }
  get stop_worst_ms(): number {
    return Math.max(...this.local.map((p) => p.stop_worst_ms)) + STOP_OVERHEAD_MS;
  }
  private acting = 0; // moving calls in flight; explicit mode-switching reads are refused meanwhile
  private movesSent = 0; // moving operations handed to a provider, ever: a call compares it before and after
  private callerActivity: RobotActivity = "idle"; // activity of the call being planned, as its caller reported it
  private readonly unsubscribe: (() => void)[] = [];
  dispose(): void {
    this.disposed = true;
    this.retry?.abort();
    for (const off of this.unsubscribe.splice(0)) off();
  }

  // ---------- registry ----------
  profile(): RobotProfile {
    return this.prof;
  }
  devices(): DeviceSpec[] {
    return [...this.entries.values()].map((e) => e.spec);
  }
  ready(): Promise<void> {
    return this.scan;
  }
  refresh(): Promise<void> {
    this.retry?.abort(); // this attempt is the retry
    this.retry = undefined;
    // one scan at a time, in the order requested
    const attempt = this.scan.catch(() => {}).then(() => this.rescan());
    // Calls wait for the attempt. One that fails leaves the last good registry in place and is tried again;
    // with no registry at all (no scan ever succeeded) calls fail with it.
    this.scan = attempt.catch((err) => {
      this.scanFailed(err);
      if (!this.scanned) throw err;
    });
    this.scan.catch(() => {});
    attempt.catch(() => {});
    return attempt;
  }
  private scanFailed(err: unknown): void {
    const attempts = (this.scanFailure?.attempts ?? 0) + 1;
    this.scanFailure = { message: String((err as Error)?.message ?? err), attempts };
    if (this.disposed) return;
    const wait = new AbortController();
    this.retry = wait;
    void this.clock.sleep(Math.min(SCAN_RETRY_MS * 2 ** (attempts - 1), SCAN_RETRY_MAX_MS), wait.signal).then(() => {
      if (!wait.signal.aborted) void this.refresh().catch(() => {});
    });
  }

  private async rescan(): Promise<void> {
    const next = new Map<string, Entry>();
    for (const p of this.local)
      for (const d of await p.devices()) {
        // A pair that can coast between chunks must be brakeable on its own (never through provider.stop()).
        if (d.kind === "motor_pair" && !d.commands.some((c) => c.name === "brake"))
          throw rerr(
            "misconfigured",
            `motor_pair ${d.id} has no brake{} command; the runtime needs it to end a move after coasting chunks (provider ${p.id})`,
          );
        // The turn it makes is bounded by time alone: what a longer one still lacks is sent as another operation.
        const rotate = d.kind === "motor_pair" ? d.commands.find((c) => c.name === "rotate") : undefined;
        if (rotate && (rotate.bound.kind !== "ms" || rotate.bound.params?.length))
          throw rerr(
            "misconfigured",
            `motor_pair ${d.id}: the bound of its rotate{} command must be of kind ms without params, got ${JSON.stringify(rotate.bound)} (provider ${p.id})`,
          );
        // Such an encoder shows too little of 250 ms of motion to size the next operation by (CONTRACT §4).
        const blind =
          resolutionOf(d, WHEELS) > MIN_WHEEL_DEG && d.commands.find((c) => c.moves && c.bound.kind === "degrees");
        if (blind)
          throw rerr(
            "misconfigured",
            `${d.id}: its encoder shows steps of ${resolutionOf(d, WHEELS)} degrees, so its ${blind.name}{} command must declare a bound of kind ms, got ${JSON.stringify(blind.bound)} (provider ${p.id})`,
          );
        if (next.has(d.id)) throw rerr("misconfigured", `device id "${d.id}" is announced twice (provider ${p.id})`);
        const roles = new Set(d.roles ?? []);
        for (const [role, id] of Object.entries(this.prof.roles)) if (id === d.id) roles.add(role);
        next.set(d.id, { spec: { ...d, roles: [...roles] }, provider: p });
      }
    this.entries = next;
    this.scanned = true;
    this.scanFailure = undefined;
  }

  private roleMap(): Record<string, string> {
    const map: Record<string, string> = {};
    for (const e of this.entries.values()) for (const r of e.spec.roles) map[r] ??= e.spec.id;
    for (const [role, id] of Object.entries(this.prof.roles)) if (this.entries.has(id)) map[role] = id;
    return map;
  }

  private entry(name: unknown, field = "device"): Entry {
    if (typeof name !== "string" || !name)
      throw rerr("invalid_argument", `${field} must be a device id or role (string)`);
    const hit = this.entries.get(name) ?? this.entries.get(this.roleMap()[name] ?? "");
    if (hit) return hit;
    const roles = this.roleMap();
    const unplugged =
      this.prof.roles[name] && !this.entries.has(this.prof.roles[name]!)
        ? ` Role "${name}" points to ${this.prof.roles[name]}, which is not attached.`
        : "";
    throw rerr(
      "unknown_device",
      `No device or role "${name}".${unplugged} Valid device ids: ${[...this.entries.keys()].join(", ") || "(none)"}. Valid roles: ${Object.keys(roles).join(", ") || "(none)"}.`,
    );
  }
  private readonly resolver = { resolve: (name: string) => this.entry(name).spec };

  // ---------- reads ----------
  // Readings come back in the order requested, with the canonical device id; a value the provider did not
  // return is null with an error string.
  private async readEntry(e: Entry, channels: string[], allowModeSwitch = false): Promise<Reading[]> {
    if (!channels.length) return [];
    const got = await e.provider.read(e.spec.id, channels, allowModeSwitch ? { allow_mode_switch: true } : undefined);
    return channels.map((name) => {
      const r = got.find((x) => x.channel === name);
      const unit = e.spec.channels.find((c) => c.name === name)?.unit;
      if (!r)
        return {
          device: e.spec.id,
          channel: name,
          value: null,
          ...(unit ? { unit } : {}),
          ts: this.clock.now(),
          error: "the device returned no value for this channel",
        };
      return { ...r, device: e.spec.id, ...((r.unit ?? unit) ? { unit: r.unit ?? unit } : {}) };
    });
  }
  private readonly readFn = (device: string, channels: string[]) => this.readEntry(this.entry(device), channels);

  private channelsOf(e: Entry, names: unknown): string[] {
    const all = e.spec.channels;
    if (names === undefined) return all.filter((c) => c.type !== "image" && c.active !== false).map((c) => c.name); // active only: a read never switches a mode
    const list = names as string[];
    for (const n of list) {
      if (!all.some((c) => c.name === n))
        throw rerr(
          "unknown_channel",
          `Device ${e.spec.id} has no channel "${n}". Valid channels: ${all.map((c) => `${c.name} (${c.type})`).join(", ") || "(none)"}.`,
        );
    }
    return [...new Set(list)];
  }

  private planReadDevice(a: Args): Run {
    const e = this.entry(a.device);
    const names = this.channelsOf(e, a.channels);
    const images = names.filter((n) => e.spec.channels.find((c) => c.name === n)!.type === "image");
    if (images.length > 1)
      throw rerr("invalid_argument", `channels: request one image channel per call, got ${images.join(", ")}`);
    // Only a channel named by the caller may switch a sensor mode, and only while nothing is moving.
    const switching =
      a.channels === undefined ? [] : names.filter((n) => e.spec.channels.find((c) => c.name === n)!.active === false);
    const activity = this.callerActivity;
    return async () => {
      if (switching.length && (this.acting > 0 || activity !== "idle"))
        throw rerr(
          "busy",
          `Reading ${switching.map((n) => `${e.spec.id}.${n}`).join(", ")} needs a sensor mode switch, which is only done while the robot is idle (it is ${this.acting > 0 ? "acting" : activity}). Retry when it ends, or read the active channels (omit channels).`,
        );
      const readings = await this.readEntry(e, names, switching.length > 0);
      let image: ImagePayload | undefined;
      const out = readings.map((r) => {
        if (r.channel !== images[0]) return r;
        if (!r.image)
          return r.error ? r : { ...r, value: null, error: "the device returned no image for this channel" };
        const age_ms = Math.max(0, Math.round(r.image.age_ms));
        if (age_ms > STALE_IMAGE_MS)
          throw rerr(
            "stale_image",
            `Frame from ${r.device}.${r.channel} is ${age_ms} ms old (limit ${STALE_IMAGE_MS} ms). The source stopped sending frames; retry, or check the device.`,
          );
        image = { mime: r.image.mime, b64: r.image.b64, age_ms };
        return { device: r.device, channel: r.channel, value: null, image: true, mime: image.mime, age_ms, ts: r.ts };
      });
      // {readings}: the shape read_all and wait_until return
      const data = { readings: out };
      return image ? { data, image } : { data };
    };
  }

  private planReadAll(): Run {
    return async () => {
      const t0 = this.clock.now();
      const groups = await Promise.all(
        [...this.entries.values()].map(async (e) => {
          const names = this.channelsOf(e, undefined);
          try {
            return await this.readEntry(e, names);
          } catch (err) {
            const msg =
              err instanceof RuntimeError
                ? `${err.code}: ${err.message}`
                : `read failed: ${String((err as Error)?.message ?? err)}`;
            return names.map((channel): Reading => ({
              device: e.spec.id,
              channel,
              value: null,
              ts: this.clock.now(),
              error: msg,
            }));
          }
        }),
      );
      return { data: { readings: groups.flat(), ms: Math.round(this.clock.now() - t0) } };
    };
  }

  private planSample(a: Args): Run {
    const e = this.entry(a.device);
    const [name] = this.channelsOf(e, [a.channel]);
    const ch = e.spec.channels.find((c) => c.name === name)!;
    if (ch.type !== "number")
      throw rerr(
        "invalid_argument",
        `channel "${ch.name}" of ${e.spec.id} is ${ch.type}; sample_device needs a number channel. Number channels: ${
          e.spec.channels
            .filter((c) => c.type === "number")
            .map((c) => c.name)
            .join(", ") || "(none)"
        }.`,
      );
    const cap = Math.min(MAX_SAMPLE_HZ, ch.max_rate_hz ?? MAX_SAMPLE_HZ);
    const rate_hz = Math.min((a.rate_hz as number | undefined) ?? 10, cap);
    const duration = a.duration_ms as number;
    return async (signal) => {
      const t0 = this.clock.now();
      const period = 1000 / rate_hz;
      const samples: [number, number | null][] = [];
      for (let i = 0; !signal.aborted; i++) {
        const [r] = await this.readEntry(e, [name!]);
        if (r!.error === "mode_switch_required")
          throw fixedBy(
            ["read_device"],
            rerr(
              "invalid_argument",
              `Channel ${e.spec.id}.${name} is not active: its sensor is in another mode, and sampling never switches a sensor mode. While the robot is idle, call read_device with device "${e.spec.id}" and channels ["${name}"] to switch the mode, then send this call again.`,
            ),
          );
        samples.push([Math.round(this.clock.now() - t0), typeof r!.value === "number" ? r!.value : null]);
        const nextAt = (i + 1) * period;
        if (nextAt > duration) break;
        await this.clock.sleep(Math.max(0, t0 + nextAt - this.clock.now()), signal);
      }
      const vals = samples.map((s) => s[1]).filter((v): v is number => v !== null);
      const stats = vals.length
        ? {
            min: Math.min(...vals),
            max: Math.max(...vals),
            mean: vals.reduce((x, y) => x + y, 0) / vals.length,
            last: vals[vals.length - 1]!,
          }
        : { min: null, max: null, mean: null, last: null };
      return {
        data: {
          samples,
          ...stats,
          rate_hz,
          ...(ch.unit ? { unit: ch.unit } : {}),
          ...(signal.aborted ? { reason: "preempted" } : {}),
        },
      };
    };
  }

  private planWaitUntil(a: Args): Run {
    const cond = compileCondition(a.condition, this.resolver);
    const timeout = a.timeout_ms as number;
    const period = 1000 / ((a.poll_hz as number | undefined) ?? 20);
    return async (signal) => {
      const t0 = this.clock.now();
      const ev = makeEvaluator(cond, this.readFn);
      for (;;) {
        const r = await ev.poll();
        const ms = Math.round(this.clock.now() - t0);
        if (r.met) return { data: { met: true, reason: "condition_met", ms, readings: r.readings } };
        if (signal.aborted) return { data: { met: false, reason: "preempted", ms, readings: r.readings } };
        if (ms >= timeout) return { data: { met: false, reason: "timeout", ms, readings: r.readings } };
        // A poll without a value is asked again soon: it is an answer only when it repeats (conditions.ts).
        await this.clock.sleep(Math.min(r.unreadable ? UNTIL_POLL_MS : period, timeout - ms), signal);
      }
    };
  }

  // ---------- drivetrain ----------
  private drivetrain(tool: string): { dt: Drivetrain; pair: Entry; cmd: CommandSpec } {
    const dt = this.prof.drivetrain;
    // the fix is the same for every reason below: the robot's actuators are its devices
    const unsupported = (message: string) =>
      fixedBy(["describe_robot", "command_device"], rerr("unsupported", message));
    if (!dt)
      throw unsupported(
        `${tool}: this robot has no drivetrain in its profile (describe_robot shows drivetrain: null), so it cannot drive, turn or arc. Its motors are devices: describe_robot lists them, command_device moves one.`,
      );
    if (
      dt.type !== "differential" ||
      !(dt.wheel_diameter_cm > 0) ||
      !(dt.axle_track_cm > 0) ||
      (dt.forward_sign !== 1 && dt.forward_sign !== -1)
    ) {
      throw unsupported(
        `${tool}: the profile's drivetrain is not a valid differential drive (needs wheel_diameter_cm > 0, axle_track_cm > 0, forward_sign 1 or -1).`,
      );
    }
    const pair = this.entries.get(dt.pair_device);
    if (!pair)
      throw unsupported(
        `${tool}: drivetrain pair device "${dt.pair_device}" is not attached. Attached devices: ${[...this.entries.keys()].join(", ") || "(none)"}.`,
      );
    const cmd = pair.spec.commands.find((c) => c.name === "run_pair");
    const hasEnc = ["left_deg", "right_deg"].every((n) => pair.spec.channels.some((c) => c.name === n));
    if (!cmd || !hasEnc)
      throw unsupported(
        `${tool}: drivetrain pair device ${pair.spec.id} must expose command run_pair and channels left_deg, right_deg (kind motor_pair); it is kind ${pair.spec.kind}.`,
      );
    return { dt, pair, cmd };
  }

  // The heading channel the drivetrain names (CONTRACT §3), when its device is attached and has that numeric
  // channel. Nothing else is a heading source: no device is picked by its kind or its role.
  // `error` says why a declared heading cannot be used as the devices stand: describe_robot shows it as
  // heading_error, and a move that measured with the wheels carries it in measured.heading_error.
  private heading(dt: Drivetrain): { entry: Entry; channel: string } | { error: string } | undefined {
    const h = dt.heading;
    if (!h) return undefined;
    const e = this.entries.get(h.device) ?? this.entries.get(this.roleMap()[h.device] ?? ""); // id, then role
    if (!e)
      return {
        error: `the heading device "${h.device}" is not attached (attached: ${[...this.entries.keys()].join(", ") || "none"})`,
      };
    const c = e.spec.channels.find((x) => x.name === h.channel);
    const numeric = e.spec.channels.filter((x) => x.type === "number").map((x) => x.name);
    if (!c || c.type !== "number")
      return {
        error: `the heading device ${e.spec.id} (kind ${e.spec.kind}) has no numeric channel "${h.channel}" (its numeric channels: ${numeric.join(", ") || "none"})`,
      };
    if (c.active === false)
      return {
        error: `the heading channel ${e.spec.id}.${h.channel} is not active: its sensor is in another mode, and a move never switches a sensor mode (read_device naming the channel switches it)`,
      };
    return { entry: e, channel: h.channel };
  }

  private speed(a: Args): { asked: number; speed: number; clamps: Clamp[] } {
    const asked = (a.speed_pct as number | undefined) ?? 30;
    const speed = Math.min(asked, this.prof.limits.max_speed_pct);
    return { asked, speed, clamps: cut("speed_pct", asked, speed, false) };
  }

  // The smallest move of a drivetrain (CONTRACT §4): MIN_WHEEL_DEG of rotation of its leading wheel, or one count
  // of a coarser encoder. A nonzero
  // target under it is answered as done with nothing sent, and the result carries the note returned here: a
  // script that computes a correction (turn(90 - measured)) gets an answer it can go on from. A target of
  // exactly 0 asks for no motion and has no note.
  private underSmallestStep(
    tool: string,
    field: string,
    asked: number,
    unit: string,
    leadDeg: number,
    perDeg: number, // units of `field` per degree of the leading wheel
    pair: Entry,
  ): string | undefined {
    const step = Math.max(MIN_WHEEL_DEG, resolutionOf(pair.spec, WHEELS));
    if (leadDeg === 0 || Math.abs(leadDeg) >= step) return undefined;
    const min = Math.ceil(step * perDeg * 100) / 100;
    return `${tool}: ${field} ${asked} is below the smallest move of this drivetrain, ${min} ${unit} (${round1(step)} degree${step === 1 ? "" : "s"} of wheel rotation, the step its wheels are measured in): nothing was sent and nothing moved.`;
  }

  private planDrive(a: Args): Run {
    const { dt, pair } = this.drivetrain("drive");
    const asked = a.distance_cm as number;
    const dist = Math.sign(asked) * Math.min(Math.abs(asked), dt.max_drive_cm);
    const sp = this.speed(a);
    const wheel = (dt.forward_sign * 360 * dist) / (Math.PI * dt.wheel_diameter_cm);
    const note = this.underSmallestStep(
      "drive",
      "distance_cm",
      asked,
      "cm",
      wheel,
      (Math.PI * dt.wheel_diameter_cm) / 360,
      pair,
    );
    const until = a.until === undefined ? undefined : compileCondition(a.until, this.resolver, "until");
    return moving((signal) =>
      this.move(
        "drive",
        { distance_cm: asked, speed_pct: sp.asked },
        { distance_cm: note ? 0 : dist, speed_pct: sp.speed },
        [...cut("distance_cm", asked, dist, true), ...sp.clamps],
        note ? 0 : wheel,
        note ? 0 : wheel,
        sp.speed,
        until,
        signal,
        note,
      ),
    );
  }

  private planTurn(a: Args): Run {
    const { dt, pair } = this.drivetrain("turn");
    const asked = a.angle_deg as number;
    const angle = Math.sign(asked) * Math.min(Math.abs(asked), dt.max_turn_deg);
    const sp = this.speed(a);
    const w = (dt.forward_sign * angle * dt.axle_track_cm) / dt.wheel_diameter_cm; // positive angle = counter-clockwise: right wheel forward
    const perDeg = dt.wheel_diameter_cm / dt.axle_track_cm;
    const note = this.underSmallestStep("turn", "angle_deg", asked, "deg", w, perDeg, pair);
    const until = a.until === undefined ? undefined : compileCondition(a.until, this.resolver, "until");
    const requested = { angle_deg: asked, speed_pct: sp.asked };
    const clamps = [...cut("angle_deg", asked, angle, true), ...sp.clamps];
    const wheels = (signal: AbortSignal, small: string | undefined) =>
      this.move(
        "turn",
        requested,
        { angle_deg: small ? 0 : angle, speed_pct: sp.speed },
        clamps,
        small ? 0 : -w,
        small ? 0 : w,
        sp.speed,
        until,
        signal,
        small,
      );
    // CONTRACT §4, Turning by the heading: the pair's own rotate, when the heading it turns by is the drivetrain's.
    const rotate = pair.spec.commands.find((c) => c.name === "rotate");
    const heading = this.heading(dt);
    if (!rotate || !heading || "error" in heading || heading.entry.provider !== pair.provider)
      return moving((signal) => wheels(signal, note));
    const shows = resolutionOf(heading.entry.spec, [heading.channel]);
    const smallest = Math.max(MIN_WHEEL_DEG * perDeg, shows);
    if (Math.abs(angle) < smallest) {
      const why =
        shows > MIN_WHEEL_DEG * perDeg
          ? `the step of its heading channel ${heading.entry.spec.id}.${heading.channel}`
          : `what ${MIN_WHEEL_DEG} degree of wheel rotation turns`;
      const min = Math.ceil(smallest * 100) / 100;
      return moving((signal) =>
        wheels(
          signal,
          angle === 0
            ? undefined
            : `turn: angle_deg ${asked} is below the smallest move of this drivetrain, ${min} deg (${why}): nothing was sent and nothing moved.`,
        ),
      );
    }
    return moving(
      async (signal) =>
        (await this.turnByHeading({
          dt,
          pair,
          rotate,
          heading,
          angle,
          smallest,
          speed: sp.speed,
          until,
          signal,
          report: { requested, applied: { angle_deg: angle, speed_pct: sp.speed } },
          clamps,
        })) ?? wheels(signal, note),
    );
  }

  // A move the device closes by itself, watched (CONTRACT §4, Whole operations): each operation is sent all that is
  // missing, and only the device's own time bound splits the move. `next` gives the arguments of the next operation,
  // or how the move ended when nothing is missing; `judge` sees each operation after `look` read the pair with
  // nothing running, and gives a reason when the move ends there.
  private async whole(o: {
    pair: Entry;
    cmd: CommandSpec;
    until: CompiledCondition | undefined;
    signal: AbortSignal;
    t0: number;
    next(): Record<string, Value> | StopReason;
    look(): Promise<unknown>;
    judge(res: CommandResult, ran: number, ops: number): StopReason | undefined | Promise<StopReason | undefined>;
    measured(): Record<string, Value>;
    /** The error to throw when an operation, or the reading after it, failed. */
    broken(error: unknown, ops: number): Promise<unknown>;
  }): Promise<{ reason: StopReason; clamped: boolean; ops: number; readings?: Reading[]; check?: string }> {
    const { pair, signal } = o;
    let flying: AbortController | undefined;
    let ops = 0;
    let clamped = false;
    let check: string | undefined;
    const mon = o.until && this.monitor(o.until, () => flying?.abort(), signal);
    // The watch's verdict; what it could not read ends the move with what was measured.
    const met = async (poll: () => Promise<boolean> | boolean | undefined): Promise<boolean> => {
      try {
        return (await poll()) ?? false;
      } catch (error) {
        if (ops === 0)
          await o.look().catch(() => {
            throw error; // the pair cannot be read either: the watch's error stands
          });
        throw this.endedMove(error, o.measured(), ops);
      }
    };
    try {
      let reason: StopReason | undefined = (await met(() => mon?.first)) ? "condition_met" : undefined;
      while (!reason) {
        const budgetMs = o.t0 + this.prof.limits.max_command_ms - this.clock.now();
        if (signal.aborted) reason = "preempted";
        else if (budgetMs <= 0) reason = "timeout";
        if (reason) break;
        const args = o.next();
        if (typeof args === "string") {
          reason = args;
          break;
        }
        const op = new AbortController();
        const settled = new AbortController();
        const preempt = () => op.abort();
        signal.addEventListener("abort", preempt, { once: true });
        let spent = false;
        void this.clock.sleep(budgetMs, settled.signal).then(async () => {
          await this.clock.sleep(0, settled.signal); // a device that ends by itself at this very instant wins the tie
          if (settled.signal.aborted || op.signal.aborted) return;
          spent = true;
          op.abort();
        });
        let res: CommandResult;
        const sent = this.clock.now();
        let ran = 0;
        flying = op;
        ops++;
        this.movesSent++;
        try {
          res = await pair.provider.command(pair.spec.id, o.cmd.name, args, op.signal);
          // the link's round trip is no motion: an operation lasts its bound at most
          ran = Math.min(this.clock.now() - sent, o.cmd.bound.max);
          flying = undefined;
          await o.look();
        } catch (error) {
          throw await o.broken(error, ops);
        } finally {
          flying = undefined;
          settled.abort();
          signal.removeEventListener("abort", preempt);
        }
        clamped ||= res.clamped;
        if (signal.aborted) reason = "preempted";
        else if (await met(() => mon?.state())) reason = "condition_met";
        else if (spent) reason = "timeout";
        else if (res.reason === "preempted") reason = "preempted";
        else reason = await o.judge(res, ran, ops);
        if (reason === "stalled") check = res.check;
        if (!reason && (await met(() => mon?.fresh()))) reason = "condition_met";
      }
      const readings = reason === "condition_met" ? mon?.readings() : undefined;
      return { reason, clamped, ops, check, ...(readings ? { readings } : {}) };
    } finally {
      mon?.stop();
    }
  }

  private wholeResult(
    report: { requested: Record<string, Value>; applied: Record<string, Value> },
    measured: Record<string, Value>,
    clamps: Clamp[],
    run: { reason: StopReason; clamped: boolean; ops: number; readings?: Reading[]; check?: string },
    saw: string | undefined,
    t0: number,
  ): RuntimeResult {
    const problem = withCheck(saw, run.check);
    return {
      data: {
        ...report,
        measured,
        ...clampFields(run.reason, clamps, run.clamped),
        ...(run.readings ? { readings: run.readings } : {}),
        ...(problem ? { problem } : {}),
        chunks: run.ops,
        ms: Math.round(this.clock.now() - t0),
      },
    };
  }

  // A turn the device closes on its own heading sensor (CONTRACT §4, Turning by the heading). What is missing always
  // comes from the heading channel, read with nothing running. Resolves to undefined when the channel gives no
  // number before anything was sent: the wheels then make the turn, and say why.
  private async turnByHeading(o: {
    dt: Drivetrain;
    pair: Entry;
    rotate: CommandSpec;
    heading: { entry: Entry; channel: string };
    angle: number;
    smallest: number;
    speed: number;
    until: CompiledCondition | undefined;
    signal: AbortSignal;
    report: { requested: Record<string, Value>; applied: Record<string, Value> };
    clamps: Clamp[];
  }): Promise<RuntimeResult | undefined> {
    const { pair, heading } = o;
    const t0 = this.clock.now();
    const start = await this.lookAt(pair, heading);
    if (start.g.angle === undefined) return undefined;
    const h0 = start.g.angle;
    let at = start;
    const look = async () => void (at = await this.lookAt(pair, heading));
    const measured = () => this.moveMeasured(o.dt, start, at, heading);
    const dir = Math.sign(o.angle);
    const target = Math.abs(o.angle);
    const far = Math.max(TURN_OFF_DEG, 0.1 * target, o.smallest);
    let asked = target; // by the latest operation
    let missing = target;
    let noProgress = 0;
    let problem: string | undefined;
    // Whether the turn that ended by itself is the one that was asked.
    const verdict = (): StopReason => {
      if (Math.abs(missing) <= far) return "completed";
      problem = `the turn ended with the heading ${round1(target - missing)} degrees along the ${round1(target)} asked, more than ${round1(far)} off: check the heading sensor ${heading.entry.spec.id} and what the robot turns on.`;
      return "stalled";
    };
    const run = await this.whole({
      pair,
      cmd: o.rotate,
      until: o.until,
      signal: o.signal,
      t0,
      look,
      measured,
      next: () => {
        asked = missing;
        return { angle_deg: (dir * Math.round(asked * 100)) / 100, speed_pct: o.speed };
      },
      judge: async (res, _ran, ops) => {
        if (at.g.angle === undefined && res.reason !== "stalled") await look(); // one lost reading is no silent sensor
        const now = at.g.angle;
        if (now === undefined) {
          if (res.reason === "stalled") return "stalled";
          const error = rerr(
            "device_offline",
            `${at.g.error}, so where the turn ended is not known, and a turn that began on the heading is never judged or continued by the wheels.`,
          );
          throw await this.brokenTurn(error, pair, ops, async () => measured());
        }
        missing = target - dir * (now - h0);
        const gained = asked - missing;
        if (gained < -3) {
          problem = `reversed: operation ${ops} asked rotate angle_deg ${round1(dir * asked)} but ${heading.entry.spec.id}.${heading.channel} moved ${round1(dir * gained)} (opposite direction). The turn was stopped and braked; check how the heading sensor and the motors are mounted.`;
          return "stalled";
        }
        if (res.reason === "stalled") return "stalled";
        if (res.reason !== "timeout" || missing < o.smallest) return verdict();
        noProgress = gained < Math.min(1, 0.1 * asked) ? noProgress + 1 : 0;
        return noProgress >= 3 ? "stalled" : undefined;
      },
      broken: (error, ops) =>
        this.brokenTurn(error, pair, ops, async () => {
          await look();
          return measured();
        }),
    });
    return this.wholeResult(o.report, measured(), o.clamps, run, problem, t0);
  }

  // drive, turn and arc on a pair with a coarse encoder (CONTRACT §4, Coarse encoders). Each operation is sent, in
  // whole counts, what every wheel is still missing by its own readings; the device keeps the two in step.
  private async moveInCounts(o: {
    dt: Drivetrain;
    pair: Entry;
    cmd: CommandSpec;
    left: number; // wheel degrees, forward_sign applied
    right: number;
    speed: number;
    until: CompiledCondition | undefined;
    signal: AbortSignal;
    report: { requested: Record<string, Value>; applied: Record<string, Value> };
    clamps: Clamp[];
    note: string | undefined;
  }): Promise<RuntimeResult> {
    const { dt, pair } = o;
    const t0 = this.clock.now();
    const declared = this.heading(dt);
    const gyro = declared && "entry" in declared ? declared : undefined;
    const count = resolutionOf(pair.spec, WHEELS);
    const counts = (deg: number) => Math.round(deg / count);
    const target = { l: counts(o.left), r: counts(o.right) }; // everything below is in counts, except headings
    const sides = (["l", "r"] as const).filter((k) => target[k] !== 0);
    const name = { l: "left_deg", r: "right_deg" };
    let first: Promise<MoveReading> | undefined;
    let start: MoveReading | undefined;
    let at: MoveReading | undefined; // read with nothing running since the latest operation
    const look = async () => {
      first ??= this.lookAt(pair, gyro);
      start = await first;
      at = await this.lookAt(pair, gyro);
    };
    const measured = () => this.moveMeasured(dt, start!, at!, declared);
    /** Counts done along the target, by the readings. */
    const done = (k: "l" | "r") => (at ? counts(at.enc[k] - start!.enc[k]) * Math.sign(target[k]) : 0);
    const missing = (k: "l" | "r") => Math.abs(target[k]) - done(k);
    // Heading change, in degrees, that a difference between the wheels makes where nothing slips.
    const perCount = (dt.forward_sign * count * dt.wheel_diameter_cm) / (2 * dt.axle_track_cm);
    const turned = () =>
      at?.g.angle === undefined || start?.g.angle === undefined ? undefined : at.g.angle - start.g.angle;
    const brake: Record<string, Value> = "brake" in o.cmd.params.properties ? { brake: true } : {};
    let problem: string | undefined;
    const lags = (k: "l" | "r") =>
      `${name[k]} turned ${done(k) * count} of the ${Math.abs(target[k]) * count} degrees asked`;
    const verdict = (): StopReason => {
      const deg = { l: target.l * count, r: target.r * count };
      problem =
        this.unfinished(dt, start!, at!, deg, count, () => count) ??
        this.headingOff(dt, start!, at!, { l: o.left, r: o.right }, count);
      return problem ? "stalled" : "completed";
    };
    let asked = { l: 0, r: 0 }; // by the latest operation, signed
    let before = { l: 0, r: 0 }; // done when it was sent
    let still = 0; // ms the latest operations lasted without a count from either wheel
    const owed = { l: 0, r: 0 }; // counts each wheel should have shown beside the other since its last one
    const run = await this.whole({
      pair,
      cmd: o.cmd,
      until: o.until,
      signal: o.signal,
      t0,
      look,
      measured,
      next: () => {
        // sent together with the first operation: the pair serves it before that operation starts (CONTRACT §4)
        if (sides.length && !first) (first = this.lookAt(pair, gyro)).catch(() => {});
        let rest = { l: Math.max(0, missing("l")), r: Math.max(0, missing("r")) };
        // Wheels sent the same way whose counts differ while the heading did not follow the difference: the device
        // holds the heading, and evening the counts out would turn the robot. The mean of the two is the distance.
        const h = turned();
        const split = (done("r") - done("l")) * Math.sign(target.l) * perCount;
        if (target.l === target.r && split && h !== undefined && Math.abs(h) < Math.abs(h - split)) {
          const mean = Math.max(0, Math.round((missing("l") + missing("r")) / 2));
          rest = { l: mean, r: mean };
        }
        if (!sides.some((k) => rest[k])) return at ? verdict() : "completed";
        asked = { l: rest.l * Math.sign(target.l), r: rest.r * Math.sign(target.r) };
        before = { l: done("l"), r: done("r") };
        return { left_deg: asked.l * count, right_deg: asked.r * count, speed_pct: o.speed, ...brake };
      },
      judge: (res, ran, ops) => {
        const sent = sides.filter((k) => asked[k]);
        const gained = { l: done("l") - before.l, r: done("r") - before.r };
        // one count backwards is an edge of the encoder, two are a reversal
        const back = sent.find((k) => gained[k] <= -2);
        if (back) {
          problem = `reversed: operation ${ops} asked ${o.cmd.name} ${name[back]} ${asked[back] * count} but ${pair.spec.id} moved ${gained[back] * Math.sign(target[back]) * count} (opposite direction). The move was stopped and braked; check the driver and how the motors are mounted (drivetrain.forward_sign).`;
          return "stalled";
        }
        const [a, b] = sent.map((k) => gained[k] / Math.abs(asked[k])) as [number, number?];
        const behind = b === undefined || a === b ? undefined : sent[a < b ? 0 : 1]!;
        if (res.reason === "stalled") {
          if (behind && missing(behind) > 1) problem = `${lags(behind)}: that wheel is blocked.`;
          return "stalled";
        }
        if (res.reason !== "timeout") return verdict();
        still = sent.some((k) => gained[k] > 0) ? 0 : still + ran;
        for (const k of sent) {
          const other = k === "l" ? "r" : "l";
          const share = asked[other] ? (gained[other] * Math.abs(asked[k])) / Math.abs(asked[other]) : 0;
          owed[k] = gained[k] > 0 ? 0 : owed[k] + Math.max(0, share);
          if (owed[k] < 3) continue;
          problem = `${lags(k)} while the other wheel went on: that wheel is blocked. The pair was braked.`;
          return "stalled";
        }
        return still >= (1000 * count) / SLOWEST_WHEEL_DEG_S ? "stalled" : undefined;
      },
      broken: async (error) => error,
    });
    if (!at) await look(); // nothing was sent
    if (run.reason === "timeout" && run.ops)
      problem = countedNothing({ left_deg: target.l * count, right_deg: target.r * count }, measured());
    const result = this.wholeResult(o.report, measured(), o.clamps, run, problem, t0);
    if (o.note) result.data = { ...(result.data as object), note: o.note };
    return result;
  }

  // The error of a turn that could not go on: the pair is braked first, then what it had done is measured.
  private async brokenTurn(
    error: unknown,
    pair: Entry,
    ops: number,
    measure: () => Promise<Record<string, Value>>,
  ): Promise<unknown> {
    try {
      await pair.provider.command(pair.spec.id, "brake", {}, new AbortController().signal);
    } catch (e) {
      if (!(error instanceof RuntimeError)) return error;
      const message = `${error.message} The pair could not be braked: ${(e as Error).message}`;
      return new RuntimeError(error.code, message, error.retryable).from(error);
    }
    const measured = await measure().catch(() => undefined);
    return measured ? this.endedMove(error, measured, ops) : error; // the wheels cannot be read either
  }

  // radius_cm > 0 to the robot's center; angle_deg = heading change (positive = curve left); direction = which
  // way the robot travels. Wheel paths: center path ± heading change × half the axle track.
  private planArc(a: Args): Run {
    const { dt, pair } = this.drivetrain("arc");
    const radius = a.radius_cm as number;
    const asked = a.angle_deg as number;
    const direction = (a.direction as "forward" | "backward" | undefined) ?? "forward";
    let angle = Math.sign(asked) * Math.min(Math.abs(asked), dt.max_turn_deg);
    const path = Math.abs((radius * angle * Math.PI) / 180); // distance travelled by the robot's center
    if (path > dt.max_drive_cm) angle *= dt.max_drive_cm / path;
    const sp = this.speed(a);
    const theta = (angle * Math.PI) / 180;
    const center = (direction === "forward" ? 1 : -1) * radius * Math.abs(theta);
    const toDeg = (cm: number) => (dt.forward_sign * 360 * cm) / (Math.PI * dt.wheel_diameter_cm);
    const left = toDeg(center - (theta * dt.axle_track_cm) / 2);
    const right = toDeg(center + (theta * dt.axle_track_cm) / 2);
    // the outer wheel leads: its path per degree of heading is (radius + half the axle track)
    const lead = Math.abs(left) >= Math.abs(right) ? left : right;
    const note = this.underSmallestStep(
      "arc",
      "angle_deg",
      asked,
      "deg",
      lead,
      (dt.wheel_diameter_cm * 180) / (360 * (radius + dt.axle_track_cm / 2)),
      pair,
    );
    const until = a.until === undefined ? undefined : compileCondition(a.until, this.resolver, "until");
    return moving((signal) =>
      this.move(
        "arc",
        { radius_cm: radius, angle_deg: asked, direction, speed_pct: sp.asked },
        { radius_cm: radius, angle_deg: note ? 0 : round1(angle), direction, speed_pct: sp.speed },
        [
          ...(angle !== asked ? [{ arg: "angle_deg", requested: asked, applied: round1(angle), target: true }] : []),
          ...sp.clamps,
        ],
        note ? 0 : left,
        note ? 0 : right,
        sp.speed,
        until,
        signal,
        note,
      ),
    );
  }

  // One read of a device, timed: the latest round trip of its provider's link.
  private async timedRead(e: Entry, channels: string[]): Promise<Reading[]> {
    const asked = this.clock.now();
    const got = await this.readEntry(e, channels);
    const took = this.clock.now() - asked;
    this.linkMs.set(e.provider, took);
    this.linkAt.set(e.provider, this.clock.now());
    const seen = this.linkSeen.get(e.provider) ?? [];
    seen.push(took);
    if (seen.length > LINK_WINDOW) seen.shift();
    this.linkSeen.set(e.provider, seen);
    return got;
  }
  // The round trip the link is good for: the larger of its latest timed read and a high percentile of the
  // recent ones, never the best one. Unknown until the link was timed LINK_MIN_SAMPLES times.
  private linkSlowMs(p: Provider): number | undefined {
    const seen = this.linkSeen.get(p);
    const latest = this.linkMs.get(p);
    if (!seen || seen.length < LINK_MIN_SAMPLES || latest === undefined) return undefined;
    const sorted = [...seen].sort((a, b) => a - b);
    return Math.max(latest, sorted[Math.ceil(LINK_PERCENTILE * sorted.length) - 1]!);
  }
  private async encoders(pair: Entry): Promise<{ l: number; r: number }> {
    const [l, r] = await this.timedRead(pair, ["left_deg", "right_deg"]);
    if (typeof l!.value !== "number" || typeof r!.value !== "number")
      throw rerr(
        "internal",
        `Could not read wheel encoders of ${pair.spec.id}: ${l!.error ?? r!.error ?? "no numeric value"}. The move was not continued.`,
      );
    return { l: l!.value, r: r!.value };
  }
  /** describe_robot's heading_error: null when the drivetrain names no heading or the named channel is usable. */
  private headingError(): string | null {
    const h = this.prof.drivetrain && this.heading(this.prof.drivetrain);
    return h && "error" in h
      ? `${h.error}. drive, turn and arc measure the heading from the wheel encoders (measured.source encoders) until this is fixed.`
      : null;
  }
  /** One reading of the heading channel: the angle, or why there is none (the wheels then measure the heading). */
  private async headingAngle(h: { entry: Entry; channel: string } | undefined): Promise<HeadingRead> {
    if (!h) return {};
    const where = `${h.entry.spec.id}.${h.channel}`;
    try {
      const [r] = await this.readEntry(h.entry, [h.channel]);
      return typeof r!.value === "number"
        ? { angle: r!.value }
        : { error: `the heading channel ${where} gave no number: ${r!.error ?? "no numeric value"}` };
    } catch (e) {
      return { error: `the heading channel ${where} could not be read: ${(e as Error).message}` };
    }
  }

  // Watches a condition for as long as the caller keeps operations running (CONTRACT §4): polls its devices
  // every max(UNTIL_POLL_MS, the round trip of one such read) and calls `trip` the
  // moment it is met or cannot be evaluated, so the caller aborts the operation in flight instead of waiting
  // for it to end. One poll at a time; reads here never switch a sensor mode.
  private monitor(cond: CompiledCondition, trip: () => void, signal: AbortSignal): Monitor {
    const ev = makeEvaluator(cond, this.readFn);
    let met = false,
      failed = false,
      stopped = false,
      error: unknown,
      started = 0,
      done = 0,
      wanted = 1;
    let deciding: Reading[] | undefined;
    let nap: AbortController | undefined;
    let waiters: (() => void)[] = [];
    const wake = () => {
      for (const w of waiters.splice(0)) w();
    };
    const settled = () => met || failed || stopped;
    const result = () => {
      if (failed) throw error;
      return met;
    };
    // Whoever waits for a poll also stops waiting when the call is aborted: the answer is then what is known.
    const until = async (n: number) => {
      while (done < n && !settled() && !signal.aborted) await new Promise<void>((r) => waiters.push(r));
      return result();
    };
    signal.addEventListener("abort", wake, { once: true });
    void (async () => {
      while (!settled()) {
        const asked = this.clock.now();
        started++;
        let decided = true;
        try {
          const r = await ev.poll();
          if (r.met) {
            met = true;
            deciding = r.readings;
          }
          decided = !r.unreadable; // a poll without a value is no answer: whoever waits for a poll waits on
        } catch (err) {
          failed = true;
          error = err;
        }
        if (decided) done = started;
        if (stopped) break;
        if (met || failed) trip();
        wake();
        if (settled() || (decided && wanted > done)) continue;
        const took = this.clock.now() - asked;
        nap = new AbortController();
        await this.clock.sleep(Math.max(UNTIL_POLL_MS, took) - took, nap.signal);
        nap = undefined;
      }
      wake();
    })();
    const first = until(1);
    first.catch(() => {}); // surfaced by whoever awaits it
    return {
      first,
      state: result,
      readings: () => deciding,
      fresh: () => {
        wanted = started + 1;
        nap?.abort();
        return until(wanted);
      },
      stop: () => {
        stopped = true;
        signal.removeEventListener("abort", wake);
        nap?.abort();
        wake();
      },
    };
  }

  // The only chunker (CONTRACT §4). Splits one bounded motion into operations of about chunk_ms (never more
  // than 250 ms of device time, which the provider enforces on the hardware), coasting between chunks
  // (brake:false) and braking on the last one. Under `until` the condition is watched while every operation
  // runs and ends it the moment it is met, and the runtime also ends every operation itself at 250 ms of
  // motion, whatever bound the device declares. `targets` are the totals of the command's bound params; every
  // chunk sends the same fraction of each.
  private async chunked(o: {
    entry: Entry;
    cmd: CommandSpec;
    base: Record<string, Value>;
    targets: Record<string, number>;
    unit: "degrees" | "ms"; // what the targets measure; ms targets are sliced by time, degree targets adaptively
    track?: Track; // an independent measurement of progress; absent → the provider's `measured` is used
    until?: CompiledCondition; // watched for the whole run; ends it with reason condition_met
    signal: AbortSignal;
    t0: number;
  }): Promise<{
    reason: StopReason;
    chunks: number;
    clamped: boolean;
    measured: Record<string, Value>;
    braked: boolean;
    problem?: string;
    // The readings that met `until`, when the run ended with reason condition_met.
    readings?: Reading[];
    // The watch of `until` could not evaluate the condition: the move ended there, braked like any early end.
    // The caller reads what was done and throws the error with it.
    failure?: { error: unknown };
  }> {
    const { entry, cmd, signal } = o;
    const keys = Object.keys(o.targets);
    const lead = Math.max(...keys.map((k) => Math.abs(o.targets[k]!)));
    const leadKey = keys.find((k) => Math.abs(o.targets[k]!) === lead)!;
    const byTime = o.unit === "ms";
    // The command's own bound caps one operation when it is in the same unit as the targets.
    const opCap = cmd.bound.kind === o.unit ? cmd.bound.max : Infinity;
    const props = cmd.params.properties as Record<string, { type?: string } | undefined>;
    const integer = byTime || keys.some((k) => props[k]?.type === "integer");
    const q = (x: number) => (integer ? Math.round(x) : Math.round(x * 100) / 100);
    const tol = integer ? 1 : 0.5;
    // Coast between chunks only when the device can then be braked on its own with its brake{} command.
    const canCoast = "brake" in props && entry.spec.commands.some((c) => c.name === "brake");
    const measured: Record<string, Value> = {};
    // How long one operation should last (CONTRACT §4): the command's declared time bound, or short chunks
    // while an `until` must be evaluated between them. A command without a time bound gets chunk_ms.
    const declaredMs = cmd.bound.kind === "ms" ? cmd.bound.max : undefined;
    const sliceMs = o.until ? Math.min(declaredMs ?? this.chunkMs, this.chunkMs) : (declaredMs ?? this.chunkMs);
    // Under `until` a degree target must not hide a long operation (a slow motor, a device with a long declared
    // bound): the runtime itself ends every operation at cutMs of motion by aborting it, which is a chunk end,
    // not a preemption. Not armed when the device already cuts sooner, nor for ms targets (sliced above).
    const cutAt = Math.min(MAX_CHUNK_MS, 1.25 * sliceMs);
    const cutMs = o.until && !byTime && (declaredMs === undefined || declaredMs > cutAt) ? cutAt : undefined;
    const aimMs = Math.min(
      declaredMs !== undefined && sliceMs === declaredMs ? 0.8 * declaredMs : sliceMs, // stay inside the device's own cut
      cutMs === undefined ? Infinity : 0.8 * cutMs, // and inside the runtime's
    );
    // The link's round trip, which is not motion time: the latest timed read of this provider. With a track
    // every operation travels with one, so a link that gets slower mid-move shows before the next is sent.
    const latency = () => this.linkMs.get(entry.provider);
    // Coast between chunks only on a link whose round trip is small next to the chunk: on a slow link the
    // device would roll uncontrolled between operations, so there every operation brakes. "Small" is judged
    // on the slow end of the recent round trips (linkSlowMs), so one fast answer among slow ones never coasts.
    const coastOk = () => canCoast && (this.linkSlowMs(entry.provider) ?? Infinity) < aimMs / 4;
    // Coasting needs a round trip measured just now: in this call before anything moves, or no longer ago
    // than LINK_FRESH_MS (moves sent back to back, as a program or a script does). What an older call saw may
    // be long gone. With a track, a link last seen slow needs none: every operation brakes there, and the
    // readings that travel with the operations show it when the link is fast again. Without one nothing else
    // would ever time the link, so one read does, on every call.
    const fresh = () => this.clock.now() - (this.linkAt.get(entry.provider) ?? -Infinity) <= LINK_FRESH_MS;
    // A link timed fewer than LINK_MIN_SAMPLES times is timed here, with nothing moving, for as long as it
    // answers fast: on a fast link that costs next to nothing and lets the first chunks coast; the first slow
    // answer ends it, and that link brakes every operation.
    const probe = entry.spec.channels.find((c) => c.type !== "image" && c.active !== false);
    const timed = () => this.linkSeen.get(entry.provider) ?? [];
    if (canCoast && probe)
      while (timed().length < LINK_MIN_SAMPLES && timed().every((ms) => ms < aimMs / 4) && !signal.aborted)
        await this.timedRead(entry, [probe.name]);
    let proven = !canCoast || (latency() !== undefined && (!coastOk() || fresh()));
    if (canCoast && !o.track) {
      if (probe) await this.timedRead(entry, [probe.name]);
      else {
        this.linkMs.delete(entry.provider); // nothing to time it with: never coast
        this.linkSeen.delete(entry.provider);
      }
      proven = true;
    }
    // Degree targets on a fast link, or under `until`: a small probe first, then chunks sized from the speed
    // just measured (degrees moved / motion time, round trip taken out). No device speed is assumed.
    // Otherwise the whole remainder goes in one operation and the device's time bound cuts it if needed.
    const sized = () => !byTime && (coastOk() || o.until !== undefined || declaredMs === undefined);
    let chunkLead = 20;
    let f = 0,
      drift = 0, // degrees the device is expected to move by itself before the next operation starts
      rate = 0, // lead degrees per ms of motion in the latest operation
      checked = false, // f comes from a reading taken after the last operation
      chunks = 0,
      noProgress = 0,
      creep = 0, // degrees gained over the latest deadline-cut operations
      clamped = false,
      coasting = false,
      braked = false;
    let before: "coast" | "brake" = "brake"; // how the previous operation left the device
    const keepsMs: { coast?: number; brake?: number } = {};
    let reason: StopReason | undefined;
    let problem: string | undefined;
    // The operation in flight, and whether the watch ended it: that abort is the condition, not a preemption.
    let flying: AbortController | undefined;
    let tripped = false;
    const mon =
      o.until &&
      this.monitor(
        o.until,
        () => {
          if (!flying) return;
          tripped = true;
          flying.abort();
        },
        signal,
      );
    // A watch that could not evaluate the condition ends the move: nothing more is sent, and what follows the
    // loop brakes a device that still rolls.
    let failure: { error: unknown } | undefined;
    const met = (): boolean => {
      try {
        return mon?.state() ?? false;
      } catch (error) {
        failure = { error };
        return false;
      }
    };
    const metAt = async (poll: Promise<boolean>): Promise<boolean> => {
      try {
        return await poll;
      } catch (error) {
        failure = { error };
        return false;
      }
    };
    // Reversal and stall detection (CONTRACT §0.8), on what one operation really moved along the commanded
    // direction. Both end the move by setting `reason`.
    const reversed = (moved: number, step: number, n: number, asked: Value | undefined): boolean => {
      if (byTime || moved >= -Math.max(3, 0.2 * step)) return false;
      // Moving away from the target is never corrected by sending more: stop here and say so.
      reason = "stalled";
      problem = `reversed: operation ${n} asked ${cmd.name} ${leadKey} ${asked} but ${entry.spec.id} moved ${round1(moved * Math.sign(o.targets[leadKey]!))} (opposite direction). The move was stopped and braked; check the driver and how the motors are mounted (drivetrain.forward_sign).`;
      return true;
    };
    const stuck = (moved: number, step: number, wasCut: boolean): boolean => {
      if (byTime) return false;
      // An operation the runtime cut, or the device at its time bound, was never going to cover its step:
      // there, motion that adds up over the cut operations is progress, however slow the motor.
      creep = wasCut ? creep + moved : 0;
      if (wasCut && creep >= tol) creep = noProgress = 0;
      else noProgress = wasCut || moved < 0.1 * step ? noProgress + 1 : 0;
      if (noProgress >= 3) reason = "stalled";
      return noProgress >= 3;
    };
    // The latest operation as it was judged from its own `measured`, until the next reading of the device (the
    // one the following operation starts from, or the closing one) says what it really moved since the
    // reading it started from. Two readings, never a reading against an operation's word.
    let unread:
      | {
          s0: number;
          step: number;
          cut: boolean;
          n: number;
          asked: Value | undefined;
          noProgress: number;
          creep: number;
        }
      | undefined;
    // A reading that must be awaited before the first operation shares its wait with the condition's first poll.
    let early = o.track && !proven ? o.track.mark() : undefined;
    early?.catch(() => {});
    try {
      if (mon && (await metAt(mon.first))) reason = "condition_met";
      while (!reason && !failure) {
        let remaining = (1 - f) * lead - drift;
        if (remaining < tol) {
          // What the operations reported, or what the device is expected to roll by itself, says the target is
          // reached: a reading with nothing running decides, so a device still coasting is braked first.
          if (o.track && !checked) {
            if (coasting) {
              await entry.provider.command(entry.spec.id, "brake", {}, new AbortController().signal);
              coasting = false;
            }
            const read = await o.track.settle();
            drift = 0;
            checked = true;
            // The reading, not the operation's own word, says what that operation did: judge it again.
            const u = unread;
            unread = undefined;
            if (u) {
              const moved = (read - u.s0) * lead;
              noProgress = u.noProgress;
              creep = u.creep;
              if (reversed(moved, u.step, u.n, u.asked) || stuck(moved, u.step, u.cut)) break;
            }
            f = Math.min(1, Math.max(0, read));
            continue;
          }
          reason = "completed";
          break;
        }
        if (signal.aborted) {
          reason = "preempted";
          break;
        }
        if (this.clock.now() - o.t0 >= this.prof.limits.max_command_ms) {
          reason = "timeout";
          break;
        }
        // A time target never asks for more than the call's budget still holds.
        const budgetMs = () => o.t0 + this.prof.limits.max_command_ms - this.clock.now();
        const size = () =>
          Math.min(remaining, opCap, byTime ? Math.min(sliceMs, budgetMs()) : sized() ? chunkLead : Infinity);
        // The reading this operation starts from travels with it. It is awaited first only when its answer is
        // needed before sending: to prove the link fast enough to coast.
        const marked = early ?? o.track?.mark();
        early = undefined;
        marked?.catch(() => {}); // a failed reading surfaces at done(), after the operation it travelled with
        const exact = marked !== undefined && !proven;
        if (marked && exact) {
          f = Math.min(1, Math.max(0, await marked));
          proven = true;
          drift = 0;
          remaining = (1 - f) * lead;
          if (remaining < tol) continue; // decided at the top, with the device braked
          if (signal.aborted) continue;
        }
        if (met()) {
          reason = "condition_met"; // met while a reading was awaited: nothing more is sent
          break;
        }
        if (failure) break;
        const step = size();
        const last = step >= remaining - 1e-9;
        const args: Record<string, Value> = { ...o.base };
        for (const k of keys) args[k] = q((o.targets[k]! * step) / lead);
        if (keys.every((k) => args[k] === 0)) {
          reason = "completed";
          break;
        }
        const coast = !last && coastOk();
        if (canCoast) args.brake = !coast;
        coasting = coast; // from here on the device may be rolling, however this operation ends
        const sent = this.clock.now();
        // One operation, with its own abort: the caller's, or the `until` deadline. The deadline runs from the
        // send: the abort travels the same link as the request and arrives as late as it did, so the device
        // has moved for cutMs when it lands.
        const op = new AbortController();
        const settled = new AbortController();
        const preempt = () => op.abort();
        if (signal.aborted) op.abort();
        else signal.addEventListener("abort", preempt, { once: true });
        let cut = false;
        if (cutMs !== undefined)
          void this.clock.sleep(cutMs, settled.signal).then(async () => {
            await this.clock.sleep(0, settled.signal); // a device that ends by itself at this very instant wins the tie
            if (settled.signal.aborted || op.signal.aborted) return;
            cut = true;
            op.abort();
          });
        // The call's budget (max_command_ms) is watched while the operation runs, like the deadline above: an
        // operation still running when it is spent is aborted there, whatever bound the device declares.
        let spent = false;
        void this.clock.sleep(budgetMs(), settled.signal).then(async () => {
          await this.clock.sleep(0, settled.signal);
          if (settled.signal.aborted || op.signal.aborted) return;
          spent = true;
          op.abort();
        });
        let res: CommandResult;
        tripped = false;
        flying = op;
        if (cmd.moves) this.movesSent++;
        try {
          res = await entry.provider.command(entry.spec.id, cmd.name, args, op.signal);
        } finally {
          flying = undefined;
          settled.abort(); // the deadline timer goes away with its operation
          signal.removeEventListener("abort", preempt);
        }
        const ended = cut || tripped || spent; // the runtime ended this operation itself
        // The device ended it at its own time bound (CONTRACT §4: reason "timeout", measured.time_limited): the
        // step it was sent was never going to fit, so, like an operation the runtime cut, its motion is judged by
        // what adds up, not against the step. A motor that could not turn in that time is the device's to say
        // ("stalled"); judged against the step, a long move on a link too slow to coast (one operation for the
        // whole remainder) would stall after three ordinary operations.
        const short = cut || (res.reason === "timeout" && res.measured?.time_limited === true);
        const wall = this.clock.now() - sent;
        checked = false;
        chunks++;
        clamped ||= res.clamped;
        for (const [k, v] of Object.entries(res.measured ?? {}))
          measured[k] =
            typeof v === "number" && typeof (measured[k] ?? 0) === "number"
              ? ((measured[k] as number | undefined) ?? 0) + v
              : v;
        // delta = fraction of the whole move this chunk really covered, signed along the commanded direction
        let delta: number;
        let own: number | undefined; // what this operation says it moved by itself
        let startedAt = 0;
        let verdict = false; // the operation before this one, judged again by the readings, ended the move
        const got = res.measured?.[leadKey];
        if (o.track) {
          const at = await o.track.done(res.measured);
          startedAt = at.start;
          const u = unread;
          unread = undefined;
          if (u) {
            noProgress = u.noProgress;
            creep = u.creep;
            const moved = (at.start - u.s0) * lead;
            verdict = reversed(moved, u.step, u.n, u.asked) || stuck(moved, u.step, u.cut);
          }
          if (at.blocked && !verdict) {
            reason = "stalled";
            problem = at.blocked;
            verdict = true;
          }
          delta = at.f - f;
          // What the device moved by itself before this operation says for how long it keeps going after one
          // that ends the same way (coasting or braked), at the speed of the operation before it.
          const gap = at.drift * lead;
          if (chunks > 1 && rate > 0) keepsMs[before] = Math.min(Math.max(0, gap / rate), 1000);
          own = delta * lead - (exact ? 0 : gap);
          const ownMs = wall - (latency() ?? 0);
          if (own > 0 && ownMs >= 10) rate = own / ownMs;
          before = coast ? "coast" : "brake";
          // Until one such gap was seen: a coasting device keeps going for the link's round trip, a braked one stops.
          drift = Math.min(Math.max(0, rate * (keepsMs[before] ?? (coast ? (latency() ?? 0) : 0))), step);
        } else if (typeof got === "number" && !byTime) delta = got / o.targets[leadKey]!;
        else delta = ended ? 0 : step / lead; // an operation cut short that reports nothing is credited nothing
        const movedLead = delta * lead; // degrees (or ms) along the commanded direction
        const judged = own ?? movedLead; // with a track: this operation alone, until the readings say more
        if (verdict) break;
        unread = o.track && { s0: startedAt, step, cut: short, n: chunks, asked: args[leadKey], noProgress, creep };
        f = Math.min(1, Math.max(0, f + delta));
        if (signal.aborted || (res.reason === "preempted" && !ended)) {
          reason = "preempted";
          break;
        }
        if (spent) {
          reason = "timeout";
          break;
        }
        if (reversed(judged, step, chunks, args[leadKey])) break;
        if (res.reason === "stalled") {
          reason = "stalled";
          problem = withCheck(problem, res.check);
          break;
        }
        if (met()) {
          reason = "condition_met";
          break;
        }
        if (failure) break;
        if (stuck(judged, step, short)) break;
        if (!byTime) {
          const motionMs = wall - (latency() ?? 0);
          const floor = integer ? 2 : 1;
          if (movedLead > 0 && motionMs >= 10)
            chunkLead = Math.max(floor, Math.min((movedLead / motionMs) * aimMs, chunkLead * 4));
          else if (motionMs < 10) chunkLead = Math.max(floor, chunkLead * 2); // too fast to time: probe bigger
        }
        // A device that now stands still (the operation braked) waits for a reading taken after the operation;
        // one that coasts gets its next operation at once, watched.
        if (mon && !coast && (await metAt(mon.fresh()))) {
          reason = "condition_met";
          break;
        }
      }
    } finally {
      mon?.stop();
      // The last operation sent did not brake and no braking one follows (early end, timeout, error, or the
      // target was reached while coasting): brake this device, and only this device, now. A brake that fails
      // is an error, except after an abort, where the caller is already stopping everything.
      if (coasting) {
        braked = true;
        const brake = entry.provider.command(entry.spec.id, "brake", {}, new AbortController().signal);
        await (reason === "preempted" ? brake.catch(() => {}) : brake);
      }
    }
    return {
      reason: reason ?? "preempted",
      chunks,
      clamped,
      measured,
      braked,
      ...(problem ? { problem } : {}),
      ...(reason === "condition_met" && mon?.readings() ? { readings: mon.readings() } : {}),
      ...(failure ? { failure } : {}),
    };
  }

  // The error of a watch that ended a move, with what the move had done by then.
  // A watch that failed before any operation was sent ended nothing: the error says that nothing moved.
  private endedMove(error: unknown, measured: Record<string, Value>, sent: number): unknown {
    if (!(error instanceof RuntimeError)) return error;
    if (sent === 0)
      return new RuntimeError(
        error.code,
        /nothing was sent/i.test(error.message)
          ? error.message
          : `${error.message} Nothing was sent: the robot did not move.`,
        error.retryable,
        measured,
      ).from(error);
    return new RuntimeError(
      error.code,
      `${error.message} The move was ended and the device braked. Measured so far: ${JSON.stringify(measured)}.`,
      error.retryable,
      measured,
    ).from(error);
  }

  // CONTRACT §4, Every wheel: why a move whose leading wheel arrived is not done, if it is not. `slack` says how far a
  // wheel sent some degrees may stay behind, `count` how much one step of its encoder is.
  private unfinished(
    dt: Drivetrain,
    from: MoveReading,
    to: MoveReading,
    target: { l: number; r: number },
    count: number,
    slack: (deg: number) => number,
  ): string | undefined {
    const name = { l: "left_deg", r: "right_deg" };
    const wheels = (["l", "r"] as const)
      .filter((k) => target[k] !== 0)
      .map((k) => {
        const [asked, done] = [Math.abs(target[k]), (to.enc[k] - from.enc[k]) * Math.sign(target[k])];
        return { k, asked, done, missing: asked - done, slack: slack(asked) + 1e-6 };
      });
    const short = wheels.filter((w) => w.missing > w.slack);
    if (!short.length) return undefined;
    // A device that holds the heading leaves the wheels with different counts on purpose. The robot made the move
    // when the two together went as far as asked and the heading changed as asked: within what the same slack on
    // both wheels turns, and never farther off than a turn may end (or than what one count on each wheel turns).
    const sum = (f: (w: (typeof wheels)[number]) => number) => wheels.reduce((n, w) => n + f(w), 0);
    const { perDeg, want, turned, off } = this.headingOf(dt, from, to, target, count);
    if (
      turned !== undefined &&
      sum((w) => w.missing) <= sum((w) => w.slack) &&
      Math.abs(turned - want) <= Math.min(off, sum((w) => w.slack) * perDeg)
    )
      return undefined;
    const lags = short.map((w) => `${name[w.k]} turned ${round1(w.done)} of the ${round1(w.asked)} degrees asked`);
    const heading =
      turned === undefined
        ? ""
        : `, and the heading changed by ${round1(turned)} degrees where ${round1(want)} was asked`;
    return `${lags.join(" and ")}${heading}: a wheel is blocked, slips or turns slower than the other.`;
  }

  // What wheel targets ask of the heading, what a declared heading channel says it did (undefined without a reading)
  // and how far apart the two may be.
  private headingOf(
    dt: Drivetrain,
    from: MoveReading,
    to: MoveReading,
    target: { l: number; r: number },
    count: number,
  ) {
    const perDeg = dt.wheel_diameter_cm / (2 * dt.axle_track_cm); // heading per degree between the wheels
    const want = dt.forward_sign * (target.r - target.l) * perDeg;
    const turned = to.g.angle === undefined || from.g.angle === undefined ? undefined : to.g.angle - from.g.angle;
    return { perDeg, want, turned, off: Math.max(TURN_OFF_DEG, 0.1 * Math.abs(want), 2 * count * perDeg) };
  }

  // CONTRACT §4, Every wheel: no wheel is short, and the declared heading says that the robot did not turn as asked.
  private headingOff(...a: Parameters<RuntimeImpl["headingOf"]>): string | undefined {
    const { want, turned, off } = this.headingOf(...a);
    if (turned === undefined || Math.abs(turned - want) <= off) return undefined;
    const [, from, to] = a;
    const way = (k: "l" | "r") => round1(to.enc[k] - from.enc[k]);
    return `the wheels arrived (left_deg ${way("l")}, right_deg ${way("r")}) and the heading changed by ${round1(turned)} degrees where ${round1(want)} was asked, more than ${round1(off)} off: a wheel slipped or went too far, the robot was pushed, or the profile's wheel_diameter_cm or axle_track_cm is not this robot's.`;
  }

  private async lookAt(pair: Entry, gyro: { entry: Entry; channel: string } | undefined): Promise<MoveReading> {
    const [enc, g] = await Promise.all([this.encoders(pair), this.headingAngle(gyro)]);
    return { enc, g };
  }

  // What a drivetrain move did, from the readings of the wheels and the heading before and after it.
  private moveMeasured(
    dt: Drivetrain,
    { enc: start, g: h0 }: MoveReading,
    { enc, g: h1 }: MoveReading,
    declared: { entry: Entry; channel: string } | { error: string } | undefined,
  ): Record<string, Value> {
    const g0 = h0.angle;
    const g1 = h1.angle;
    // a declared heading that did not measure this move: `source` says encoders, and this says why
    const headingError =
      declared && "error" in declared
        ? declared.error
        : h0.error
          ? `${h0.error} (at the start of the move)`
          : h1.error
            ? `${h1.error} (at the end of the move)`
            : undefined;
    const dl = dt.forward_sign * (enc.l - start.l);
    const dr = dt.forward_sign * (enc.r - start.r);
    const cmPerDeg = (Math.PI * dt.wheel_diameter_cm) / 360;
    const source = g0 !== undefined && g1 !== undefined ? "gyro" : "encoders";
    // Providers normalize angles to the contract's sign (counter-clockwise positive), so the heading channel is
    // trusted as is. `source` says "gyro" for it and "encoders" for the wheels.
    const heading = source === "gyro" ? g1! - g0! : ((dr - dl) * dt.wheel_diameter_cm) / (2 * dt.axle_track_cm);
    // drive, turn and arc report the same fields
    const measured: Record<string, Value> = {
      distance_cm: round1(((dl + dr) / 2) * cmPerDeg),
      heading_change_deg: round1(heading),
      source,
    };
    measured.left_deg = round1(enc.l - start.l);
    measured.right_deg = round1(enc.r - start.r);
    if (source === "encoders" && headingError) measured.heading_error = headingError;
    return measured;
  }

  // Executes wheel targets (degrees, forward_sign already applied). Progress comes from the wheel encoders,
  // so each chunk is sized from the distance really missing. Reads here never switch a sensor mode.
  private async move(
    tool: "drive" | "turn" | "arc",
    requested: Record<string, Value>,
    applied: Record<string, Value>,
    clamps: Clamp[],
    L: number,
    R: number,
    speed: number,
    until: CompiledCondition | undefined,
    signal: AbortSignal,
    note?: string, // why nothing was sent: the target is under the smallest move
  ): Promise<RuntimeResult> {
    const { dt, pair, cmd } = this.drivetrain(tool);
    if (resolutionOf(pair.spec, WHEELS) > MIN_WHEEL_DEG)
      return this.moveInCounts({
        dt,
        pair,
        cmd,
        left: L,
        right: R,
        speed,
        until,
        signal,
        report: { requested, applied },
        clamps,
        note,
      });
    const t0 = this.clock.now();
    const declared = this.heading(dt);
    const gyro = declared && "entry" in declared ? declared : undefined;
    const leftLeads = Math.abs(L) >= Math.abs(R);
    const target = leftLeads ? L : R;
    const leadKey = leftLeads ? "left_deg" : "right_deg";
    const otherKey = leftLeads ? "right_deg" : "left_deg";
    const other = leftLeads ? R : L;
    let idle = 0; // the latest operations in which the other wheel stood still beside the leading one
    type Enc = { l: number; r: number };
    // Wheels and heading before the move come from the reading that travels with the first operation, and
    // after it from one reading taken with nothing running: no provider call is made only to measure.
    let before: Promise<[Enc, HeadingRead]> | undefined;
    let enc0: Enc | undefined;
    let at: Promise<Enc> | undefined; // where the operation in flight started
    let est = 0; // lead wheel degrees done when the latest operation ended
    let after: { enc: Enc; g: HeadingRead } | undefined; // read with nothing running since
    const ahead = (e: Enc) => (leftLeads ? e.l - enc0!.l : e.r - enc0!.r);
    const frac = (deg: number) => (target === 0 ? 1 : deg / target); // signed: negative = the wheels went the wrong way
    const track: Track = {
      mark: () => {
        after = undefined;
        const read = this.encoders(pair);
        before ??= Promise.all([read, this.headingAngle(gyro)]);
        before.catch(() => {});
        at = read;
        return read.then((e) => {
          enc0 ??= e;
          return frac(ahead(e));
        });
      },
      done: async (measured) => {
        const start = await at!;
        enc0 ??= start;
        const drift = ahead(start) - est;
        const got = measured?.[leadKey];
        // an operation that does not say what it moved is measured with a read of its own
        est = typeof got === "number" ? ahead(start) + got : ahead(await this.encoders(pair));
        // The other wheel beside the leading one, in this operation.
        const mine = measured?.[otherKey];
        if (typeof got === "number" && typeof mine === "number" && other !== 0) {
          const share = (got / target) * Math.abs(other);
          idle = share >= MIN_WHEEL_DEG && mine * Math.sign(other) < 0.1 * share ? idle + 1 : 0;
        }
        const blocked =
          idle >= 3
            ? `${otherKey} stood still in ${idle} operations in a row while ${leadKey} went on: that wheel is blocked.`
            : undefined;
        return {
          ...(blocked ? { blocked } : {}),
          f: frac(est),
          start: frac(ahead(start)),
          drift: target === 0 ? 0 : drift / target,
        };
      },
      settle: async () => {
        const [enc, g] = await Promise.all([this.encoders(pair), this.headingAngle(gyro)]);
        before ??= Promise.resolve([enc, g]); // nothing was sent: the move starts and ends here
        enc0 ??= (await before)[0];
        after = { enc, g };
        est = ahead(enc);
        return frac(est);
      },
    };
    const run = await this.chunked({
      entry: pair,
      cmd,
      base: { speed_pct: speed },
      targets: { left_deg: L, right_deg: R },
      unit: "degrees",
      track,
      until,
      signal,
      t0,
    });
    // An early end, or the brake{} after a coasting chunk, moved the wheels since the last reading.
    if (!after || run.braked)
      await track.settle().catch((err) => {
        throw run.failure ? run.failure.error : err; // the wheels cannot be read either: the watch's error stands
      });
    const [, h0] = await before!;
    const { enc, g: h1 } = after!;
    const measured = this.moveMeasured(dt, { enc: enc0!, g: h0 }, { enc, g: h1 }, declared);
    if (run.failure) throw this.endedMove(run.failure.error, measured, run.chunks);
    const count = resolutionOf(pair.spec, WHEELS);
    const move = [dt, { enc: enc0!, g: h0 }, { enc, g: h1 }, { l: L, r: R }, count] as const;
    const arrived = run.reason === "completed" && !run.problem;
    const short = arrived ? this.unfinished(...move, (deg) => Math.max(WHEEL_SHORT_DEG, 0.1 * deg)) : undefined;
    const problem =
      run.problem ??
      (arrived
        ? // fine encoders say the wheels did what was asked: the heading alone does not take that back
          (short ?? this.headingOff(...move))
        : run.reason === "timeout" && run.chunks
          ? countedNothing({ left_deg: L, right_deg: R }, measured)
          : undefined);
    return {
      data: {
        requested,
        applied,
        measured,
        ...clampFields(short ? "stalled" : run.reason, clamps, run.clamped),
        ...(run.readings ? { readings: run.readings } : {}),
        ...(problem ? { problem } : {}),
        ...(note ? { note } : {}),
        chunks: run.chunks,
        ms: Math.round(this.clock.now() - t0),
      },
    };
  }

  // ---------- command_device ----------
  private planCommand(a: Args): Run {
    const e = this.entry(a.device);
    const cmd = e.spec.commands.find((c) => c.name === a.command);
    if (!cmd)
      throw rerr(
        "unknown_command",
        `Device ${e.spec.id} (kind ${e.spec.kind}) has no command "${String(a.command)}". Valid commands: ${e.spec.commands.map((c) => c.name).join(", ") || "(none, this device is read-only)"}.`,
      );
    const requested = (a.args ?? {}) as Record<string, Value>;
    const lim = this.prof.limits;
    // Clamp first, then validate what will really be sent: a value over the bound is cut and reported,
    // anything else that breaks the schema is an invalid_argument.
    const applied: Record<string, Value> = { ...requested };
    const clamps: Clamp[] = [];
    // A bound parameter is the command's target: cutting it means less is done than asked. Speed is not.
    const cap = (key: string, max: number, target: boolean) => {
      const v = applied[key];
      if (typeof v === "number" && Math.abs(v) > max) {
        applied[key] = Math.sign(v) * max;
        clamps.push({ arg: key, requested: v, applied: applied[key] as number, target });
      }
    };
    // A moving command bounded in ms declares the longest single operation; the runtime chains operations, so
    // the total is capped by the profile's max_command_ms. Every other bound caps the argument itself.
    const sliced = cmd.moves && cmd.bound.kind === "ms";
    for (const key of cmd.bound.params ?? [])
      cap(
        key,
        sliced
          ? lim.max_command_ms
          : cmd.bound.kind === "ms"
            ? Math.min(cmd.bound.max, lim.max_command_ms)
            : cmd.bound.max,
        true,
      );
    // Every other numeric argument is cut to its schema's maximum or minimum where that bound limits a magnitude
    // (a maximum above 0, a minimum below 0): the provider writes max_speed_pct there. A value between 0 and a bound
    // that excludes it (a frequency under its minimum) is left for the schema check below.
    for (const [key, s] of Object.entries(cmd.params.properties)) {
      if ((cmd.bound.params ?? []).includes(key)) continue;
      const { minimum: lo, maximum: hi } = s as { minimum?: unknown; maximum?: unknown };
      const v = applied[key];
      if (typeof v !== "number") continue;
      const to = typeof hi === "number" && hi > 0 && v > hi ? hi : typeof lo === "number" && lo < 0 && v < lo ? lo : v;
      if (to !== v) {
        applied[key] = to;
        clamps.push({ arg: key, requested: v, applied: to, target: false });
      }
    }
    const chunkKeys =
      cmd.moves && cmd.bound.kind !== "instant"
        ? (cmd.bound.params ?? []).filter((k) => typeof applied[k] === "number" && applied[k] !== 0)
        : [];
    // The schema describes one operation: check the first one that would be sent.
    const firstOp = { ...applied };
    if (sliced)
      for (const k of chunkKeys)
        firstOp[k] = Math.sign(applied[k] as number) * Math.min(Math.abs(applied[k] as number), cmd.bound.max);
    const errs = validateSchema(cmd.params, firstOp, "args");
    if (errs.length)
      throw rerr(
        "invalid_argument",
        `${e.spec.id} ${cmd.name}: ${errs.join("; ")}. Params schema: ${JSON.stringify(cmd.params)}`,
      );
    if (a.until !== undefined && !cmd.moves)
      throw rerr(
        "invalid_argument",
        `until is only supported for commands that move; ${e.spec.id} ${cmd.name} does not move. Use wait_until first, then the command.`,
      );
    const until = a.until === undefined ? undefined : compileCondition(a.until, this.resolver, "until");

    // A moving command bounded by degrees or ms is chunked like the drivetrain; anything else is one operation.
    if (chunkKeys.length) {
      const targets = Object.fromEntries(chunkKeys.map((k) => [k, applied[k] as number]));
      const base = Object.fromEntries(Object.entries(applied).filter(([k]) => !chunkKeys.includes(k) && k !== "brake"));
      return moving(async (signal) => {
        const t0 = this.clock.now();
        const run = await this.chunked({
          entry: e,
          cmd,
          base,
          targets,
          unit: cmd.bound.kind === "ms" ? "ms" : "degrees",
          until,
          signal,
          t0,
        });
        if (run.failure) throw this.endedMove(run.failure.error, run.measured, run.chunks);
        return {
          data: {
            requested,
            applied,
            measured: run.measured,
            ...clampFields(run.reason, clamps, run.clamped),
            ...(run.readings ? { readings: run.readings } : {}),
            ...(run.problem ? { problem: run.problem } : {}),
            chunks: run.chunks,
            ms: Math.round(this.clock.now() - t0),
          },
        };
      });
    }

    // One operation. A driver that had to cut a target at its time bound says so (reason "timeout" with
    // measured.time_limited true); the rest is then sent as further operations, each argument reduced by the
    // measured value of the same name (an absolute target has none and is sent again as is).
    // A command that does not move but declares a time bound (a speaker saying a text) may block for that
    // long: max_command_ms is a motion limit and does not cut it short.
    const waitMs =
      !cmd.moves && cmd.bound.kind === "ms" ? Math.max(lim.max_command_ms, cmd.bound.max) : lim.max_command_ms;
    const single: Run = async (signal) => {
      const t0 = this.clock.now();
      // The operation in flight and why the runtime ended it, if it did.
      let flying: AbortController | undefined;
      let why: "condition_met" | "timeout" | undefined;
      const mon =
        until &&
        this.monitor(
          until,
          () => {
            if (!flying) return;
            why = "condition_met";
            flying.abort();
          },
          signal,
        );
      const total: Record<string, Value> = {};
      const done = (reason: StopReason, byDevice: boolean, ops: number, check?: string): RuntimeResult => {
        const problem = reason === "timeout" ? countedNothing(applied, total) : check;
        return {
          data: {
            requested,
            applied,
            measured: total,
            ...clampFields(reason, clamps, byDevice),
            ...(reason === "condition_met" && mon?.readings() ? { readings: mon.readings() } : {}),
            ...(problem ? { problem } : {}),
            ...(ops > 1 ? { chunks: ops } : {}),
            ms: Math.round(this.clock.now() - t0),
          },
        };
      };
      // A watch that cannot evaluate the condition ends the command with its error and what was measured.
      const watched = async (poll: Promise<boolean> | undefined): Promise<boolean> => {
        try {
          return (await poll) ?? false;
        } catch (err) {
          throw this.endedMove(err, total, sentOps);
        }
      };
      let sentOps = 0;
      try {
        if (await watched(mon?.first)) return done("condition_met", false, 0);
        let args = { ...applied };
        let anyClamp = false;
        for (let ops = 1; ; ops++) {
          if (signal.aborted) return done("preempted", anyClamp, ops - 1);
          const child = new AbortController();
          linkAbort(signal, child);
          // The call's own time limit, counted from its start.
          const limit = new AbortController();
          void this.clock.sleep(Math.max(0, t0 + waitMs + MAX_CHUNK_MS - this.clock.now()), limit.signal).then(() => {
            if (limit.signal.aborted || child.signal.aborted) return;
            why = "timeout";
            child.abort();
          });
          why = undefined;
          let res: CommandResult;
          flying = child;
          sentOps = ops;
          if (cmd.moves) this.movesSent++;
          try {
            res = await e.provider.command(e.spec.id, cmd.name, args, child.signal);
          } finally {
            flying = undefined;
            limit.abort();
          }
          anyClamp ||= res.clamped;
          const m = res.measured ?? {};
          for (const [k, v] of Object.entries(m))
            total[k] =
              typeof v === "number" && typeof (total[k] ?? 0) === "number"
                ? ((total[k] as number | undefined) ?? 0) + v
                : v;
          try {
            mon?.state(); // a condition that could not be read is an error, not a result
          } catch (err) {
            throw this.endedMove(err, total, sentOps);
          }
          if (signal.aborted) return done("preempted", anyClamp, ops);
          if (why && res.reason === "preempted") return done(why, anyClamp, ops);
          if (!(cmd.moves && res.reason === "timeout" && m.time_limited === true))
            return done(res.reason, anyClamp, ops, res.check);
          if (this.clock.now() - t0 >= lim.max_command_ms) return done("timeout", anyClamp, ops);
          if (await watched(mon?.fresh())) return done("condition_met", anyClamp, ops);
          const rest = { ...args };
          for (const [k, v] of Object.entries(args))
            if (typeof v === "number" && typeof m[k] === "number") rest[k] = v - (m[k] as number);
          args = rest;
        }
      } finally {
        mon?.stop();
      }
    };
    return cmd.moves ? moving(single) : single;
  }

  // ---------- stop / reset_fault ----------
  async stop(): Promise<{ motors_stopped: boolean }> {
    for (const c of this.inflight) c.abort();
    // a loop takes no tick from here on; its brake goes out beside the providers' own. A loop already ending by
    // itself keeps its reason, and this stop joins its brake (bounded by HostLoop's endWithinMs).
    const loop = this.loopRun?.stop({ reason: "preempted" });
    // Each provider gets its own announced worst case; one that takes longer counts as not stopped.
    const results = await Promise.all(
      this.local.map(async (p) => {
        const late = new AbortController();
        const timeout = this.clock.sleep(p.stop_worst_ms, late.signal).then(() => false);
        try {
          return await Promise.race([
            p.stop().then(
              (r) => r?.motors_stopped === true,
              () => false,
            ),
            timeout,
          ]);
        } finally {
          late.abort();
        }
      }),
    );
    if (loop) {
      const late = new AbortController();
      await Promise.race([loop, this.clock.sleep(this.stop_worst_ms, late.signal)]);
      late.abort();
    }
    return { motors_stopped: results.every(Boolean) };
  }

  // ---------- loops ----------
  private loopRun: RuntimeLoop | null = null;
  loopInfo(): { runs_on: "host" | "device"; max_rate_hz: number } | null {
    // a provider of inputs only (a page's hub) drives nothing, so it never says where a loop runs
    const loops = this.local
      .map((p) => p.loop)
      .filter((l) => l !== undefined)
      .filter((l) => !inputsOnlyLoop(l));
    if (!loops.length) return null;
    const host = loops.filter((l) => l.runs_on === "host");
    if (host.length === loops.length)
      return { runs_on: "host", max_rate_hz: Math.min(...host.map((l) => l.max_rate_hz)) };
    return { runs_on: loops[0]!.runs_on, max_rate_hz: loops[0]!.max_rate_hz };
  }
  planLoop(spec: unknown): PlannedLoop {
    const noLoops = () =>
      rerr(
        "unsupported",
        "this robot runs no loops: no change to the spec makes run_loop work on it. Nothing was sent. Give a move an until condition to react inside it, or send the steps as a run_program.",
      );
    if (!this.local.some((p) => p.loop)) throw noLoops();
    const issues = validateLoop(spec);
    if (issues.length) throw rerr("invalid_argument", issues.map((i) => `${i.path}: ${i.message}`).join("; "));
    const loop = spec as LoopSpec;
    const used = new Map<Provider, { signals: number[]; outputs: number[] }>();
    const use = (e: Entry) => {
      let u = used.get(e.provider);
      if (!u) used.set(e.provider, (u = { signals: [], outputs: [] }));
      return u;
    };
    const ctx: LoopContext = { signals: {}, outputs: [], max_rate_hz: 0, max_loop_ms: this.prof.limits.max_loop_ms };
    const pushed = new Set<number>(); // signals on a channel that pushes its values
    Object.entries(loop.signals).forEach(([name, s], i) => {
      const e = this.entry(s.device, `loop.signals.${name}.device`);
      const ch = e.spec.channels.find((c) => c.name === s.channel);
      if (!ch)
        throw rerr(
          "unknown_channel",
          `loop.signals.${name}.channel: device ${e.spec.id} has no channel "${s.channel}". Valid channels: ${e.spec.channels.map((c) => `${c.name} (${c.type})`).join(", ") || "(none)"}.`,
        );
      const { type, range, active, noise, length, max_rate_hz } = ch;
      ctx.signals[name] = {
        device: e.spec.id,
        type,
        ...(range ? { range } : {}),
        ...(active === undefined ? {} : { active }),
        ...(noise === undefined ? {} : { noise }),
        ...(length === undefined ? {} : { length }),
        ...(max_rate_hz === undefined ? {} : { max_rate_hz }),
      };
      if (ch.pushed === true) pushed.add(i);
      use(e).signals.push(i);
    });
    loop.outputs.forEach((o, i) => {
      const e = this.entry(o.device, `loop.outputs[${i}].device`);
      const cmd = e.spec.commands.find((c) => c.name === o.command);
      if (!cmd)
        throw rerr(
          "unknown_command",
          `loop.outputs[${i}].command: device ${e.spec.id} has no command "${o.command}". Commands a loop can drive: ${
            e.spec.commands
              .filter((c) => c.drives)
              .map((c) => c.name)
              .join(", ") || "(none)"
          }.`,
        );
      // the arguments a loop holds fixed: each one a param of the command, valid by its schema, or nothing is sent
      const props = cmd.params.properties as Record<string, unknown>;
      for (const [k, v] of Object.entries(o.args ?? {})) {
        if (cmd.drives && k === cmd.drives.arg) continue; // refused by validateLoop: the loop computes it
        const where = `loop.outputs[${i}].args.${k}`;
        if (!Object.hasOwn(props, k))
          throw rerr(
            "invalid_argument",
            `${where}: ${e.spec.id} ${cmd.name} has no param "${k}". Params schema: ${JSON.stringify(cmd.params)}`,
          );
        const errs = validateSchema(props[k], v, where);
        if (errs.length)
          throw rerr("invalid_argument", `${errs.join("; ")}. Params schema: ${JSON.stringify(cmd.params)}`);
      }
      const arg = cmd.drives ? (cmd.params.properties[cmd.drives.arg] as { minimum?: unknown; maximum?: unknown }) : {};
      const range: [number, number] | undefined =
        typeof arg?.minimum === "number" && typeof arg?.maximum === "number" ? [arg.minimum, arg.maximum] : undefined;
      ctx.outputs.push({
        device: e.spec.id,
        ...(cmd.drives ? { drives: cmd.drives } : {}),
        ...(range ? { range } : {}),
      });
      use(e).outputs.push(i);
    });
    // the devices decide the executor: all on host providers → the runtime, at the slowest of their rates
    const names = Object.keys(loop.signals);
    const inputsOnly = [...used].filter(([p]) => p.loop && inputsOnlyLoop(p.loop));
    for (const [p, u] of inputsOnly) {
      // a page moves nothing: its devices are signals, never outputs
      const o = u.outputs[0];
      if (o !== undefined)
        throw rerr(
          "unsupported",
          `loop.outputs[${o}].device: ${loop.outputs[o]!.device} belongs to provider ${p.id}, whose devices are loop inputs only: a loop reads them and drives nothing there. Nothing was sent.`,
        );
      const s = u.signals.find((i) => !pushed.has(i));
      if (s !== undefined) {
        const sig = loop.signals[names[s]!]!;
        throw rerr(
          "unsupported",
          `loop.signals.${names[s]}.channel: channel ${sig.channel} of ${sig.device} is not pushed, and provider ${p.id} gives a loop only the values its channels push. Nothing was sent. Read it with read_device instead.`,
        );
      }
    }
    const onDevice = [...used].find(([p]) => p.loop?.runs_on === "device");
    if (onDevice && inputsOnly.length)
      throw rerr(
        "unsupported",
        `provider ${onDevice[0].id} runs loops on its device, and the loop also reads ${inputsOnly.map(([p]) => p.id).join(", ")}, whose values reach this computer and never that device. Nothing was sent.`,
      );
    const named = (u: { signals: number[]; outputs: number[] }) =>
      [
        ...u.signals.map((i) => Object.values(loop.signals)[i]!.device),
        ...u.outputs.map((i) => loop.outputs[i]!.device),
      ].join(", ");
    for (const [p, u] of used)
      if (!p.loop) {
        const able = this.local.filter((q) => q.loop && !inputsOnlyLoop(q.loop)).map((q) => q.id);
        if (!able.length) throw noLoops();
        throw rerr(
          "unsupported",
          `provider ${p.id} runs no loops, and the loop names its devices (${named(u)}). On this robot only devices of ${able.join(", ")} take part in a loop. Nothing was sent.`,
        );
      }
    // a loop on a device: every device it names is of that provider, which runs the whole loop by itself
    if (onDevice) {
      const [p] = onDevice;
      const other = [...used].find(([q]) => q !== p);
      if (other)
        throw rerr(
          "unsupported",
          `provider ${p.id} runs loops on its device, and the loop also names devices of provider ${other[0].id} (${named(other[1])}): one executor runs a loop, so its devices are all of one provider there. Nothing was sent.`,
        );
      const device = p as Provider & { loop: DeviceProviderLoop };
      ctx.max_rate_hz = device.loop.max_rate_hz;
      const plan = planLoop(spec, ctx);
      device.loop.check?.(plan);
      return { plan, parts: [], device };
    }
    const parts: HostLoopPart[] = [];
    for (const [p, u] of used) parts.push({ provider: p as Provider & { loop: HostProviderLoop }, ...u });
    ctx.max_rate_hz = Math.min(...parts.map((x) => x.provider.loop.max_rate_hz));
    return { plan: planLoop(spec, ctx), parts };
  }
  startLoop(planned: PlannedLoop): RuntimeLoop {
    if (this.loopRun?.running) throw rerr("busy", "a loop already runs on this robot: one loop at a time");
    if (planned.device) {
      this.loopRun = new DeviceLoop({
        plan: planned.plan,
        provider: planned.device,
        clock: this.clock,
        endWithinMs: this.stop_worst_ms,
      });
      return this.loopRun;
    }
    this.loopRun = new HostLoop({
      plan: planned.plan,
      parts: planned.parts,
      clock: this.clock,
      attached: (device) => this.entries.has(device),
      endWithinMs: this.stop_worst_ms,
    });
    return this.loopRun;
  }

  private planResetFault(): Run {
    return async () => {
      const { motors_stopped } = await this.stop();
      if (!motors_stopped)
        throw rerr(
          "stop_unverified",
          "Could not verify that every motor is stopped, so the fault stays. Check the brick's connection and power, then call stop and reset_fault again.",
        );
      return { data: { activity: "idle" } };
    };
  }

  // ---------- programs ----------
  private planProgram(a: Args): Run {
    const body = a.body;
    const success =
      a.success === undefined || a.success === null ? undefined : compileCondition(a.success, this.resolver, "success");
    const issues = validateProgram(body);
    if (issues.length)
      throw rerr(
        "invalid_argument",
        `program is not valid: ${issues
          .slice(0, 8)
          .map((i) => `${i.path}: ${i.message}`)
          .join("; ")}${issues.length > 8 ? `; and ${issues.length - 8} more` : ""}`,
      );
    const sites = collectSites(body as ProgramNode, "body");
    for (const c of sites.conds) compileCondition(c.cond, this.resolver, `program ${c.path}`);
    for (const c of sites.calls) {
      try {
        this.plan(c.tool, c.args);
      } catch (err) {
        throw err instanceof RuntimeError
          ? new RuntimeError(err.code, `program ${c.path} (${c.tool}): ${err.message}`, err.retryable).from(err)
          : err;
      }
    }
    return moving((signal) => this.runProgram(body as ProgramNode, success, signal));
  }

  private async runProgram(
    body: ProgramNode,
    success: CompiledCondition | undefined,
    signal: AbortSignal,
  ): Promise<RuntimeResult> {
    const t0 = this.clock.now();
    const steps: ProgramStep[] = [];
    const internal: InternalFailure[] = [];
    let dropped = 0;
    const record = (s: ProgramStep) => {
      if (steps.length < MAX_STEPS) steps.push(s);
      else dropped++;
    };
    const budget = new AbortController();
    linkAbort(signal, budget);
    const timer = new AbortController();
    let timedOut = false;
    void this.clock.sleep(this.prof.limits.max_program_ms, timer.signal).then(() => {
      if (!timer.signal.aborted) {
        timedOut = true;
        budget.abort();
      }
    });
    class End {
      constructor(
        public outcome: ProgramResult["outcome"],
        public reason: string,
      ) {}
    }
    const interrupted = () =>
      timedOut
        ? new End("timeout", `program exceeded max_program_ms (${this.prof.limits.max_program_ms} ms)`)
        : new End("aborted", "preempted");
    const check = () => {
      if (budget.signal.aborted) throw interrupted();
    };
    const test = async (cond: unknown, path: string, ev?: ReturnType<typeof makeEvaluator>) => {
      try {
        const e = ev ?? makeEvaluator(compileCondition(cond, this.resolver, `program ${path}`), this.readFn);
        // One answer is needed: a poll without a value is asked again until the evaluator answers or gives up.
        // A program interrupted while it waits (its budget spent, the call aborted) ends as interrupted.
        let r = await e.poll();
        while (r.unreadable) {
          await this.clock.sleep(UNTIL_POLL_MS, budget.signal);
          check();
          r = await e.poll();
        }
        return r.met;
      } catch (err) {
        if (err instanceof End) throw err;
        throw new End(
          "failed",
          `${path}: ${err instanceof RuntimeError ? `${err.code}: ${err.message}` : String(err)}`,
        );
      }
    };

    const exec = async (n: ProgramNode, path: string): Promise<void> => {
      check();
      if ("seq" in n) {
        for (let i = 0; i < n.seq.length; i++) await exec(n.seq[i]!, `${path}.seq[${i}]`);
        return;
      }
      if ("repeat" in n) {
        for (let i = 0; i < n.repeat.times; i++) await exec(n.repeat.body, `${path}.repeat[${i}]`);
        return;
      }
      if ("while" in n) {
        const ev = makeEvaluator(
          compileCondition(n.while.cond, this.resolver, `program ${path}.while.cond`),
          this.readFn,
        );
        for (let i = 0; i < n.while.max_iterations; i++) {
          check();
          if (!(await test(n.while.cond, `${path}.while.cond`, ev))) return;
          await exec(n.while.body, `${path}.while[${i}]`);
        }
        return;
      }
      if ("if" in n) {
        if (await test(n.if.cond, `${path}.if.cond`)) await exec(n.if.then, `${path}.if.then`);
        else if (n.if.else) await exec(n.if.else, `${path}.if.else`);
        return;
      }
      if ("fail" in n) throw new End("failed", n.fail);
      if ("succeed" in n) throw new End("succeeded", n.succeed);
      const s0 = this.clock.now();
      const ms = () => Math.round(this.clock.now() - s0);
      if ("wait_ms" in n) {
        await this.clock.sleep(n.wait_ms, budget.signal);
        record({
          path,
          tool: "wait_ms",
          ok: !budget.signal.aborted,
          reason: budget.signal.aborted ? "preempted" : "completed",
          ms: ms(),
        });
        check();
        return;
      }
      const { tool, args } = n.call;
      let data: Record<string, unknown>;
      try {
        data = (await this.plan(tool, args ?? {})(budget.signal)).data as Record<string, unknown>;
      } catch (err) {
        const typed = err instanceof RuntimeError ? err : this.unexpected(`${path} (${tool})`, err);
        // the program answers with data, so the failure's stack reaches the log through the result
        if (typed.code === "internal")
          internal.push({
            trace_id: (typed.trace_id ??= newTraceId()),
            message: typed.message,
            stack: stackOf(typed),
          });
        const e = { code: typed.code, message: typed.message, ...(typed.trace_id ? { trace_id: typed.trace_id } : {}) };
        record({ path, tool, ok: false, error: e, ...(typed.measured ? { measured: typed.measured } : {}), ms: ms() });
        throw new End("failed", `${path} (${tool}) failed: ${e.code}: ${e.message}`);
      }
      const reason = String(data.reason);
      // what the step did, as the same call outside a program reports it
      const did = {
        ...(isObj(data.measured) ? { measured: data.measured as Record<string, Value> } : {}),
        ...(data.clamped === true ? { clamped: true as const } : {}),
        ...(typeof data.note === "string" ? { note: data.note } : {}),
        ...(typeof data.problem === "string" ? { problem: data.problem } : {}),
      };
      if (reason === "preempted") {
        record({ path, tool, ok: false, reason, ...did, ms: ms() });
        throw interrupted();
      }
      if (tool !== "wait_until" && (reason === "stalled" || reason === "timeout")) {
        record({ path, tool, ok: false, reason, ...did, ms: ms() });
        throw new End("failed", `${path} (${tool}) ended with reason ${reason}`);
      }
      record({ path, tool, ok: true, reason, ...did, ms: ms() });
    };

    let end: End;
    try {
      await exec(body, "body");
      check();
      end = !success
        ? new End("succeeded", "completed")
        : (await test(undefined, "success", makeEvaluator(success, this.readFn)))
          ? new End("succeeded", "success condition met")
          : new End("failed", "body completed but the success condition is false");
    } catch (err) {
      if (!(err instanceof End)) {
        timer.abort();
        throw err;
      }
      end = err;
    }
    timer.abort();
    const result: ProgramResult = {
      outcome: end.outcome,
      reason: end.reason,
      steps,
      steps_dropped: dropped,
      ms: Math.round(this.clock.now() - t0),
    };
    return { data: result, ...(internal.length ? { internal } : {}) };
  }

  // ---------- dispatch ----------
  // plan() does every check that needs no I/O (schema, names, clamps); the returned function does the work.
  private plan(tool: RobotTool, raw: Args): Run {
    if (!ROBOT_TOOLS.includes(tool))
      throw rerr("invalid_argument", `Unknown runtime tool "${String(tool)}". Valid tools: ${ROBOT_TOOLS.join(", ")}.`);
    if (!isObj(raw)) throw rerr("invalid_argument", `${tool}: args must be an object`);
    const { robot_id: _r, request_id: _q, ...a } = raw;
    if (tool !== "run_program") {
      const def = TOOLS.find((t) => t.name === tool)!;
      const schema = {
        ...def.input,
        required: (def.input.required ?? []).filter((k) => k !== "robot_id" && k !== "request_id"),
      };
      const errs = validateSchema(schema, a, "args");
      if (errs.length) throw rerr("invalid_argument", `${tool}: ${errs.join("; ")}`);
    }
    switch (tool) {
      case "describe_robot":
        return async () => ({ data: this.describeRobot() });
      case "describe_device": {
        const e = this.entry(a.device);
        return async () => ({ data: e.spec });
      }
      case "read_device":
        return this.planReadDevice(a);
      case "read_all":
        return this.planReadAll();
      case "sample_device":
        return this.planSample(a);
      case "wait_until":
        return this.planWaitUntil(a);
      case "drive":
        return this.planDrive(a);
      case "turn":
        return this.planTurn(a);
      case "arc":
        return this.planArc(a);
      case "command_device":
        return this.planCommand(a);
      case "reset_fault":
        return this.planResetFault();
      case "run_program":
        return this.planProgram(a);
    }
  }

  private describeRobot() {
    return {
      id: this.prof.id,
      backend: this.backend,
      devices: this.devices().map((d) => ({
        id: d.id,
        provider: d.provider,
        kind: d.kind,
        roles: d.roles,
        channels: d.channels.map((c) => c.name),
        commands: d.commands.map((c) => c.name),
        description: d.description,
      })),
      roles: this.roleMap(),
      drivetrain: this.prof.drivetrain ?? null, // null: no drivetrain tools, the motors are devices
      loop: this.loopInfo(),
      limits: this.prof.limits,
      notes: this.prof.notes,
      heading_error: this.headingError(),
      scan_error: this.scanFailure
        ? `device scan failed (${this.scanFailure.attempts} in a row): ${this.scanFailure.message}. The device list and each channel's active flag are those of the last scan that succeeded and may be out of date; the scan is tried again by itself.`
        : null,
    };
  }

  async call(
    tool: RobotTool,
    args: Record<string, unknown>,
    signal: AbortSignal,
    ctx?: { activity: RobotActivity },
  ): Promise<RuntimeResult> {
    const ctl = new AbortController();
    linkAbort(signal, ctl);
    this.inflight.add(ctl);
    // One moving call at a time per robot (CONTRACT §1), so the operations sent meanwhile are this call's.
    let sentBefore: number | undefined;
    try {
      await this.scan;
      this.callerActivity = ctx?.activity ?? "idle"; // plan() is synchronous, so this cannot interleave
      const run = this.plan(tool, args ?? {});
      if (!run.moves) return await run(ctl.signal);
      this.acting++;
      sentBefore = this.movesSent;
      try {
        const result = await run(ctl.signal);
        return { ...result, moved: this.movesSent > sentBefore };
      } finally {
        this.acting--;
      }
    } catch (err) {
      const typed = err instanceof RuntimeError ? err : this.unexpected(tool, err);
      if (sentBefore !== undefined) typed.moved = this.movesSent > sentBefore;
      throw typed;
    } finally {
      this.inflight.delete(ctl);
    }
  }
  // An error no part of the runtime or its drivers typed: a bug, or a device that broke its interface. It gets
  // a trace id, which its message carries, and keeps what caused it, so the process can log the stack under
  // that id (CONTRACT §6).
  private unexpected(what: string, err: unknown): RuntimeError {
    const trace = newTraceId();
    const e = rerr(
      "internal",
      `${what} failed unexpectedly (trace_id ${trace}): ${String((err as Error)?.message ?? err)}`,
    );
    e.trace_id = trace;
    e.cause = err;
    return e;
  }
}

// Call and condition sites of an already validated program, to check them against the real devices.
function collectSites(
  n: ProgramNode,
  path: string,
  out: { calls: { path: string; tool: RobotTool; args: Args }[]; conds: { path: string; cond: unknown }[] } = {
    calls: [],
    conds: [],
  },
) {
  if ("seq" in n) n.seq.forEach((c, i) => collectSites(c, `${path}.seq[${i}]`, out));
  else if ("repeat" in n) collectSites(n.repeat.body, `${path}.repeat.body`, out);
  else if ("while" in n) {
    out.conds.push({ path: `${path}.while.cond`, cond: n.while.cond });
    collectSites(n.while.body, `${path}.while.body`, out);
  } else if ("if" in n) {
    out.conds.push({ path: `${path}.if.cond`, cond: n.if.cond });
    collectSites(n.if.then, `${path}.if.then`, out);
    if (n.if.else) collectSites(n.if.else, `${path}.if.else`, out);
  } else if ("call" in n) out.calls.push({ path, tool: n.call.tool, args: n.call.args });
  return out;
}
