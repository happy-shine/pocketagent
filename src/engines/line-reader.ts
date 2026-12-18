import type { Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";

/**
 * Lines of an engine's JSON output. Unlike readline, it splits at "\n" only: JSON may hold U+2028 and U+2029 unescaped,
 * where readline would cut an event in two and lose it. It also keeps reading between turns and drops what comes then,
 * so that the output of work a CLI finished on its own is not taken for the reply to the next message.
 */
export class LineReader {
  private queue: string[] = [];
  private partial: string[] = [];
  // What comes before the first turn (a CLI's start-up event) belongs to it
  private active = true;
  // The line being received began between turns: all of it is dropped, also the part that comes during the next turn
  private idleLine = false;
  private ended = false;
  private wake?: () => void;

  constructor(stream: Readable, private onIdleLine?: (line: string) => void) {
    const decoder = new StringDecoder("utf8");
    stream.on("data", (chunk: Buffer | string) => {
      const pieces = (typeof chunk === "string" ? chunk : decoder.write(chunk)).split("\n");
      for (let i = 0; i < pieces.length; i++) {
        this.partial.push(pieces[i]);
        if (i < pieces.length - 1) this.endLine();
      }
    });
    const end = () => this.end();
    stream.once("end", end);
    stream.once("close", end);
    stream.once("error", end);
  }

  /** The lines from now until the output ends or the caller stops. */
  lines(): AsyncGenerator<string> {
    this.idleLine = !this.active && this.partial.some((piece) => piece.length > 0);
    this.active = true;
    return this.read();
  }

  /** Ends the output, e.g. once the process is gone while something it started still holds the pipe open. */
  end(): void {
    if (this.ended) return;
    this.endLine();
    this.ended = true;
    this.wake?.();
  }

  private endLine(): void {
    const line = this.partial.join("").trim();
    this.partial = [];
    const idle = !this.active || this.idleLine;
    this.idleLine = false;
    if (!line || this.ended) return;
    if (idle) {
      this.onIdleLine?.(line);
      return;
    }
    this.queue.push(line);
    this.wake?.();
  }

  private async *read(): AsyncGenerator<string> {
    try {
      while (true) {
        if (this.queue.length > 0) yield this.queue.shift()!;
        else if (this.ended) return;
        else await new Promise<void>((resolve) => (this.wake = resolve));
      }
    } finally {
      this.active = false;
      // Read but not consumed: the caller stopped at the end of its turn, so these came after it
      const unread = this.queue;
      this.queue = [];
      for (const line of unread) this.onIdleLine?.(line);
    }
  }
}
