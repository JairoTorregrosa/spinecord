// How a value the person wrote (a flag, a field of a config file) is read, for config.ts and the drivers' adapters.
import { homedir } from "node:os";
import nodePath, { join } from "node:path";

/** Port of the page a driver lends its robot through (`Driver.page`), on 127.0.0.1. */
export const DEFAULT_PORT = 8767;
/** The repository root: where a relative path on the command line is taken from. */
export const REPO = join(import.meta.dir, "..", "..", "..");
/** The robot of a bare start, of `--twin` and of the EV3 flags without a file. */
export const EXAMPLE_ROBOT = join(REPO, "deployments", "example", "robots", "r1.json");
/** The path rules of one operating system (`node:path`'s `posix` or `win32`); tests pass the other one. */
export type PathRules = Pick<typeof nodePath, "resolve" | "join">;
/**
 * `p` when it is absolute, `p` inside the home folder when it starts with `~` (`~/x`, `~\\x`: a shell expands
 * neither inside `--flag=~/x` nor in a config file), else `p` inside `base`. Never the working directory: `base`
 * and `home` are absolute.
 */
export function pathFrom(base: string, p: string, rules: PathRules = nodePath, home: string = homedir()): string {
  if (p === "~") return home;
  if (p.startsWith("~/") || p.startsWith("~\\")) return rules.join(home, p.slice(2));
  return rules.resolve(base, p);
}
export const fromRepo = (p: string): string => pathFrom(REPO, p);

export const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

export function int(where: string, raw: unknown, min: number, max: number): number {
  const n = typeof raw === "string" && raw.trim() !== "" ? Number(raw) : raw;
  if (typeof n !== "number" || !Number.isInteger(n) || n < min || n > max)
    throw new Error(`${where} must be an integer ${min}..${max}, got ${JSON.stringify(raw)}`);
  return n;
}
