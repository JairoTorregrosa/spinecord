// The board's token: where it comes from, and that nothing prints it.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";
import { BoardToken, readToken, TOKEN_ENV } from "../src/token";

const dir = mkdtempSync(join(tmpdir(), "esp32-token-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const file = (name: string, text: string) => {
  writeFileSync(join(dir, name), text);
  return join(dir, name);
};
const SECRET = "correct-horse-battery";
/** HMAC-SHA256 of "00ff" with that key, from another implementation (Python's hmac). */
const ANSWER = "ddc6e9873d3cc4c8f9666c045ee096fcc86f44bf1aaa3af2b33ea50ee8336999";

test("a file's token, with or without a line break at its end, or the environment's", () => {
  for (const text of [SECRET, `${SECRET}\n`, `${SECRET}\r\n`])
    expect(readToken(file("t", text), "--token-file", {}).answer("00ff")).toBe(ANSWER);
  expect(readToken(undefined, "--token-file", { [TOKEN_ENV]: SECRET }).answer("00ff")).toBe(ANSWER);
});
test("a file that is named wins over the environment", () => {
  const t = readToken(file("t", SECRET), "--token-file", { [TOKEN_ENV]: "another-token-of-16" });
  expect(t.answer("00ff")).toBe(ANSWER);
});
test("none, unreadable, too short, too long or not text: refused, naming how to give it and never the token", () => {
  const refused = (f: () => unknown): string => {
    try {
      f();
    } catch (e) {
      return (e as Error).message;
    }
    throw new Error("it was taken");
  };
  for (const env of [{}, { [TOKEN_ENV]: "" }]) {
    const none = refused(() => readToken(undefined, "--token-file", env));
    expect(none).toContain("--token-file <a file");
    expect(none).toContain(TOKEN_ENV);
  }
  const gone = refused(() => readToken(join(dir, "gone"), "--token-file", { [TOKEN_ENV]: SECRET }));
  expect(gone).toContain("--token-file: cannot read");
  expect(gone).toContain(TOKEN_ENV);
  for (const bad of ["only-15-of-them", "x".repeat(129), "with a\nline break in it", "ñandú-ñandú-ñandú", ""]) {
    const said = refused(() => readToken(file("bad", bad), "--token-file", {}));
    expect(said).toContain("16 to 128");
    if (bad) expect(said).not.toContain(bad);
  }
});
test("nothing that prints an object shows it", () => {
  const source = { id: "car", token: new BoardToken(SECRET, "--token-file t") };
  const all = [
    JSON.stringify(source),
    inspect(source, { depth: 9, showHidden: true }),
    `${source.token}`,
    Bun.inspect(source),
  ];
  for (const s of all) expect(s).not.toContain(SECRET);
});
