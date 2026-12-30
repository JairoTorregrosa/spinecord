import { expect, test } from "bun:test";
import { BODY_NAMES } from "./messages";

(globalThis as Record<string, any>).location ??= { search: "" }; // the page's address: a body reads it
const { bodyOf } = await import("./bodies");

test("every name a family may give has a body, with the page's words for it", () => {
  for (const name of BODY_NAMES) for (const w of Object.values(bodyOf(name).words)) expect(w).not.toBe("");
});
test("another name fails loud, naming it and the ones there are", () => {
  for (const name of ["hovercraft", "constructor", ""])
    expect(() => bodyOf(name)).toThrow(`no body named ${JSON.stringify(name)} here (ev3, esp32-car)`);
});
test("only a robot with printed ports has them: the EV3's, by device; a device it cannot have is an error", () => {
  const ev3 = bodyOf("ev3");
  expect([ev3.port("ev3.B"), ev3.port("ev3.S4")]).toEqual(["B", "4"]);
  expect(() => ev3.port("esp32.left")).toThrow("the EV3's body has no place for esp32.left");
  expect(bodyOf("esp32-car").port("esp32.left")).toBeNull();
});
