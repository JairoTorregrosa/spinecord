// The board over Wi-Fi: one TCP connection, one JSON object a line (firmware/esp32/PROTOCOL.md).
import { Socket } from "node:net";
import { StringDecoder } from "node:string_decoder";
import type { LineTransport } from "./provider";
import { showAddress, type BoardAddress } from "./robot-file";

/** The board's longest line is 4096 bytes. */
const MAX_LINE = 4096;
const CONNECT_MS = 5000;

const WHY: Record<string, string> = {
  ECONNREFUSED:
    "refused: a computer is there and nothing listens. The board has no token yet, or this is not its address",
  ENOTFOUND: "that name is not known: use the board's IP address (it says it over USB)",
  EAI_AGAIN: "that name is not known: use the board's IP address (it says it over USB)",
  EHOSTUNREACH: "nothing answers there: is the board on, and on this computer's network?",
  ENETUNREACH: "this computer has no way there: is it on the board's network?",
  ECONNRESET: "the connection was reset",
  EPIPE: "the connection broke",
};
const why = (e: NodeJS.ErrnoException) => WHY[e.code ?? ""] ?? e.message;

export class TcpLineTransport implements LineTransport {
  private socket: Socket | null = null;
  private end: (reason: string) => void = () => {};
  private lineCb: (line: string) => void = () => {};
  private closeCb: (reason: string) => void = () => {};
  constructor(
    private readonly to: BoardAddress,
    private readonly connectMs = CONNECT_MS,
  ) {}
  onLine(cb: (line: string) => void): void {
    this.lineCb = cb;
  }
  onClose(cb: (reason: string) => void): void {
    this.closeCb = cb;
  }
  open(): Promise<void> {
    if (this.socket) return Promise.reject(new Error("the connection is open already"));
    const socket = new Socket();
    this.socket = socket;
    const at = showAddress(this.to);
    return new Promise((resolve, reject) => {
      let open = false;
      let reason = "the other side closed it";
      const end = (text: string) => {
        if (this.socket !== socket) return;
        this.socket = null;
        clearTimeout(timer);
        socket.destroy();
        if (open) this.closeCb(text);
        else reject(new Error(`no connection to ${at}: ${text}`));
      };
      this.end = end;
      const timer = setTimeout(
        () => end(`no answer in ${this.connectMs} ms: is the board on, and on this computer's network?`),
        this.connectMs,
      );
      socket.on("connect", () => {
        open = true;
        clearTimeout(timer);
        socket.setNoDelay(true); // a stop does not wait for company
        resolve();
      });
      const decoder = new StringDecoder("utf8");
      let rest = "";
      socket.on("data", (chunk) => {
        const lines = (rest + decoder.write(chunk)).split("\n");
        rest = lines.pop()!;
        for (const line of [...lines, rest])
          if (Buffer.byteLength(line) > MAX_LINE) return end("what answers there does not speak lines");
        for (const line of lines) if (line.trim() && this.socket === socket) this.lineCb(line);
      });
      socket.on("error", (e) => (reason = why(e)));
      socket.on("close", () => end(reason));
      socket.on("end", () => end(reason));
      socket.connect(this.to.port, this.to.host);
    });
  }
  send(line: string): void {
    if (!this.socket || this.socket.connecting) throw new Error("the connection is closed");
    this.socket.write(`${line}\n`);
  }
  async close(): Promise<void> {
    this.end("closed here");
  }
}
