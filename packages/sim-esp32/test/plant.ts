// The transcripts' side of the emulator: the fake robot of firmware/esp32/PROTOCOL.md ("Conformance transcripts") and
// a Peer that runs the board on it. Same constants as firmware/esp32/host/plant.h.
import { TEST_TOKEN, type Fields, type Peer } from "../../../firmware/esp32/conformance/run";
import { Board } from "../board";
import { MAX_CONNS, SERIAL, type Hal } from "../hal";
import { Robot, type Body, type MotorNature } from "../robot";

const RATED: MotorNature = { rated_deg_s: 1200, dead_pct: 15, tau_ms: 80, coast_ms: 600, brake_ms: 60 };
const WHEEL_CM = 6.5,
  TRACK_CM = 13.8,
  HAND_MS = 200;

class PlantBody implements Body {
  wall_cm: number | null = 100;
  block: "left" | "right" | "both" | null = null;
  slip = 0;
  down = false;
  private hand = { rate: 0, left_ms: 0 };
  private now_rate = 0;

  turnByHand(deg: number): void {
    this.hand = { rate: (deg / HAND_MS) * 1000, left_ms: HAND_MS };
  }
  roll(left: number, right: number): [number, number] {
    const share: [number, number] = [
      this.block === "left" || this.block === "both" ? 0 : 1,
      this.block === "right" || this.block === "both" ? 0 : 1,
    ];
    const grip = 1 - this.slip;
    const [l, r] = [left * share[0], right * share[1]];
    this.now_rate = (((r - l) * WHEEL_CM) / 2 / TRACK_CM) * grip * 1000;
    if (this.hand.left_ms > 0) {
      this.now_rate += this.hand.rate;
      this.hand.left_ms--;
    }
    if (this.wall_cm !== null)
      this.wall_cm = Math.max(0, this.wall_cm - (((l + r) / 2) * Math.PI * WHEEL_CM * grip) / 360);
    return share;
  }
  rate = () => this.now_rate;
  distance = () => this.wall_cm ?? Infinity;
  pressed = () => this.down;
}

export class SimPeer implements Peer {
  private readonly body = new PlantBody();
  private readonly robot: Robot;
  private readonly board: Board;
  private readonly names: string[] = Array.from({ length: MAX_CONNS }, () => "");
  private readonly lines: string[] = [];
  private current: string;
  private tagged = false;
  private hangingUp: string | null = null;
  private nonces = 0;

  constructor(transport: "serial" | "tcp") {
    const tcp = transport === "tcp";
    this.robot = new Robot(this.body, () => RATED, tcp);
    const hal: Hal = Object.assign(this.robot, {
      // fixed, and another one for each connection
      random: (n: number) => Uint8Array.from({ length: n }, (_, i) => i + 16 * this.nonces).map((b) => b & 255),
      send: (conn: number, line: string) => {
        if (this.names[conn] !== this.hangingUp) this.say(conn, line);
        return true;
      },
      close: (conn: number) => {
        if (conn === SERIAL || !this.names[conn]) throw new Error("the board closed a connection that was not open");
        if (this.names[conn] !== this.hangingUp) this.say(conn, '{"ev":"closed"}');
        this.names[conn] = "";
      },
    });
    this.board = new Board(hal, tcp ? { ssid: "test", password: "", token: TEST_TOKEN, name: "car" } : null);
    this.names[SERIAL] = "serial";
    this.current = tcp ? "a" : "serial";
    if (tcp) this.connect("a");
  }
  private say(conn: number, line: string): void {
    this.lines.push(this.tagged ? `{"client":"${this.names[conn]}",${line.slice(1)}` : line);
  }
  private connect(name: string): void {
    const free = this.names.indexOf("");
    if (free < 0) throw new Error(`no free connection for client ${name}`);
    this.names[free] = name;
    this.board.onConnect(free);
    this.nonces++;
  }
  send(line: string): void {
    const conn = this.names.indexOf(this.current);
    if (conn >= 0) this.board.onLine(conn, line);
  }
  advance(ms: number): void {
    for (let i = 0; i < ms; i++) {
      this.robot.step();
      this.board.tick();
    }
  }
  world(json: string): void {
    for (const [key, v] of Object.entries(JSON.parse(json) as Fields)) {
      const b = this.body;
      if (key === "wall_cm") b.wall_cm = v as number | null;
      else if (key === "block") b.block = v as PlantBody["block"];
      else if (key === "unplugged") this.robot.unplugged = v as Robot["unplugged"];
      else if (key === "turn_by_hand_deg") b.turnByHand(v as number);
      else if (key === "gyro") this.robot.gyro = v as Robot["gyro"];
      else if (key === "slip") b.slip = v as number;
      else if (key === "pressed") b.down = v as boolean;
      else if (key === "client") {
        this.tagged = true;
        this.current = v as string;
        if (!this.names.includes(this.current)) this.connect(this.current);
      } else if (key === "hang_up") {
        this.hangingUp = v as string;
        this.board.onClosed(this.names.indexOf(this.hangingUp));
        this.hangingUp = null;
      } else throw new Error(`world.${key} is not something this plant has`);
    }
  }
  next(): string | null {
    return this.lines.shift() ?? null;
  }
}
