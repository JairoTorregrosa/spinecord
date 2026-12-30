// What the contract promises of every Provider (CONTRACT §2, §4), as checks a driver's own tests run against its
// provider and a fake of its device. No test framework here: a check is a name and a function that throws.
//
//   for (const c of PROVIDER_CHECKS) test(c.name, () => runCheck(c, rig));
//
// The checks see a provider only through the Provider interface, the rig's clock and the rig's plant. A moving
// device is one of kind motor_pair or motor; every tolerance comes from the `resolution` its channels declare.
import { assertSupported } from "./schema";
import { RuntimeError } from "./types";
import type { ChannelSpec, CommandResult, CommandSpec, DeviceSpec, ErrorCode, Provider, Reading, Value } from "./types";

/** A provider on a fake device, as one check gets it: fresh, with nothing running. */
export interface ProviderRig {
  provider: Provider;
  /** The clock the provider and its device live on, ms. */
  now(): number;
  sleep(ms: number): Promise<void>;
  /** The profile's limit the provider was built with. */
  max_speed_pct: number;
  /** How much later than it says a thing may show on this clock and this link, ms. */
  slack_ms: number;
  /** What the test can do to the device. A check that needs a control the rig lacks fails and names it. */
  plant: {
    /** Holds (or lets go of) the wheels against forward motion, without telling the provider. */
    block?(on: boolean): void;
    /** The link to the device closes and stays closed. */
    closeLink?(): void | Promise<void>;
    /** The heading sensor the pair turns by stops answering. A provider that lists rotate needs it. */
    silenceHeading?(): void | Promise<void>;
  };
  close?(): void | Promise<void>;
}
export interface ProviderCheck {
  name: string;
  needs?: (keyof ProviderRig["plant"])[];
  run(rig: ProviderRig): Promise<void>;
}
export async function runCheck(check: ProviderCheck, make: () => ProviderRig | Promise<ProviderRig>): Promise<void> {
  const rig = await make();
  try {
    for (const need of check.needs ?? [])
      if (!rig.plant[need]) fail(`the rig has no plant.${need}; a rig that cannot do it must leave this check out`);
    await check.run(rig);
  } finally {
    await rig.close?.();
  }
}

const fail = (message: string): never => {
  throw new Error(`conformance: ${message}`);
};
/**
 * For a comparison of how far two operations went in the same time: `once` says what is wrong, if anything. A machine
 * that stalls during one of them spoils one comparison; a provider that breaks the rule spoils every one.
 */
async function everyTime(once: () => Promise<string | void>): Promise<void> {
  let wrong: string | void;
  for (let i = 0; i < 3; i++) if (!(wrong = await once())) return;
  fail(wrong!);
}
const show = (v: unknown) => JSON.stringify(v);

