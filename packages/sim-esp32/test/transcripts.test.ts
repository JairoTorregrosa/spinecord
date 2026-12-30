// The transcripts the firmware's core passes (firmware/esp32/conformance), every one, on the emulator.
import { expect, test } from "bun:test";
import { runTranscript, transcripts } from "../../../firmware/esp32/conformance/run";
import { SimPeer } from "./plant";

const all = transcripts();
test("there are transcripts", () => expect(all.length).toBeGreaterThan(40));
for (const t of all) test(t.name, () => runTranscript(new SimPeer(t.transport ?? "serial"), t));
