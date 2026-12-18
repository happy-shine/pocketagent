import { mkdirSync, appendFileSync, openSync, fstatSync, readSync, closeSync } from "node:fs";
import { join } from "node:path";

export interface StoredMessage {
  id: string;
  ts: number;
  sender: string;
  senderId: string;
  text: string;
  media?: string[];
  replyToId?: string;
  replyToSender?: string;
  replyToText?: string;
  // Forum topic of a Telegram group the message was posted in
  threadId?: string;
}

/** A later line about a message already in the file: its edited text, or that it was deleted. */
interface MessageChange {
  id: string;
  op: "edit" | "delete";
  text?: string;
}

export interface MessageQueryOptions {
  chatId: string;
  since?: number;
  until?: number;
  limit?: number;
  sender?: string;
  search?: string;
}

const DEDUP_WINDOW = 500;
const TAIL_CHUNK_BYTES = 64 * 1024;

/**
 * The last `count` lines of a file, read from its end: a busy group's file grows without bound, and every turn
 * needs only its latest lines. Empty if there is no such file.
 */
function lastLines(path: string, count: number): string[] {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch {
    return [];
  }
  try {
    const chunks: Buffer[] = [];
    let start = fstatSync(fd).size;
    // One line break more than lines wanted: the one before the first of them shows that it is whole
    for (let breaks = 0; start > 0 && breaks <= count; ) {
      const size = Math.min(TAIL_CHUNK_BYTES, start);
      const chunk = Buffer.alloc(size);
      start -= size;
      const read = readSync(fd, chunk, 0, size, start);
      for (let i = 0; i < read; i++) if (chunk[i] === 0x0a) breaks++;
      chunks.unshift(chunk.subarray(0, read));
    }
    // Decoded as a whole: a chunk may begin in the middle of a character, a line break never lies inside one
    let tail = Buffer.concat(chunks);
    if (start > 0) tail = tail.subarray(tail.indexOf(0x0a) + 1);
    return tail.toString("utf-8").split("\n").filter(Boolean).slice(-count);
  } finally {
    closeSync(fd);
  }
}

export class MessageStore {
  private dir: string;
  private recentIds = new Map<string, Set<string>>();

  constructor(dataDir: string) {
    this.dir = join(dataDir, "messages");
    mkdirSync(this.dir, { recursive: true });
  }

  append(chatId: string, msg: StoredMessage): boolean {
    let seen = this.recentIds.get(chatId);
    if (!seen) {
      seen = new Set();
      this.recentIds.set(chatId, seen);
    }
    if (seen.has(msg.id)) return false;
    seen.add(msg.id);
    if (seen.size > DEDUP_WINDOW) {
      const first = seen.values().next().value;
      if (first !== undefined) seen.delete(first);
    }

    this.write(chatId, msg);
    return true;
  }

  /** Records the new text of a message that was edited; readers see the message with it, in its old place. */
  edit(chatId: string, id: string, text: string): void {
    this.write(chatId, { id, op: "edit", text } satisfies MessageChange);
  }

  /** Records that a message was deleted; readers no longer see it. */
  remove(chatId: string, id: string): void {
    this.write(chatId, { id, op: "delete" } satisfies MessageChange);
  }

  /**
   * The latest messages of a chat. With `topic`, only those of that forum topic (`threadId` undefined: outside any
   * topic): the other topics of a busy group must not push a topic's own messages out of the window.
   */
  getRecent(chatId: string, limit = 50, topic?: { threadId: string | undefined }): StoredMessage[] {
    // Edits and deletions take lines too; read past them so `limit` messages remain
    const lines = lastLines(this.pathFor(chatId), limit * (topic ? 20 : 2));
    const messages = new Map<string, StoredMessage>();
    for (const line of lines) {
      let entry: StoredMessage | MessageChange;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      if (topic && !("op" in entry) && entry.threadId !== topic.threadId) continue;
      if ("op" in entry) {
        const msg = messages.get(entry.id);
        if (entry.op === "delete") messages.delete(entry.id);
        else if (msg && typeof entry.text === "string") messages.set(entry.id, { ...msg, text: entry.text });
      } else if (!messages.has(entry.id)) {
        messages.set(entry.id, entry);
      }
    }
    return [...messages.values()].slice(-limit);
  }

  /** A recent message by id, if it is still in the store. */
  find(chatId: string, id: string): StoredMessage | undefined {
    return this.getRecent(chatId, 200).find((m) => m.id === id);
  }

  query(opts: MessageQueryOptions): StoredMessage[] {
    const all = this.getRecent(opts.chatId, 1000);
    return all.filter((m) => {
      if (opts.since && m.ts * 1000 < opts.since) return false;
      if (opts.until && m.ts * 1000 > opts.until) return false;
      if (opts.sender && !m.sender.toLowerCase().includes(opts.sender.toLowerCase())) return false;
      if (opts.search && !m.text.toLowerCase().includes(opts.search.toLowerCase())) return false;
      return true;
    }).slice(-(opts.limit ?? 50));
  }

  private write(chatId: string, entry: StoredMessage | MessageChange): void {
    appendFileSync(this.pathFor(chatId), JSON.stringify(entry) + "\n");
  }

  /** Chat ids are numbers on both platforms; one that reaches here through the API must not name another file. */
  private pathFor(chatId: string): string {
    return join(this.dir, `${chatId.replace(/[^A-Za-z0-9_-]/g, "_")}.jsonl`);
  }
}
