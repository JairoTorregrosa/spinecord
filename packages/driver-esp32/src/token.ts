// The token a board was provisioned with (firmware/esp32/PROTOCOL.md, Opening). The computer proves it knows it by
// answering the board's nonce; the token itself is never sent. It comes from a file or from the environment, never from
// the robot file or the command line, and no message, log line or printed object shows it.
import { createHmac } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname } from "node:path";

/** The environment variable that holds the token when no file is named. */
export const TOKEN_ENV = "SPINECORD_ESP32_TOKEN";
/** What the board takes when it is provisioned. */
const LENGTH = { min: 16, max: 128 } as const;

/** A token nothing prints: not JSON, not a template, not an inspected object that holds it. */
export class BoardToken {
  readonly #token: string;
  /** `from`: where it was read, as a message names it. `file`: the file it was read from. */
  constructor(
    token: string,
    readonly from: string,
    readonly file?: string,
  ) {
    if (token.length < LENGTH.min || token.length > LENGTH.max || !/^[\x20-\x7e]+$/.test(token))
      throw new Error(
        `${from}: a board's token is ${LENGTH.min} to ${LENGTH.max} printable ASCII characters, and this one ${
          /^[\x20-\x7e]*$/.test(token) ? `has ${token.length}` : "has others"
        }. It is the token the board was provisioned with`,
      );
    this.#token = token;
  }
  /** The answer to a board's nonce: lower-case hex of HMAC-SHA256(token, nonce as text). */
  answer(nonce: string): string {
    return createHmac("sha256", this.#token).update(nonce, "ascii").digest("hex");
  }
}

/** What makes `text` something else than a token alone, or null. It quotes nothing of it. */
function mistake(text: string): string | null {
  if (/^\s*[{[]/.test(text))
    try {
      JSON.parse(text);
      return "holds JSON";
    } catch {}
  if (/[\r\n]/.test(text)) return "has several lines";
  if (text !== text.trim()) return "has spaces before or after the token";
  if (/^(["'`]).*\1$/.test(text)) return "has quotes around the token";
  // a name as environment files write it; a token in base64 has "=" at its end only
  if (/^(export\s+\w+|[A-Z][A-Z0-9_]*|\w*[Tt]oken\w*)\s*=\s*[^\s=]/.test(text))
    return "has a name and = before the token";
  return null;
}
/** The text of a token file, or a throw that names its encoding: editors and shells on Windows write more than one. */
function decode(bytes: Buffer, from: string): string {
  const encoding =
    bytes.includes(0) || (bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff)
      ? "is UTF-16 text"
      : bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf
        ? "starts with a byte order mark (UTF-8 with BOM)"
        : null;
  if (encoding) throw new Error(`${from} ${encoding}: save it as plain UTF-8 or ASCII, with the board's token alone`);
  return bytes.toString("utf8");
}
/**
 * Where a file that is not there was looked for. The part of the path that does not exist is shown only when it is too
 * short to be a token: a person who gives the token in place of its file must not find it in a log.
 */
function missing(file: string): string {
  let there = dirname(file);
  while (!existsSync(there) && dirname(there) !== there) there = dirname(there);
  const rest = file.slice(there.length).replace(/^[\\/]/, "");
  return rest.length < LENGTH.min
    ? `there is no file ${file}`
    : `there is no such file in ${there} (what was given is not shown, since it is long enough to be a token). It takes the path of a file, never the token`;
}

/**
 * The token from the file `file` (a trailing line break is not part of it), or else from the environment. Throws when
 * neither gives one, naming both ways; `where`: how the person writes the file's flag or field.
 */
export function readToken(
  file: string | undefined,
  where: string,
  env: Record<string, string | undefined> = process.env,
): BoardToken {
  if (file === undefined) {
    const token = env[TOKEN_ENV];
    if (token) return alone(token, TOKEN_ENV);
    throw new Error(
      `an ESP32 needs the token its board was provisioned with: give ${where} <a file that holds only the token>, or set ${TOKEN_ENV}`,
    );
  }
  const only = `It must hold the board's token and nothing else (or set ${TOKEN_ENV} instead)`;
  if (!existsSync(file)) throw new Error(`${where}: ${missing(file)}. ${only}`);
  let bytes: Buffer;
  try {
    bytes = readFileSync(file);
  } catch (e) {
    throw new Error(`${where}: cannot read ${file}: ${(e as Error).message}. ${only}`, { cause: e });
  }
  const from = `${where} ${file}`;
  return alone(decode(bytes, from).replace(/\r?\n$/, ""), from, file);
}
function alone(text: string, from: string, file?: string): BoardToken {
  const wrong = mistake(text);
  if (wrong) throw new Error(`${from} ${wrong}: it must hold the board's token and nothing else`);
  return new BoardToken(text, from, file);
}