// ---------- The manifest ----------
/** What CONTRACT §2.3 lists for the kinds a robot's own hardware has; a command or channel it calls optional is not here. */
const KINDS: Record<string, { channels: string[]; commands: string[] }> = {
  motor: {
    channels: ["position_deg", "speed_deg_s", "stalled"],
    commands: ["run_degrees", "run_time", "brake", "reset_position"],
  },
  motor_pair: { channels: ["left_deg", "right_deg"], commands: ["run_pair", "brake"] },
  touch: { channels: ["pressed"], commands: [] },
  color: { channels: ["reflected_pct", "ambient_pct", "color", "rgb"], commands: [] },
  ultrasonic: { channels: ["distance_cm"], commands: [] },
  gyro: { channels: ["angle_deg", "rate_deg_s"], commands: ["reset"] },
  infrared: { channels: ["proximity_pct", "beacon_heading", "beacon_distance_pct", "remote_buttons"], commands: [] },
  light: { channels: ["reflected_pct", "ambient_pct"], commands: [] },
  sound: { channels: ["sound_db_pct", "sound_dba_pct"], commands: [] },
  temperature: { channels: ["temperature_c"], commands: [] },
  sensor: { channels: ["values", "mode"], commands: ["set_mode"] },
  led: { channels: [], commands: ["set"] },
  buttons: { channels: ["pressed"], commands: [] },
  battery: { channels: ["voltage_v", "low"], commands: [] },
  camera: { channels: ["frame"], commands: [] },
};
const CHANNEL_TYPES = ["number", "boolean", "string", "vector", "image"];
const NAME = /^[a-z][a-z0-9_]*$/;
const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/** Every way the manifest of a provider breaks CONTRACT §2, one sentence each. */
export function manifestProblems(provider: string, specs: DeviceSpec[], max_speed_pct: number): string[] {
  const out: string[] = [];
  const twice = (where: string, names: string[]) => {
    for (const n of new Set(names.filter((x, i) => names.indexOf(x) !== i))) out.push(`${where}: "${n}" twice`);
  };
  twice(
    "devices",
    specs.map((d) => d.id),
  );
  for (const d of specs) {
    const at = d.id;
    if (!d.id.startsWith(`${provider}.`) || !/^[A-Za-z0-9_]+$/.test(d.id.slice(provider.length + 1)))
      out.push(`${at}: an id is ${provider}.<local>`);
    if (d.provider !== provider) out.push(`${at}: provider is "${d.provider}", not "${provider}"`);
    if (!NAME.test(d.kind)) out.push(`${at}: kind "${d.kind}" is not lower_snake_case`);
    if (!Array.isArray(d.roles)) out.push(`${at}: roles must be an array`);
    if (!d.description) out.push(`${at}: no description`);
    twice(
      `${at} channels`,
      d.channels.map((c) => c.name),
    );
    twice(
      `${at} commands`,
      d.commands.map((c) => c.name),
    );
    const kind = KINDS[d.kind];
    for (const c of kind?.channels ?? [])
      if (!d.channels.some((x) => x.name === c)) out.push(`${at}: a ${d.kind} has a channel ${c}`);
    for (const c of kind?.commands ?? [])
      if (!d.commands.some((x) => x.name === c)) out.push(`${at}: a ${d.kind} has a command ${c}`);
    for (const c of d.channels) channelProblems(`${at}.${c.name}`, c, out);
    for (const c of d.commands) commandProblems(`${at} ${c.name}`, d, c, max_speed_pct, out);
    if (degSpec(d) > 1)
      for (const c of d.commands)
        if (c.moves && c.bound.kind === "degrees")
          out.push(`${at} ${c.name}: with a resolution of ${degSpec(d)} degrees the bound must be of kind ms`);
  }
  return out;
}
function channelProblems(at: string, c: ChannelSpec, out: string[]): void {
  if (!NAME.test(c.name)) out.push(`${at}: the name is not lower_snake_case`);
  if (!CHANNEL_TYPES.includes(c.type)) out.push(`${at}: type ${show(c.type)}`);
  if (!c.description) out.push(`${at}: no description`);
  if (c.range && !(c.range.length === 2 && c.range.every(finite) && c.range[0] < c.range[1]))
    out.push(`${at}: range ${show(c.range)} is not [lo, hi]`);
  if (c.resolution !== undefined && !(finite(c.resolution) && c.resolution > 0))
    out.push(`${at}: resolution must be a number above 0`);
  if (c.noise !== undefined && !(finite(c.noise) && c.noise >= 0)) out.push(`${at}: noise must be a number from 0`);
  if (c.max_rate_hz !== undefined && !(finite(c.max_rate_hz) && c.max_rate_hz > 0))
    out.push(`${at}: max_rate_hz must be a number above 0`);
  if (c.active === false && !c.mode_group) out.push(`${at}: not active, and in no mode_group that could switch it on`);
}
function commandProblems(at: string, d: DeviceSpec, c: CommandSpec, max_speed_pct: number, out: string[]): void {
  if (!NAME.test(c.name)) out.push(`${at}: the name is not lower_snake_case`);
  if (!c.description) out.push(`${at}: no description`);
  if (typeof c.moves !== "boolean") out.push(`${at}: moves must be true or false`);
  const p = c.params;
  if (p?.type !== "object" || !p.properties || p.additionalProperties !== false)
    return void out.push(`${at}: params must be an object schema with additionalProperties false`);
  try {
    assertSupported(p, at);
  } catch (e) {
    out.push((e as Error).message);
  }
  for (const k of p.required ?? [])
    if (!(k in p.properties)) out.push(`${at}: requires ${k}, which it does not define`);
  const { kind, max, params } = c.bound;
  if (!["degrees", "ms", "instant"].includes(kind)) out.push(`${at}: bound.kind ${show(kind)}`);
  if (kind !== "instant" && !(finite(max) && max > 0)) out.push(`${at}: a ${kind} bound needs a max above 0`);
  for (const k of params ?? []) if (!(k in p.properties)) out.push(`${at}: the bound names ${k}, which is no param`);
  if (d.kind === "motor_pair" && c.name === "rotate" && (kind !== "ms" || params?.length))
    out.push(`${at}: the bound must be of kind ms, without params`);
  for (const k of ["speed_pct", "power_pct"]) {
    const s = p.properties[k] as { minimum?: number; maximum?: number } | undefined;
    if (!s || !c.moves) continue;
    if (!(finite(s.maximum) && s.maximum <= max_speed_pct))
      out.push(`${at}: the maximum of ${k} must be the profile's limit ${max_speed_pct}, got ${show(s.maximum)}`);
    if (finite(s.minimum) && s.minimum < -max_speed_pct) out.push(`${at}: the minimum of ${k} is past the limit`);
  }
  if (c.drives) {
    const s = p.properties[c.drives.arg] as { minimum?: number; maximum?: number } | undefined;
    if (!s || !finite(s.minimum) || !finite(s.maximum) || s.minimum > 0 || s.maximum < 0)
      out.push(`${at}: drives ${c.drives.arg}, which needs a minimum and a maximum around 0`);
    if (!(finite(c.drives.max_hold_ms) && c.drives.max_hold_ms >= 0)) out.push(`${at}: drives.max_hold_ms`);
  }
}

