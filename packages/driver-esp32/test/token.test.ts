// The board's token: where it comes from, and that nothing prints it.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";
import { BoardToken, readToken, TOKEN_ENV } from "../src/token";

const dir = mkdtempSync(join(tmpdir(), "esp32-token-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const file = (name: string, text: string | Uint8Array) => {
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
const refused = (f: () => unknown): string => {
  try {
    f();
  } catch (e) {
    return (e as Error).message;
  }
  throw new Error("it was taken");
};
test("none, unreadable, too short, too long or not text: refused, naming how to give it and never the token", () => {
  for (const env of [{}, { [TOKEN_ENV]: "" }]) {
    const none = refused(() => readToken(undefined, "--token-file", env));
    expect(none).toContain("--token-file <a file");
    expect(none).toContain(TOKEN_ENV);
  }
  const gone = refused(() => readToken(join(dir, "gone"), "--token-file", { [TOKEN_ENV]: SECRET }));
  expect(gone).toContain(`--token-file: there is no file ${join(dir, "gone")}`);
  expect(refused(() => readToken(dir, "--token-file", {}))).toContain(`--token-file: cannot read ${dir}`);
  expect(gone).toContain(TOKEN_ENV);
  for (const bad of ["only-15-of-them", "x".repeat(129), "ñandú-ñandú-ñandú", ""]) {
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
test("a file that holds more than the token: the message names what, and quotes nothing of it", () => {
  const utf16 = (text: string) => Uint8Array.from([...text].flatMap((c) => [c.charCodeAt(0), 0]));
  for (const [text, what] of [
    [`\ufeff${SECRET}`, "byte order mark"],
    [utf16(`\ufeff${SECRET}`).fill(0xff, 0, 1).fill(0xfe, 1, 2), "is UTF-16"],
    [utf16(SECRET), "is UTF-16"],
    [`"${SECRET}"\n`, "quotes"],
    [`'${SECRET}'`, "quotes"],
    [`${TOKEN_ENV}=${SECRET}\n`, "a name and = before"],
    [`export car=${SECRET}`, "a name and = before"],
    [`token = ${SECRET}`, "a name and = before"],
    [`{"token": "${SECRET}"}`, "holds JSON"],
    [`{\n  "token": "${SECRET}"\n}\n`, "holds JSON"],
    [`${SECRET} \n`, "spaces before or after"],
    [` ${SECRET}`, "spaces before or after"],
    [`${SECRET}\n\n`, "several lines"],
    [`# the car\n${SECRET}\n`, "several lines"],
  ] as const) {
    const said = refused(() => readToken(file("more", text), "--token-file", {}));
    expect(said).toContain(`--token-file ${join(dir, "more")}`);
    expect(said).toContain(what);
    expect(said).not.toContain(SECRET);
  }
  expect(refused(() => readToken(undefined, "--token-file", { [TOKEN_ENV]: `"${SECRET}"` }))).toContain(
    `${TOKEN_ENV} has quotes`,
  );
  // what a random token looks like is taken: base64 with its padding, one with "=" or a bracket in it
  for (const fine of ["QUJDREVGR0hJSktMTU5PUA==", "ABCDEFGHIJKLMNOPQR==", "a=b=c=d=e=f=g=h=i", "[x7(q}Zr3%kd9]w2"])
    expect(() => readToken(file("fine", fine), "--token-file", {})).not.toThrow();
});
test("the token given in place of its file is not printed", () => {
  for (const given of [SECRET, "slashes/in+a/base-of-64==", "0123456789abcdef"]) {
    const said = refused(() => readToken(join(dir, given), "--token-file", {}));
    expect(said).toContain(dir);
    expect(said).toContain("never the token");
    expect(said).not.toContain(given);
    expect(said).not.toContain(given.slice(0, 6));
  }
});
