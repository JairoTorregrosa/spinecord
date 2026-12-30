// Runs a conformance transcript (PROTOCOL.md) against anything that speaks the protocol: the firmware core built for
// this computer, or an emulator.
import { createHmac } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** What the board of a `tcp` transcript is provisioned with. */
export const TEST_TOKEN = "not-a-secret-test-token";

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type Fields = { [key: string]: Json };
export type Step =
  | { send: Fields }
  | { send_text: string; repeat?: number }
  | { advance_ms: number }
  | { world: Fields }
  | { expect: Fields }
  | { expect_nothing: true };
export type Transcript = { name: string; transport?: "serial" | "tcp"; config: Json; steps: Step[] };

/** A board with a fake robot and a clock that only advance() moves. */
export interface Peer {
  send(line: string): void | Promise<void>;
  advance(ms: number): void | Promise<void>;
  /** The fake robot's state, as the JSON text of a `world` step. */
  world(json: string): void | Promise<void>;
  /** The oldest line the board sent that was not taken yet, or null when there is none. Never waits for one. */
  next(): string | null | Promise<string | null>;
}

const isObject = (v: Json | undefined): v is Fields => typeof v === "object" && v !== null && !Array.isArray(v);

/** Where `got` differs from what is wanted, or null. */
export function mismatch(want: Json, got: Json | undefined, at = ""): string | null {
  const where = at || "the line";
  const say = (expected: string) => `${where}: expected ${expected}, got ${JSON.stringify(got)}`;
  if (isObject(want)) {
    const keys = Object.keys(want).toSorted().join(",");
    if (keys === "missing" && want.missing === true) return got === undefined ? null : say("no such field");
    if (keys === "any" && want.any === true) return got === undefined ? say("any value") : null;
    if (keys === "contains")
      return typeof got === "string" && got.includes(String(want.contains))
        ? null
        : say(`text with "${want.contains}"`);
    if (keys === "near,tol") {
      const [near, tol] = [Number(want.near), Number(want.tol)];
      return typeof got === "number" && Math.abs(got - near) <= tol ? null : say(`${near} +- ${tol}`);
    }
    if (keys === "max,min") {
      const [min, max] = [Number(want.min), Number(want.max)];
      return typeof got === "number" && got >= min && got <= max ? null : say(`${min} to ${max}`);
    }
    if (!isObject(got)) return say("an object");
    for (const [key, value] of Object.entries(want)) {
      const problem = mismatch(value, got[key], at ? `${at}.${key}` : key);
      if (problem) return problem;
    }
    return null;
  }
  if (Array.isArray(want)) {
    if (!Array.isArray(got) || got.length !== want.length) return say(`a list of ${want.length}`);
    for (const [i, value] of want.entries()) {
      const problem = mismatch(value, got[i], `${at}[${i}]`);
      if (problem) return problem;
    }
    return null;
  }
  return got === want ? null : say(JSON.stringify(want));
}

/** Throws at the first step that does not hold, naming it. */
export async function runTranscript(peer: Peer, transcript: Transcript): Promise<void> {
  const nonces = new Map<string, string>();
  let client = transcript.transport === "tcp" ? "a" : "serial";
  const first = client;
  const waiting: Fields[] = [];
  /** Takes what the board said, so that the nonce of a `hi` is known before the hello that needs it. */
  const listen = async () => {
    for (let line = await peer.next(); line !== null; line = await peer.next()) {
      const value = JSON.parse(line) as Json;
      if (!isObject(value)) throw new Error(`the board sent something that is not an object: ${line}`);
      if (value.ev === "hi" && typeof value.nonce === "string") nonces.set(String(value.client ?? first), value.nonce);
      if (value.ev !== "hb") waiting.push(value);
    }
  };
  const fill = (line: Fields): Fields => {
    const out = { ...line };
    if (out.config === "$config") out.config = transcript.config;
    if (out.mac === "$mac") {
      const nonce = nonces.get(client);
      if (nonce === undefined) throw new Error(`the board gave ${client} no nonce`);
      out.mac = createHmac("sha256", TEST_TOKEN).update(nonce, "ascii").digest("hex");
    }
    return out;
  };
  const perform = async (step: Step): Promise<void> => {
    await listen();
    if ("send" in step) await peer.send(JSON.stringify(fill(step.send)));
    else if ("send_text" in step) await peer.send(step.send_text.repeat(step.repeat ?? 1));
    else if ("advance_ms" in step) await peer.advance(step.advance_ms);
    else if ("world" in step) {
      if (typeof step.world.client === "string") client = step.world.client;
      await peer.world(JSON.stringify(step.world));
    } else if ("expect_nothing" in step) {
      if (waiting.length) throw new Error(`expected nothing, got ${JSON.stringify(waiting[0])}`);
    } else if ("expect" in step) {
      const got = waiting.shift();
      if (!got) throw new Error(`expected ${JSON.stringify(step.expect)}, got no line`);
      const problem = mismatch(step.expect, got);
      if (problem) throw new Error(`${problem}\n  in ${JSON.stringify(got)}`);
    } else throw new Error(`unknown step ${JSON.stringify(step)}`);
  };
  for (const [i, step] of transcript.steps.entries()) {
    try {
      await perform(step);
    } catch (e) {
      throw new Error(`${transcript.name}, step ${i + 1}: ${e instanceof Error ? e.message : String(e)}`, { cause: e });
    }
  }
  await listen();
  if (waiting.length) throw new Error(`${transcript.name}: a line nobody expected: ${JSON.stringify(waiting[0])}`);
}

/** Every transcript of this folder, by file name. */
export function transcripts(): Transcript[] {
  return readdirSync(import.meta.dir)
    .filter((file) => file.endsWith(".json"))
    .toSorted()
    .map((file) => JSON.parse(readFileSync(join(import.meta.dir, file), "utf8")) as Transcript);
}
