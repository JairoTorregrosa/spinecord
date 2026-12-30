// The token a board was provisioned with (firmware/esp32/PROTOCOL.md, Opening). The computer proves it knows it by
// answering the board's nonce; the token itself is never sent. It comes from a file or from the environment, never from
// the robot file or the command line, and no message, log line or printed object shows it.
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";

/** The environment variable that holds the token when no file is named. */
export const TOKEN_ENV = "SPINECORD_ESP32_TOKEN";
/** What the board takes when it is provisioned. */
const LENGTH = { min: 16, max: 128 } as const;

/** A token nothing prints: not JSON, not a template, not an inspected object that holds it. */
export class BoardToken {
  readonly #token: string;
  /** `from`: where it was read, as a message names it. */
  constructor(
    token: string,
    readonly from: string,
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
    if (token) return new BoardToken(token, TOKEN_ENV);
    throw new Error(
      `an ESP32 needs the token its board was provisioned with: give ${where} <a file that holds only the token>, or set ${TOKEN_ENV}`,
    );
  }
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (e) {
    throw new Error(
      `${where}: cannot read ${file}: ${(e as Error).message}. It must hold the board's token and nothing else (or set ${TOKEN_ENV} instead)`,
      { cause: e },
    );
  }
  return new BoardToken(text.replace(/\r?\n$/, ""), `${where} ${file}`);
}
