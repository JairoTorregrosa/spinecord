// Encoder decoding as the board's pin interrupts do it (firmware/esp32/core/encoder.h).
import type { EncoderCount } from "./hal";

/** One channel. An edge that bounces is rejected: a level counts once it lasted `min_us`. */
export class SingleEncoder {
  private raw: boolean;
  private raw_us = 0;
  private c: EncoderCount = { count: 0, last_us: 0 };
  constructor(
    private readonly edges: number,
    private readonly min_us: number,
    private stable: boolean,
  ) {
    this.raw = stable;
  }
  /** On every edge of the pin, with the level after it. */
  edge(level: boolean, now: number): void {
    this.settle(now);
    if (level !== this.raw) {
      this.raw = level;
      this.raw_us = now;
    }
  }
  settle(now: number): void {
    if (this.raw === this.stable || now - this.raw_us < this.min_us) return;
    this.stable = this.raw;
    if (this.stable || this.edges === 2) this.c = { count: this.c.count + 1, last_us: this.raw_us };
  }
  read = (): EncoderCount => this.c;
}

/** Two channels, every edge counted. A leading B turns forward. A double step (a missed edge) is dropped. */
export class QuadratureEncoder {
  private state: number;
  private c: EncoderCount = { count: 0, last_us: 0 };
  constructor(a: boolean, b: boolean) {
    this.state = pack(a, b);
  }
  edge(a: boolean, b: boolean, now: number): void {
    const next = pack(a, b);
    // the place of each state on the Gray cycle 00, 01, 11, 10
    const step = ((next ^ (next >> 1)) - (this.state ^ (this.state >> 1))) & 3;
    this.state = next;
    if (step === 3) this.c = { count: this.c.count + 1, last_us: now };
    if (step === 1) this.c = { count: this.c.count - 1, last_us: now };
  }
  read = (): EncoderCount => this.c;
}
const pack = (a: boolean, b: boolean) => (a ? 2 : 0) | (b ? 1 : 0);

/** The shortest time a real level of a slotted disc lasts: a sixth of a slot period at 1.5 times the rated speed. */
export function glitchUs(rated_deg_s: number, counts_per_turn: number, edges: number): number {
  const slots_per_s = ((rated_deg_s * 1.5) / 360) * (counts_per_turn / edges);
  return Math.min(5000, Math.floor(1e6 / slots_per_s / 6));
}
