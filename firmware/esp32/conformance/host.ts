// The firmware core built for this computer (firmware/esp32/host), as a Peer.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Peer } from "./run.ts";

const HOST = join(import.meta.dir, "..", "host");

/** The local C++17 compiler: $CXX when it is set, else the first of clang++, g++ and c++ that runs (on Windows, that targets MinGW). Null without one. */
export function findCompiler(): string | null {
  const named = process.env.CXX;
  const works = (cxx: string) => spawnSync(cxx, ["--version"], { stdio: "ignore" }).status === 0;
  if (named) {
    if (!works(named)) throw new Error(`CXX=${named} does not run`);
    return named;
  }
  if (process.platform !== "win32") return ["clang++", "g++", "c++"].find(works) ?? null;
  // MinGW's: a clang++ made for Visual C++ takes other flags and warns about standard functions
  const target = (cxx: string) => spawnSync(cxx, ["-dumpmachine"], { encoding: "utf8" }).stdout ?? "";
  return ["g++", "clang++", "c++"].find((cxx) => works(cxx) && !target(cxx).includes("msvc")) ?? null;
}

/** Compiles host/main.cpp into `dir` and returns the program's path. */
export function buildHost(cxx: string, dir: string, flags: string[] = []): string {
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const windows = process.platform === "win32";
  const out = join(dir, windows ? "firmware-host.exe" : "firmware-host");
  const args = ["-std=c++17", "-O1", "-Wall", "-Wextra", "-Werror", ...flags, "-o", out, join(HOST, "main.cpp")];
  // MinGW's runtime is not on PATH when bun starts the program
  if (windows) args.push("-static");
  const r = spawnSync(cxx, args, { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`${cxx} ${args.join(" ")} failed:\n${r.stderr || String(r.error)}`);
  return out;
}

export class HostPeer implements Peer {
  private readonly process;
  private readonly lines: string[] = [];
  private oks = 0;
  private wake: (() => void) | null = null;
  private ended = false;

  constructor(program: string, transport: "serial" | "tcp") {
    this.process = Bun.spawn([program, ...(transport === "tcp" ? ["--tcp-auth"] : [])], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "inherit",
    });
    void this.collect();
  }
  private async collect(): Promise<void> {
    const decoder = new TextDecoder();
    let rest = "";
    for await (const chunk of this.process.stdout) {
      rest += decoder.decode(chunk, { stream: true });
      const parts = rest.split("\n");
      rest = parts.pop()!;
      for (const line of parts) {
        if (line === "#ok") this.oks++;
        else this.lines.push(line);
      }
      this.wake?.();
    }
    this.ended = true;
    this.wake?.();
  }
  private async control(line: string): Promise<void> {
    const wanted = this.oks + 1;
    await this.process.stdin.write(`${line}\n`);
    await this.process.stdin.flush();
    while (this.oks < wanted) {
      if (this.ended) throw new Error(`the host firmware ended (${this.process.exitCode}) before it answered ${line}`);
      const woken = new Promise<void>((resolve) => (this.wake = resolve));
      await woken;
    }
  }
  async send(line: string): Promise<void> {
    await this.process.stdin.write(`${line}\n`);
    await this.control("#advance 0");
  }
  advance(ms: number): Promise<void> {
    return this.control(`#advance ${ms}`);
  }
  world(json: string): Promise<void> {
    return this.control(`#world ${json}`);
  }
  async next(): Promise<string | null> {
    // what the board says on its own when it starts
    if (this.oks === 0) await this.control("#advance 0");
    return this.lines.shift() ?? null;
  }
  /** Ends the program; its exit code (a sanitizer's report is not 0). */
  async close(): Promise<number> {
    await this.process.stdin.end();
    return this.process.exited;
  }
}