// ---------- Moving ----------
const never = () => new AbortController().signal;
const POSITIONS = ["position_deg", "left_deg", "right_deg"];
/** One moving command of a device: how to ask it for some degrees, and what its `measured` calls them. */
interface Motion {
  device: DeviceSpec;
  cmd: CommandSpec;
  /** The longest one operation may last by its own manifest: 250 ms for a command bounded in degrees (CONTRACT §0.8). */
  bound_ms: number;
  args(amount: number, speed_pct: number): Record<string, Value>;
  /** measured, along `amount`: per field, the share of the amount it should show. */
  fields: Record<string, number>;
  /** The smallest amount its channels can show. */
  step: number;
}
const degSpec = (d: DeviceSpec) =>
  Math.max(1, ...d.channels.map((c) => (POSITIONS.includes(c.name) ? (c.resolution ?? 1) : 1)));
/** The degree-targeted motions of the pair and of one free motor, and the turn by the heading where it is listed. */
function motionsOf(specs: DeviceSpec[]): Motion[] {
  const out: Motion[] = [];
  const add = (
    device: DeviceSpec,
    name: string,
    step: number,
    fields: Record<string, number>,
    args: Motion["args"],
  ) => {
    const cmd = device.commands.find((c) => c.name === name);
    if (cmd) out.push({ device, cmd, bound_ms: cmd.bound.kind === "ms" ? cmd.bound.max : 250, args, fields, step });
  };
  const pair = specs.find((d) => d.kind === "motor_pair");
  if (pair) {
    const step = degSpec(pair);
    add(pair, "run_pair", step, { left_deg: 1, right_deg: 1 }, (deg, speed_pct) => ({
      left_deg: deg,
      right_deg: deg,
      speed_pct,
    }));
    add(pair, "rotate", 1, { angle_deg: 1 }, (angle_deg, speed_pct) => ({ angle_deg, speed_pct }));
  }
  const motor = specs.find((d) => d.kind === "motor");
  if (motor)
    add(motor, "run_degrees", degSpec(motor), { degrees: 1 }, (degrees, speed_pct) => ({ degrees, speed_pct }));
  if (!out.length) fail("no motor_pair and no motor to move");
  return out;
}
const nameOf = (m: Motion) => `${m.device.id} ${m.cmd.name}`;
/** Far more than one operation covers. */
const FAR = 3600;
const far = (m: Motion) => (m.cmd.bound.kind === "degrees" ? Math.min(FAR, m.cmd.bound.max) : FAR);

/** Every shaft position of the provider: "<device>.<channel>" → degrees. */
async function positions(p: Provider): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const d of await p.devices()) {
    const names = d.channels.filter((c) => POSITIONS.includes(c.name)).map((c) => c.name);
    if (!names.length) continue;
    for (const r of await p.read(d.id, names)) {
      if (!finite(r.value)) fail(`${d.id}.${r.channel} reads ${show(r.value)} (${r.error ?? "no error"})`);
      out[`${d.id}.${r.channel}`] = r.value as number;
    }
  }
  return out;
}
/** Throws when a shaft turned between two readings by more than its channel's own step. */
async function still(p: Provider, before: Record<string, number>, when: string): Promise<void> {
  const step = Math.max(...(await p.devices()).filter((d) => d.kind.startsWith("motor")).map(degSpec));
  for (const [k, v] of Object.entries(await positions(p)))
    if (Math.abs(v - before[k]!) > step) fail(`${when}: ${k} went from ${before[k]} to ${v}`);
}
/** Nothing turns from here on. */
async function atRest(rig: ProviderRig, when: string): Promise<void> {
  const before = await positions(rig.provider);
  await rig.sleep(200);
  await still(rig.provider, before, when);
}
async function rejects(p: Promise<unknown>, codes: ErrorCode[], what: string): Promise<void> {
  const e = await p.then(
    (v) => fail(`${what} must be refused with ${codes.join(" or ")}, and answered ${show(v)}`),
    (x: unknown) => x,
  );
  if (!(e instanceof RuntimeError)) return fail(`${what} must reject with a RuntimeError, got ${String(e)}`);
  if (!codes.includes(e.code)) fail(`${what} must be refused with ${codes.join(" or ")}, got ${e.code}: ${e.message}`);
}
/** The shape every result has, and measured numbers that are numbers. */
function wellFormed(m: Motion, r: CommandResult): CommandResult {
  if (typeof r.clamped !== "boolean" || !finite(r.ms) || typeof r.measured !== "object" || r.measured === null)
    fail(`${nameOf(m)} answered ${show(r)}`);
  return r;
}
const measured = (m: Motion, r: CommandResult): number[] =>
  Object.entries(m.fields).map(([k, share]) => {
    const v = r.measured[k];
    return finite(v) ? v / share : fail(`${nameOf(m)}: measured.${k} is ${show(v)} in ${show(r)}`);
  });
