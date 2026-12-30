// hal_esp32/, compiled for this computer against a board made of variables (host/board).
import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildBoard, findCompiler, runsThreads } from "./host.ts";

const cxx = findCompiler();
const required = process.env.SPINECORD_REQUIRE_CXX === "1";
const dir = mkdtempSync(join(tmpdir(), "esp32-board-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const threads = cxx !== null && runsThreads(cxx, dir, []);
// some builds of MinGW have no std::thread
if (required && !threads && process.platform !== "win32")
  throw new Error(`SPINECORD_REQUIRE_CXX=1 and no C++17 compiler with threads runs here (found ${cxx ?? "none"})`);
if (!threads)
  console.warn(
    `SKIPPED: the test of hal_esp32/ needs a C++17 compiler with std::thread, and ${cxx ?? "none"} runs here.`,
  );

test.skipIf(!threads)(
  "hal_esp32 on a simulated board",
  () => {
    const sanitizers = ["-g", "-fsanitize=address,undefined", "-fno-sanitize-recover=all"];
    const program = buildBoard(cxx!, dir, runsThreads(cxx!, dir, sanitizers) ? sanitizers : []);
    const r = spawnSync(program, { encoding: "utf8", timeout: 60_000 });
    const wrong = r.stdout.split("\n").filter((line) => line.startsWith("FAIL"));
    expect({ wrong, stderr: r.stderr, status: r.status }).toEqual({ wrong: [], stderr: "", status: 0 });
  },
  180_000,
);