/** Starts an operation that would last to its bound and waits until it is about halfway. */
async function underWay(rig: ProviderRig, m: Motion, signal = never()) {
  const run = rig.provider.command(m.device.id, m.cmd.name, m.args(far(m), rig.max_speed_pct), signal);
  run.catch(() => {}); // surfaced by whoever awaits it
  await rig.sleep(m.bound_ms / 2);
  return { run };
}

/** Runs `check` for every motion of the provider, one after the other. */
const eachMotion =
  (check: (rig: ProviderRig, m: Motion) => Promise<void>, pick: (m: Motion) => boolean = () => true) =>
  async (rig: ProviderRig) => {
    for (const m of motionsOf(await rig.provider.devices()).filter(pick)) await check(rig, m);
  };

export const PROVIDER_CHECKS: ProviderCheck[] = [
  {
    name: "the manifest is valid: ids, schemas, bounds, limits, and what each known kind has",
    async run({ provider, max_speed_pct }) {
      const specs = await provider.devices();
      const problems = manifestProblems(provider.id, specs, max_speed_pct);
      if (!provider.backend) problems.push("no backend");
      if (!(finite(provider.stop_worst_ms) && provider.stop_worst_ms > 0))
        problems.push("stop_worst_ms must be above 0");
      if (show(specs) !== show(await provider.devices())) problems.push("two scans in a row differ");
      if (problems.length) fail(problems.join("; "));
    },
  },
  {
    name: "an operation goes where it is told, both ways, brakes, and measures what the encoders show",
    run: eachMotion(async (rig, m) => {
      // three steps, and more than a motor's own overrun
      const amount = m.cmd.name === "rotate" ? 30 : Math.max(60, 3 * m.step);
      const slop = 25 + m.step;
      for (const ask of [amount, -amount]) {
        const before = await positions(rig.provider);
        const heading = await gyroAngle(rig.provider);
        const args = m.args(ask, rig.max_speed_pct);
        const r = wellFormed(m, await rig.provider.command(m.device.id, m.cmd.name, args, never()));
        if (r.reason !== "completed") fail(`${nameOf(m)} ${show(args)} ended ${r.reason}: ${show(r)}`);
        for (const v of measured(m, r)) if (Math.abs(v - ask) > slop) fail(`${nameOf(m)} ${ask}: ${show(r.measured)}`);
        await atRest(rig, `after ${nameOf(m)} braked`);
        const after = await positions(rig.provider);
        for (const [k, v] of Object.entries(r.measured)) {
          const key = `${m.device.id}.${k === "degrees" ? "position_deg" : k}`;
          if (k === "position_deg" || !(key in after)) continue;
          const seen = after[key]! - before[key]!;
          if (Math.abs(seen - (v as number)) > m.step + 2)
            fail(`${nameOf(m)}: measured.${k} is ${show(v)}, and the encoder went ${seen}`);
        }
        if (m.cmd.name !== "rotate") continue;
        for (const k of ["left_deg", "right_deg"])
          if (!finite(r.measured[k])) fail(`rotate: measured.${k} is ${show(r.measured[k])}`);
        const turned = ((await gyroAngle(rig.provider)) ?? NaN) - (heading ?? NaN);
        if (!(Math.abs(turned - ask) <= 5)) fail(`rotate ${ask} turned the heading by ${turned}`);
      }
    }),
  },
  {
    name: "each wheel of a pair goes to its own target",
    async run(rig) {
      const m = motionsOf(await rig.provider.devices()).find((x) => x.cmd.name === "run_pair");
      if (!m) return;
      const amount = Math.max(60, 3 * m.step);
      for (const [left_deg, right_deg] of [
        [amount, -amount],
        [0, amount],
      ] as const) {
        const before = await positions(rig.provider);
        const args = { left_deg, right_deg, speed_pct: rig.max_speed_pct };
        const r = await rig.provider.command(m.device.id, m.cmd.name, args, never());
        if (r.reason !== "completed") fail(`run_pair ${show(args)} ended ${r.reason}: ${show(r)}`);
        await atRest(rig, "after run_pair braked");
        const after = await positions(rig.provider);
        for (const k of ["left_deg", "right_deg"] as const) {
          const seen = after[`${m.device.id}.${k}`]! - before[`${m.device.id}.${k}`]!;
          for (const [what, v] of [
            ["measured", r.measured[k]],
            ["the encoder went", seen],
          ] as const)
            if (!(finite(v) && Math.abs(v - args[k]) <= 25 + m.step))
              fail(`run_pair ${show(args)}: ${what} ${show(v)} for ${k}`);
        }
      }
    },
  },
  {
    name: "the encoders are read while an operation runs, in steps no coarser than they declare",
    run: eachMotion(async (rig, m) => {
      if (m.cmd.name === "rotate") return; // the same encoders as run_pair's
      const names = m.device.channels.filter((c) => POSITIONS.includes(c.name)).map((c) => c.name);
      const seen: Record<string, Set<number>> = Object.fromEntries(names.map((n) => [n, new Set<number>()]));
      for (const amount of [far(m), -far(m)]) {
        let running = true;
        let n = 0;
        const args = m.args(amount, rig.max_speed_pct);
        const run = rig.provider.command(m.device.id, m.cmd.name, args, never()).finally(() => void (running = false));
        run.catch(() => {}); // surfaced below
        const during = new Set<string>();
        while (running) {
          const got = await rig.provider.read(m.device.id, names);
          for (const r of got) if (finite(r.value)) seen[r.channel]!.add(r.value);
          if (running) during.add(show(got.map((r) => r.value)));
          await rig.sleep(5 + (n++ % 7) * 0.37); // readings at even intervals of an even speed have a step of their own
        }
        await run;
        if (during.size < 3)
          fail(`${nameOf(m)} ran ${m.bound_ms} ms and its encoders read ${during.size} different values meanwhile`);
      }
      for (const c of m.device.channels.filter((x) => names.includes(x.name))) {
        const step = commonStep([...seen[c.name]!]);
        const says = Math.max(1, c.resolution ?? 1);
        if (seen[c.name]!.size >= 6 && step > 1.05 * says)
          fail(`${m.device.id}.${c.name} reads in steps of ${step}, and declares ${c.resolution ?? "no resolution"}`);
      }
    }),
  },
  {
    name: "an operation ends within its declared bound, and says it was cut",
    run: eachMotion(async (rig, m) => {
      const t0 = rig.now();
      const args = m.args(far(m), rig.max_speed_pct);
      const r = wellFormed(m, await rig.provider.command(m.device.id, m.cmd.name, args, never()));
      const took = rig.now() - t0;
      if (took > m.bound_ms + rig.slack_ms) fail(`${nameOf(m)} is bounded at ${m.bound_ms} ms and took ${took} ms`);
      if (r.reason !== "timeout" || r.measured.time_limited !== true)
        fail(`${nameOf(m)} ${far(m)} was cut at its bound; it must answer timeout with time_limited: ${show(r)}`);
      for (const v of measured(m, r)) if (!(v > 0 && v < far(m))) fail(`${nameOf(m)}: ${show(r.measured)}`);
      await atRest(rig, `after the bound of ${nameOf(m)}`);
    }),
  },
  {
    name: "a blocked wheel does not outlast the bound, and the next operation works",
    needs: ["block"],
    run: eachMotion(
      async (rig, m) => {
        rig.plant.block!(true);
        const t0 = rig.now();
        const args = m.args(far(m), rig.max_speed_pct);
        const r = wellFormed(m, await rig.provider.command(m.device.id, m.cmd.name, args, never()));
        const took = rig.now() - t0;
        if (took > m.bound_ms + rig.slack_ms) fail(`${nameOf(m)}, blocked, took ${took} ms of ${m.bound_ms}`);
        if (r.reason !== "stalled" && r.reason !== "timeout") fail(`${nameOf(m)}, blocked, ended ${r.reason}`);
        for (const v of measured(m, r)) if (Math.abs(v) > m.step + 5) fail(`blocked, and measured ${show(r.measured)}`);
        rig.plant.block!(false);
        const free = await rig.provider.command(m.device.id, m.cmd.name, args, never());
        if (!(measured(m, free)[0]! > m.step)) fail(`${nameOf(m)}, free again, did not turn: ${show(free)}`);
      },
      (m) => m.cmd.name === "run_pair",
    ),
  },
  {
    name: "one operation at a time per device: a second answers busy, and the first goes on",
    run: eachMotion(async (rig, m) => {
      const { run: first } = await underWay(rig, m);
      const again = m.args(-far(m), rig.max_speed_pct);
      await rejects(rig.provider.command(m.device.id, m.cmd.name, again, never()), ["busy"], `a second ${nameOf(m)}`);
      const r = await first;
      if (r.reason !== "timeout") fail(`the first ${nameOf(m)} ended ${r.reason} when a second was refused`);
    }),
  },
  {
    name: "an abort ends the operation there: preempted, with what was done",
    run: eachMotion(async (rig, m) => {
      const ctl = new AbortController();
      const { run } = await underWay(rig, m, ctl.signal);
      const t0 = rig.now();
      ctl.abort();
      const r = wellFormed(m, await run);
      const took = rig.now() - t0;
      if (r.reason !== "preempted") fail(`${nameOf(m)}, aborted, ended ${r.reason}`);
      if (took > rig.slack_ms) fail(`${nameOf(m)} took ${took} ms to end after the abort`);
      for (const v of measured(m, r)) if (!(v > 0 && v < far(m))) fail(`${nameOf(m)}, aborted: ${show(r.measured)}`);
      await atRest(rig, `after ${nameOf(m)} was aborted`);
      // aborted before it was sent: nothing moves
      const before = await positions(rig.provider);
      const none = await rig.provider.command(m.device.id, m.cmd.name, m.args(far(m), rig.max_speed_pct), ctl.signal);
      if (none.reason !== "preempted") fail(`${nameOf(m)} with an aborted signal ended ${none.reason}`);
      await rig.sleep(100);
      await still(rig.provider, before, `${nameOf(m)} with an aborted signal`);
      // aborted while it is on its way, or has only started
      for (const after of [0, 10, 30]) {
        const early = new AbortController();
        const args = m.args(far(m), rig.max_speed_pct);
        const sent = rig.provider.command(m.device.id, m.cmd.name, args, early.signal);
        if (after) await rig.sleep(after);
        const at = rig.now();
        early.abort();
        const { reason } = await sent;
        if (reason !== "preempted") fail(`${nameOf(m)}, aborted ${after} ms after it was sent, ended ${reason}`);
        const late = rig.now() - at;
        if (late > 2 * rig.slack_ms)
          fail(`${nameOf(m)}, aborted ${after} ms after it was sent, went on for ${late} ms`);
        await atRest(rig, `after ${nameOf(m)} was aborted at ${after} ms`);
      }
    }),
  },
  {
    name: "stop preempts what runs and is verified within stop_worst_ms",
    run: eachMotion(async (rig, m) => {
      const { run } = await underWay(rig, m);
      const t0 = rig.now();
      const { motors_stopped } = await rig.provider.stop();
      const took = rig.now() - t0;
      if (motors_stopped !== true) fail(`stop during ${nameOf(m)} was not verified`);
      if (took > rig.provider.stop_worst_ms) fail(`stop took ${took} ms, over ${rig.provider.stop_worst_ms}`);
      await atRest(rig, `after stop during ${nameOf(m)}`);
      const r = await run;
      if (r.reason !== "preempted") fail(`${nameOf(m)}, stopped, ended ${r.reason}`);
      if ((await rig.provider.stop()).motors_stopped !== true) fail("stop with nothing running was not verified");
      const next = await rig.provider.command(m.device.id, m.cmd.name, m.args(far(m), rig.max_speed_pct), never());
      if (!(measured(m, next)[0]! > 0)) fail(`${nameOf(m)} does not turn after a stop: ${show(next)}`);
    }),
  },
  {
    name: "brake{} stops a device that a brake:false operation left rolling",
    run: eachMotion(
      async (rig, m) => {
        const args = { ...m.args(far(m), rig.max_speed_pct), brake: false };
        await rig.provider.command(m.device.id, m.cmd.name, args, never());
        const r = await rig.provider.command(m.device.id, "brake", {}, never());
        if (r.reason !== "completed") fail(`${m.device.id} brake ended ${r.reason}`);
        await atRest(rig, `after ${m.device.id} brake`);
      },
      (m) => "brake" in m.cmd.params.properties,
    ),
  },
  {
    name: "calls are served in order: a read made before a command shows the device before it",
    run: eachMotion(async (rig, m) => {
      const names = m.device.channels.filter((c) => POSITIONS.includes(c.name)).map((c) => c.name);
      const before = await positions(rig.provider);
      const read = rig.provider.read(m.device.id, names);
      const run = rig.provider.command(m.device.id, m.cmd.name, m.args(far(m), rig.max_speed_pct), never());
      for (const r of await read)
        if (!(finite(r.value) && Math.abs(r.value - before[`${m.device.id}.${r.channel}`]!) < 1))
          fail(
            `${r.channel} read ${show(r.value)} ahead of ${nameOf(m)}, from ${before[`${m.device.id}.${r.channel}`]}`,
          );
      await run;
      if (!m.device.commands.some((c) => c.name === "reset_position")) return;
      // a reset shows at once, where a motion only starts to: a read overtaken by it reads 0
      await atRest(rig, `after ${nameOf(m)}`);
      const at = (await positions(rig.provider))[`${m.device.id}.position_deg`]!;
      if (!(Math.abs(at) > m.step + 2)) fail(`${nameOf(m)} left position_deg at ${at}`);
      const ahead = rig.provider.read(m.device.id, ["position_deg"]);
      const reset = rig.provider.command(m.device.id, "reset_position", {}, never());
      const seen = (await ahead)[0]?.value;
      if (!(finite(seen) && Math.abs(seen - at) <= m.step))
        fail(`position_deg read ${show(seen)} ahead of reset_position, from ${at}`);
      await reset;
      const zero = (await positions(rig.provider))[`${m.device.id}.position_deg`]!;
      if (!(Math.abs(zero) <= m.step)) fail(`position_deg reads ${zero} after reset_position`);
    }),
  },
  {
    name: "a heading read made before a command shows the heading before it",
    async run(rig) {
      const { provider } = rig;
      const specs = await provider.devices();
      const gyro = specs.find((d) => d.kind === "gyro");
      const m = motionsOf(specs).find((x) => x.device.kind === "motor_pair");
      if (!gyro || !m) return;
      const ahead = async (what: string, send: () => Promise<unknown>) => {
        const before = await gyroAngle(provider);
        if (before === undefined) return;
        const read = provider.read(gyro.id, ["angle_deg"]);
        const run = send();
        const seen = (await read)[0]?.value;
        await run;
        if (!(finite(seen) && Math.abs(seen - before) <= 2))
          fail(`${gyro.id}.angle_deg read ${show(seen)} ahead of ${what}, from ${before}`);
      };
      const spin = Math.max(60, 3 * m.step);
      for (const dir of [1, 1]) {
        const args = { left_deg: -dir * spin, right_deg: dir * spin, speed_pct: rig.max_speed_pct };
        await ahead("a turn", () => provider.command(m.device.id, "run_pair", args, never()));
        await atRest(rig, "after the turn");
      }
      if (gyro.commands.some((c) => c.name === "reset"))
        await ahead("reset{}", () => provider.command(gyro.id, "reset", {}, never()));
    },
  },
  {
    name: "a heading sensor that falls silent ends rotate: braked, device_offline, with what was done",
    async run(rig) {
      const { provider } = rig;
      const m = motionsOf(await provider.devices()).find((x) => x.cmd.name === "rotate");
      if (!m) return;
      if (!rig.plant.silenceHeading) return fail("the pair lists rotate, and the rig has no plant.silenceHeading");
      const { run } = await underWay(rig, m);
      const t0 = rig.now();
      await rig.plant.silenceHeading();
      await rejects(run, ["device_offline"], "rotate without its heading sensor");
      const took = rig.now() - t0;
      if (took > provider.stop_worst_ms + rig.slack_ms)
        fail(`rotate went on for ${took} ms without its heading sensor`);
      const done = await run.then(
        () => undefined,
        (e: RuntimeError) => e.measured,
      );
      for (const k of ["left_deg", "right_deg"])
        if (!finite(done?.[k]) || done[k] === 0) fail(`the error of rotate says measured ${show(done)}, without ${k}`);
      await atRest(rig, "after rotate lost its heading sensor");
      const args = m.args(30, rig.max_speed_pct);
      const before = await positions(provider);
      await rejects(
        provider.command(m.device.id, "rotate", args, never()),
        ["device_offline"],
        "a rotate with no heading sensor",
      );
      await still(provider, before, "a rotate with no heading sensor");
    },
  },
  {
    name: "reads change nothing: no mode, no manifest, no motion, and a missing value says why",
    async run(rig) {
      const { provider } = rig;
      const specs = await provider.devices();
      const before = await positions(provider);
      const valid = (d: DeviceSpec, r: Reading) => {
        if (r.device !== d.id || !d.channels.some((c) => c.name === r.channel) || !finite(r.ts))
          fail(`${d.id} answered ${show(r)}`);
        if (r.value === null && !r.error && !r.image && !r.absent) fail(`${d.id}.${r.channel}: null without an error`);
      };
      const all = async () => {
        for (const d of specs) {
          for (const r of await provider.read(d.id)) valid(d, r);
          const off = d.channels.filter((c) => c.active === false).map((c) => c.name);
          if (!off.length) continue;
          // named, but without leave to switch: refused as a reading
          for (const r of await provider.read(d.id, off)) {
            valid(d, r);
            if (r.value !== null || r.error !== "mode_switch_required")
              fail(`${d.id}.${r.channel} is not active, and read ${show(r)} without leave to switch the mode`);
          }
        }
      };
      await all();
      if (show(await provider.devices()) !== show(specs)) fail("reading every device changed the manifest");
      await still(provider, before, "reading every device");
      const m = motionsOf(specs)[0]!;
      const { run } = await underWay(rig, m);
      await all();
      const r = await run;
      if (r.reason !== "timeout") fail(`${nameOf(m)} ended ${r.reason} while the devices were read`);
    },
  },
  {
    name: "bad names and bad arguments are refused with their code, and nothing moves",
    async run(rig) {
      const { provider } = rig;
      const before = await positions(provider);
      const specs = await provider.devices();
      await rejects(
        provider.read(`${provider.id}.nothing`),
        ["unknown_device"],
        "a read of a device that is not there",
      );
      for (const m of motionsOf(specs)) {
        const id = m.device.id;
        const good = m.args(far(m), rig.max_speed_pct);
        const [first] = Object.keys(good) as [string];
        const send = (args: unknown, command = m.cmd.name, device = id) =>
          provider.command(device, command, args as Record<string, Value>, never());
        await rejects(provider.read(id, ["nothing"]), ["unknown_channel"], `a channel ${id} does not have`);
        await rejects(send(good, "nothing"), ["unknown_command"], `a command ${id} does not have`);
        await rejects(
          send(good, m.cmd.name, `${provider.id}.nothing`),
          ["unknown_device"],
          "a device that is not there",
        );
        const { [first]: _, ...missing } = good;
        for (const [what, args] of [
          [`without ${first}`, missing],
          ["with an argument it does not declare", { ...good, nothing: 1 }],
          [`with ${first} a string`, { ...good, [first]: "90" }],
          [`with ${first} not finite`, { ...good, [first]: NaN }],
          ["with a speed of 0", { ...good, speed_pct: 0 }],
        ] as const)
          await rejects(send(args), ["invalid_argument"], `${nameOf(m)} ${what}`);
      }
      await rig.sleep(100);
      await still(provider, before, "refused calls");
    },
  },
  {
    name: "the profile's speed limit holds: a faster call is refused, or cut and said so",
    run: eachMotion(async (rig, m) => {
      const run = (speed: number) =>
        rig.provider.command(m.device.id, m.cmd.name, m.args(far(m), speed), never()).then(
          (r) => r,
          (e: unknown) => {
            if (e instanceof RuntimeError && e.code === "invalid_argument") return null;
            throw e;
          },
        );
      await everyTime(async () => {
        const allowed = await run(rig.max_speed_pct);
        if (!allowed) return fail(`${nameOf(m)} refuses the limit itself, ${rig.max_speed_pct} %`);
        await atRest(rig, nameOf(m));
        const before = await positions(rig.provider);
        const over = await run(rig.max_speed_pct * 5);
        await atRest(rig, nameOf(m));
        if (!over) return void (await still(rig.provider, before, `${nameOf(m)} refused a speed`));
        if (over.clamped !== true)
          fail(`${nameOf(m)} took a speed of 5 times the limit and says nothing: ${show(over)}`);
        const [a, b] = [measured(m, allowed)[0]!, measured(m, over)[0]!];
        if (b > 1.15 * a + m.step + 10) return `${nameOf(m)} went ${b} over the limit and ${a} at it`;
      });
    }),
  },
  {
    name: "speed_pct sets the speed: a quarter of it goes less far in the same time",
    run: eachMotion(async (rig, m) => {
      const go = async (speed: number) => {
        const r = await rig.provider.command(m.device.id, m.cmd.name, m.args(far(m), speed), never());
        await atRest(rig, `after ${nameOf(m)} at ${speed} %`);
        return Math.abs(measured(m, r)[0]!);
      };
      await everyTime(async () => {
        const [fast, slow] = [await go(rig.max_speed_pct), await go(rig.max_speed_pct / 4)];
        if (!(slow < 0.75 * fast)) return `${nameOf(m)} went ${fast} at the limit and ${slow} at a quarter of it`;
      });
    }),
  },
  {
    name: "a closed link: what runs fails and every call answers robot_offline, never a value",
    needs: ["closeLink"],
    async run(rig) {
      const { provider } = rig;
      const m = motionsOf(await provider.devices())[0]!;
      const { run } = await underWay(rig, m);
      const t0 = rig.now();
      await rig.plant.closeLink!();
      await rejects(run, ["robot_offline"], `${nameOf(m)} when its link closes`);
      const took = rig.now() - t0;
      if (took > provider.stop_worst_ms) fail(`${nameOf(m)} took ${took} ms to fail after its link closed`);
      const args = m.args(far(m), rig.max_speed_pct);
      await rejects(provider.command(m.device.id, m.cmd.name, args, never()), ["robot_offline"], "a command");
      await rejects(provider.stop(), ["robot_offline"], "a stop that cannot be verified");
      const read = provider.read(m.device.id);
      const readings = await read.catch(() => null);
      if (!readings) return rejects(read, ["robot_offline"], "a read");
      if (!readings.length) fail("with the link closed a read answers nothing, and no error");
      for (const r of readings)
        if (r.value !== null || !r.error?.includes("robot_offline")) fail(`with the link closed it read ${show(r)}`);
    },
  },
];

/** The step every one of these readings is a multiple of, from the first: their greatest common divisor. */
function commonStep(values: number[]): number {
  const eps = 0.05; // a step that is no whole number (360 / 27 slots) is read rounded
  return values
    .map((v) => Math.abs(v - values[0]!))
    .reduce((a, b) => {
      while (b > eps) {
        const rest = a % b;
        [a, b] = [b, b - rest < eps ? 0 : rest];
      }
      return a;
    }, 0);
}
/** The angle of the provider's gyro, where it has one that reads. */
async function gyroAngle(p: Provider): Promise<number | undefined> {
  const gyro = (await p.devices()).find((d) => d.kind === "gyro");
  const [r] = gyro ? await p.read(gyro.id, ["angle_deg"]) : [];
  return finite(r?.value) ? r.value : undefined;
}
