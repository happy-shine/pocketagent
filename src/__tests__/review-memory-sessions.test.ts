import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import type { MemoryConfig } from "../config/schema.js";
import { MemoryAutopilot, applyMemoryOps, type SideRunner } from "../memory/auto.js";
import {
  MAX_INDEX_LINES,
  MEMORY_INDEX,
  MEMORY_TRASH,
  deleteMemoryFile,
  isMemoryFileName,
  listMemoryFiles,
  loadMemorySnapshot,
  pruneMemoryTrash,
  readIndex,
  repairIndex,
} from "../memory/store.js";
import { MemoryWriter } from "../memory/writer.js";
import { buildContextHandoverPrimer, buildContextUpdate, getDeltaTurnsForEngine } from "../sessions/handover.js";
import { clearHandoverNote, readHandoverNote, saveHandoverNote } from "../sessions/handover-note.js";
import { MessageStore, type StoredMessage } from "../sessions/message-store.js";
import { sessionLabel, stripReplyPrefix, titleFromMessage } from "../sessions/title.js";
import type { Session, SessionHistoryItem } from "../sessions/types.js";
import { SkillRegistry } from "../skills/registry.js";

const log = pino({ level: "silent" });
const DAY = 86_400_000;

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "pa-review-ms-"));
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

const memo = (name: string, description: string, body = `Body of ${name}.`, type = "reference") =>
  `---\nname: ${name}\ndescription: ${description}\nmetadata:\n  type: ${type}\n---\n\n${body}\n`;

const settings = (over: Partial<MemoryConfig["auto"]> = {}): MemoryConfig => ({
  enabled: true,
  nativeEngineMemory: false,
  auto: {
    enabled: true,
    idleSeconds: 60,
    maxPendingTurns: 12,
    timeoutMinutes: 5,
    consolidateHours: 24,
    consolidateMinMemories: 6,
    ...over,
  },
  recall: { enabled: true, maxPerTurn: 3, maxChars: 1500 },
});

let turnSeq = 0;
const turn = (role: SessionHistoryItem["role"], text: string, extra: Partial<SessionHistoryItem> = {}): SessionHistoryItem => ({
  id: `t${++turnSeq}`,
  ts: Date.UTC(2026, 9, 20, 12, 0, turnSeq),
  role,
  text,
  ...extra,
});

const session = (turns: SessionHistoryItem[], extra: Partial<Session> = {}): Session => ({
  sessionId: "s1",
  chatId: "chatA",
  channelType: "discord",
  activeEngine: "claude",
  createdAt: 0,
  lastActiveAt: 0,
  isActive: true,
  sessionNum: 1,
  turns,
  ...extra,
});

const reply = (memories: unknown[]) => JSON.stringify({ memories });
const ref = { botId: "bot1", chatId: "chatA", channelType: "discord" };

describe("memory upkeep: files the chat's agent named its own way", () => {
  it("updates and deletes an existing file with underscores or capitals, but creates only kebab-case ones", () => {
    const store = new MemoryWriter(dir);
    expect(isMemoryFileName("feedback_no_emoji.md")).toBe(true);
    store.create("chat", ref, "feedback_no_emoji.md", memo("no-emoji", "uses emoji sparingly"));
    store.create("chat", ref, "Old.Notes.md", memo("old-notes", "to be merged"));

    const res = applyMemoryOps(store, ref, [
      { action: "write", file: "feedback_no_emoji.md", content: memo("no-emoji", "never uses emoji") },
      { action: "delete", file: "Old.Notes.md", reason: "merged" },
    ]);
    expect(res).toEqual({ written: ["feedback_no_emoji.md"], deleted: ["Old.Notes.md"], skipped: [] });
    expect(applyMemoryOps(store, ref, [{ action: "write", file: "brand_new.md", content: memo("brand-new", "x") }]).skipped).toEqual([
      { file: "brand_new.md", why: "file names are short kebab-case .md names" },
    ]);
    expect(store.readText("chat", ref, "feedback_no_emoji.md")).toContain("never uses emoji");
    expect(store.list("chat", ref).map((e) => e.file)).toEqual(["feedback_no_emoji.md"]);
    expect(readFileSync(join(store.scopeDir("chat", ref), MEMORY_INDEX), "utf-8")).toBe("- [no-emoji](feedback_no_emoji.md) — never uses emoji\n");
  });
});

describe("memory upkeep: when reviews run", () => {
  let store: MemoryWriter;
  beforeEach(() => {
    store = new MemoryWriter(dir);
  });

  const pilot = (
    s: Session,
    runSide: SideRunner,
    config = settings(),
    extra: { now?: () => number; isBusy?: (session: Session) => boolean } = {},
  ) =>
    new MemoryAutopilot({
      store,
      botId: "bot1",
      log,
      settings: () => config,
      timezone: () => "UTC",
      runSide,
      findSession: (id) => (id === s.sessionId ? s : undefined),
      saveCursor: async (sess, id) => {
        sess.memoryCursor = id;
      },
      ...extra,
    });

  it("waits longer after every failed review instead of retrying on each turn, and forgets that once one works", async () => {
    vi.useFakeTimers();
    const s = session([turn("user", "remember this")]);
    let fail = true;
    let runs = 0;
    // One waiting turn is enough for a review at once: the state in which every turn used to start a failing run
    const p = pilot(s, async () => {
      runs++;
      if (fail) throw new Error("engine down");
      return reply([]);
    }, settings({ maxPendingTurns: 1, consolidateMinMemories: 99 }));
    const nextTurn = () => {
      s.turns.push(turn("user", "more"));
      p.noteTurn(s);
    };

    p.noteTurn(s);
    await vi.advanceTimersByTimeAsync(0);
    expect(runs).toBe(1);

    nextTurn();
    nextTurn();
    await vi.advanceTimersByTimeAsync(4 * 60_000);
    expect(runs).toBe(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(runs).toBe(2);

    // Twice in a row: ten minutes now
    nextTurn();
    await vi.advanceTimersByTimeAsync(9 * 60_000);
    expect(runs).toBe(2);
    fail = false;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(runs).toBe(3);
    expect(s.memoryCursor).toBe(s.turns.at(-1)!.id);

    nextTurn();
    await vi.advanceTimersByTimeAsync(0);
    expect(runs).toBe(4);
    p.stop();
  });

  it("does not repeat a failing consolidation after every review", async () => {
    for (let i = 0; i < 6; i++) store.create("chat", ref, `m${i}.md`, memo(`m${i}`, `fact ${i}`));
    let now = Date.UTC(2026, 9, 20);
    let fail = true;
    const purposes: string[] = [];
    const s = session([turn("user", "one")]);
    const p = pilot(s, async (run) => {
      purposes.push(run.purpose);
      if (run.purpose === "consolidate" && fail) throw new Error("engine down");
      return reply([]);
    }, settings(), { now: () => now });
    const reviewAfter = async (ms: number) => {
      now += ms;
      s.turns.push(turn("user", "next"));
      await p.review("s1");
    };

    await p.review("s1");
    expect(purposes).toEqual(["review", "consolidate"]);
    // The review itself worked, so its cursor moved
    expect(s.memoryCursor).toBe(s.turns.at(-1)!.id);

    await reviewAfter(60_000);
    expect(purposes).toEqual(["review", "consolidate", "review"]);
    await reviewAfter(5 * 60_000);
    expect(purposes.slice(3)).toEqual(["review", "consolidate"]);
    await reviewAfter(6 * 60_000);
    expect(purposes.slice(5)).toEqual(["review"]);

    fail = false;
    await reviewAfter(10 * 60_000);
    expect(purposes.slice(6)).toEqual(["review", "consolidate"]);
    // Back to once a day
    await reviewAfter(3_600_000);
    expect(purposes.slice(8)).toEqual(["review"]);
  });

  it("does not review a session in the middle of a turn", async () => {
    vi.useFakeTimers();
    const s = session([turn("user", "a"), turn("assistant", "b")]);
    let busy = false;
    const runs: string[] = [];
    const config = settings({ idleSeconds: 60, maxPendingTurns: 3, consolidateMinMemories: 99 });
    const p = pilot(s, async (run) => {
      runs.push(run.prompt);
      return reply([]);
    }, config, { isBusy: (sess) => sess === s && busy });

    p.noteTurn(s);
    // 20 s later the next turn starts and takes minutes
    await vi.advanceTimersByTimeAsync(20_000);
    s.turns.push(turn("user", "a long task"));
    busy = true;
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(runs).toEqual([]);

    s.turns.push(turn("assistant", "the outcome"));
    busy = false;
    p.noteTurn(s);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toContain("the outcome");

    // A turn that fails ends without a noteTurn: the review still comes, once the chat is quiet
    s.turns.push(turn("user", "c"), turn("assistant", "d"));
    p.noteTurn(s);
    s.turns.push(turn("user", "this one fails"));
    busy = true;
    await vi.advanceTimersByTimeAsync(90_000);
    busy = false;
    expect(runs).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(runs).toHaveLength(2);

    // Many turns waiting: not after the quiet period, but as soon as the turn is over
    s.turns.push(turn("user", "e"), turn("user", "f"), turn("user", "g"));
    busy = true;
    p.noteTurn(s);
    await vi.advanceTimersByTimeAsync(12_000);
    expect(runs).toHaveLength(2);
    busy = false;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(runs).toHaveLength(3);
    p.stop();
  });

  it("tidies index and trash once per interval, also for a chat with too few memories to consolidate", async () => {
    store.create("chat", ref, "kept.md", memo("kept", "still here"));
    const chatDir = store.scopeDir("chat", ref);
    const botDir = store.scopeDir("bot", ref);
    writeFileSync(join(chatDir, "by-hand.md"), memo("by-hand", "written without an index line"));
    appendFileSync(join(chatDir, MEMORY_INDEX), "- [Gone](gone.md) — its file was deleted by hand\n");
    mkdirSync(join(chatDir, MEMORY_TRASH), { recursive: true });
    mkdirSync(join(botDir, MEMORY_TRASH), { recursive: true });
    const now = Date.now();
    const day = (ago: number) => new Date(now - ago * DAY).toISOString().slice(0, 10);
    writeFileSync(join(chatDir, MEMORY_TRASH, `${day(40)}-old.md`), "x");
    writeFileSync(join(chatDir, MEMORY_TRASH, `${day(3)}-recent.md`), "x");
    writeFileSync(join(botDir, MEMORY_TRASH, `${day(31)}-old.md`), "x");

    const purposes: string[] = [];
    const s = session([turn("user", "hi")]);
    const p = pilot(s, async (run) => {
      purposes.push(run.purpose);
      return reply([]);
    });
    await p.review("s1");
    expect(purposes).toEqual(["review"]);
    const index = readFileSync(join(chatDir, MEMORY_INDEX), "utf-8");
    expect(index).toBe("- [kept](kept.md) — still here\n- [by-hand](by-hand.md) — written without an index line\n");
    expect(readdirSync(join(chatDir, MEMORY_TRASH))).toEqual([`${day(3)}-recent.md`]);
    expect(readdirSync(join(botDir, MEMORY_TRASH))).toEqual([]);

    // Not again right away: the chat's agent may be halfway through writing a memory and its line
    writeFileSync(join(chatDir, "later.md"), memo("later", "x"));
    s.turns.push(turn("user", "again"));
    await p.review("s1");
    expect(readFileSync(join(chatDir, MEMORY_INDEX), "utf-8")).toBe(index);
  });
});

describe("memory store: trash", () => {
  it("keeps deleted memories in .trash, out of every listing, and prunes them after 30 days", () => {
    const store = new MemoryWriter(dir);
    const chatDir = store.scopeDir("chat", ref);
    const now = Date.UTC(2026, 9, 20, 15);
    store.create("chat", ref, "a.md", memo("a", "first version"));
    expect(deleteMemoryFile(chatDir, "a.md", now)).toBe(true);
    expect(existsSync(join(chatDir, "a.md"))).toBe(false);
    expect(readFileSync(join(chatDir, MEMORY_TRASH, "2026-10-20-a.md"), "utf-8")).toContain("first version");

    // The same name again that day: the earlier version is not overwritten
    store.create("chat", ref, "a.md", memo("a", "second version"));
    expect(deleteMemoryFile(chatDir, "a.md", now)).toBe(true);
    expect(readdirSync(join(chatDir, MEMORY_TRASH)).sort()).toEqual(["2026-10-20-2-a.md", "2026-10-20-a.md"]);
    expect(readFileSync(join(chatDir, MEMORY_TRASH, "2026-10-20-a.md"), "utf-8")).toContain("first version");

    store.create("chat", ref, "b.md", memo("b", "stays"));
    expect(isMemoryFileName(MEMORY_TRASH)).toBe(false);
    expect(listMemoryFiles(chatDir).map((f) => f.file)).toEqual(["b.md"]);
    expect(store.list("chat", ref).map((e) => e.file)).toEqual(["b.md"]);
    expect(readIndex(chatDir).text).toBe("- [b](b.md) — stays");
    expect(repairIndex(chatDir)).toEqual({ dropped: [], added: [] });
    const snapshot = loadMemorySnapshot(dir, { ...ref, isGroup: false });
    expect(snapshot.chat.files?.map((f) => f.file)).toEqual(["b.md"]);
    expect(snapshot.chat.omittedFiles).toEqual([]);

    expect(pruneMemoryTrash(chatDir, now + 30 * DAY)).toEqual([]);
    expect(pruneMemoryTrash(chatDir, now + 31 * DAY).sort()).toEqual(["2026-10-20-2-a.md", "2026-10-20-a.md"]);
    expect(readdirSync(join(chatDir, MEMORY_TRASH))).toEqual([]);
  });

  it("keeps what the review tidied away, but not what was to be forgotten", () => {
    const store = new MemoryWriter(dir);
    // The agents can read the whole store, so "forget this" and "this is private" must not leave a copy in it
    for (const reason of ["user_request", "privacy"]) {
      store.create("bot", ref, "role.md", memo("role", "quant"));
      store.delete("bot", ref, "role.md", reason);
      expect(existsSync(join(store.scopeDir("bot", ref), "role.md"))).toBe(false);
      expect(existsSync(join(store.scopeDir("bot", ref), MEMORY_TRASH))).toBe(false);
    }
    expect(store.tombstones("bot", ref).map((t) => t.reason)).toEqual(["user_request", "privacy"]);

    store.create("chat", ref, "thesis.md", memo("thesis", "long KORU"));
    expect(applyMemoryOps(store, ref, [{ action: "delete", file: "thesis.md", reason: "obsolete" }]).deleted).toEqual(["thesis.md"]);
    const [kept] = readdirSync(join(store.scopeDir("chat", ref), MEMORY_TRASH));
    expect(readFileSync(join(store.scopeDir("chat", ref), MEMORY_TRASH, kept), "utf-8")).toContain("long KORU");
  });

  it("does not move a file out of the store through a .trash that is a link", () => {
    const store = new MemoryWriter(dir);
    const chatDir = store.scopeDir("chat", ref);
    store.create("chat", ref, "a.md", memo("a", "x"));
    const outside = join(dir, "outside");
    mkdirSync(outside);
    symlinkSync(outside, join(chatDir, MEMORY_TRASH), "dir");
    expect(deleteMemoryFile(chatDir, "a.md")).toBe(true);
    expect(existsSync(join(chatDir, "a.md"))).toBe(false);
    expect(readdirSync(outside)).toEqual([]);
    expect(pruneMemoryTrash(chatDir)).toEqual([]);
  });
});

describe("memory store: index", () => {
  it("drops lines whose file is gone and adds lines for files without one, leaving the rest alone", () => {
    const mdir = join(dir, "m");
    mkdirSync(mdir);
    writeFileSync(join(mdir, "a.md"), memo("a", "about a"));
    writeFileSync(join(mdir, "old.md"), memo("old-one", "written first"));
    writeFileSync(join(mdir, "new.md"), memo("new-one", "written last"));
    utimesSync(join(mdir, "old.md"), new Date(1_000_000_000_000), new Date(1_000_000_000_000));
    writeFileSync(
      join(mdir, MEMORY_INDEX),
      "# Index\n- [A](./a.md) — about a\n- [Gone](gone.md) — deleted by hand\n- see [the docs](https://example.com/x.md) and notes.txt\n\n",
    );

    expect(repairIndex(mdir)).toEqual({ dropped: ["gone.md"], added: ["old.md", "new.md"] });
    expect(readFileSync(join(mdir, MEMORY_INDEX), "utf-8")).toBe(
      "# Index\n- [A](./a.md) — about a\n- see [the docs](https://example.com/x.md) and notes.txt\n" +
        "- [old-one](old.md) — written first\n- [new-one](new.md) — written last\n",
    );
    // Nothing to do: the file is not written again
    const before = lstatSync(join(mdir, MEMORY_INDEX)).mtimeMs;
    expect(repairIndex(mdir)).toEqual({ dropped: [], added: [] });
    expect(lstatSync(join(mdir, MEMORY_INDEX)).mtimeMs).toBe(before);

    // No index at all, and a store without anything
    rmSync(join(mdir, MEMORY_INDEX));
    expect(repairIndex(mdir).added).toEqual(["old.md", "a.md", "new.md"]);
    expect(repairIndex(join(dir, "missing"))).toEqual({ dropped: [], added: [] });
    expect(existsSync(join(dir, "missing"))).toBe(false);
  });

  it("does not write through an index that is a link", () => {
    const mdir = join(dir, "m");
    mkdirSync(mdir);
    writeFileSync(join(mdir, "a.md"), memo("a", "about a"));
    const outside = join(dir, "outside.txt");
    writeFileSync(outside, "untouched");
    symlinkSync(outside, join(mdir, MEMORY_INDEX));
    expect(repairIndex(mdir)).toEqual({ dropped: [], added: [] });
    expect(readFileSync(outside, "utf-8")).toBe("untouched");
  });

  it("shows the newest lines of an index that is too long, as the writer adds them at the end", () => {
    const store = new MemoryWriter(dir);
    for (let i = 0; i < MAX_INDEX_LINES + 5; i++) store.create("chat", ref, `m${i}.md`, memo(`m${i}`, `fact ${i}`));
    const index = readIndex(store.scopeDir("chat", ref));
    expect(index.truncated).toBe(true);
    expect(index.lines).toBe(MAX_INDEX_LINES + 5);
    expect(index.text).toContain(`(m${MAX_INDEX_LINES + 4}.md)`);
    expect(index.text).not.toContain("(m4.md)");
    expect(index.text.split("\n")[0]).toBe("- [m5](m5.md) — fact 5");
    expect(index.text).toContain("the 5 oldest lines were left out");
  });
});

describe("reply quotes in session history", () => {
  // As historyTextOf in bot-instance.ts records a reply
  const replied = (who: string, quote: string, text: string) => `[In reply to ${who}: ${quote}]\n${text}`;
  // As formatMessage in bot-instance.ts puts the same message into the prompt
  const prompted = (who: string, quote: string, text: string) =>
    `[2026-10-20 12:00:00] shine:\n[In reply to ${who}]:\n${quote.split("\n").map((l) => `> ${l}`).join("\n")}\n\n${text}`;

  it("leaves the message being sent out of the primer when the quoted message holds a bracket at a line end", () => {
    const quote = "see [docs]\nand more";
    const s = session([
      turn("user", "first question", { author: "shine" }),
      turn("assistant", quote, { engine: "claude" }),
      turn("user", replied("Atri", quote, "what does that page say about limits?"), { author: "shine" }),
    ], { lastEngine: "claude", activeEngine: "codex" });
    const primer = buildContextHandoverPrimer(s, "codex", "/w", undefined, prompted("Atri", quote, "what does that page say about limits?"))!;
    expect(primer).toContain("first question");
    expect(primer).not.toContain("what does that page say about limits?");
    expect(getDeltaTurnsForEngine(s, "codex", prompted("Atri", quote, "what does that page say about limits?"))).toHaveLength(2);

    // Another prompt (a scheduled task, say) does not hide that turn
    expect(buildContextHandoverPrimer(s, "codex", "/w", undefined, "Run the daily report")).toContain("what does that page say about limits?");
  });

  it("names a session after the reply, not after the end of the quote", () => {
    const text = replied("Atri", "see [docs]\nand more", "what does that page say about limits?");
    expect(titleFromMessage(text)).toBe("what does that page say about limits?");
    expect(sessionLabel(session([turn("user", text)]))).toBe("what does that page say about limits?");
    expect(titleFromMessage(replied("Atri", "[Photo]", "describe this picture"))).toBe("describe this picture");
    expect(titleFromMessage("no reply here, just [brackets]\nand a second line")).toBe("no reply here, just [brackets]");
    expect(stripReplyPrefix("[In reply to nobody, typed by hand")).toBe("[In reply to nobody, typed by hand");
  });

  it("is exact when the turn says how long the quote is", () => {
    const body = "compare [a]\nwith [b]\nplease";
    const text = replied("Atri", "see [docs]\nand more", body);
    const replyPrefix = text.length - body.length;
    expect(stripReplyPrefix(text)).toBe("please");
    expect(stripReplyPrefix(text, replyPrefix)).toBe(body);
    expect(titleFromMessage(text, replyPrefix)).toBe("compare [a]");
    const withLength = { ...turn("user", text), replyPrefix };
    expect(sessionLabel(session([withLength]))).toBe("compare [a]");

    const s = session([turn("assistant", "earlier", { engine: "claude" }), withLength], { lastEngine: "claude" });
    expect(buildContextHandoverPrimer(s, "codex", "/w", undefined, `[ts] shine:\n${body}`)).not.toContain("please");
  });
});

describe("handover between engines", () => {
  const note = "Open task: migrate the billing tables. Decided to keep the old ids. Tried a dump, too slow.";

  it("keeps a handover note however old it is, unless it is from before the session", () => {
    const w = join(dir, "w");
    expect(saveHandoverNote(w, note)).toBe(true);
    const path = join(w, ".agents", "pocketagent-handover.md");
    const s = session([turn("user", "before the rotation"), turn("assistant", "answer", { engine: "agy" })], { lastEngine: "agy" });
    const oldest = s.turns[0].ts;

    utimesSync(path, new Date(oldest + 60_000), new Date(oldest + 60_000));
    expect(buildContextHandoverPrimer(s, "agy", w)).toContain(note);

    // Weeks later every message shown is newer than the note, which is then the only account of what came before
    utimesSync(path, new Date(oldest - 21 * DAY), new Date(oldest - 21 * DAY));
    expect(buildContextHandoverPrimer(s, "claude", w)).toContain(note);

    // A note left in a workspace by an earlier session says nothing about this one
    const later = { ...s, createdAt: oldest - DAY };
    const primer = buildContextHandoverPrimer(later, "claude", w)!;
    expect(primer).not.toContain("Handover note");
    expect(primer).toContain("before the rotation");
    expect(readHandoverNote(w)?.text).toBe(note);

    clearHandoverNote(w);
    expect(readHandoverNote(w)).toBeUndefined();
    clearHandoverNote(join(dir, "no-such-workspace"));
  });

  it("caps, labels and redacts what an engine missed while another ran the session", () => {
    const token = `sk-ant-api03-${"b".repeat(40)}`;
    const turns: SessionHistoryItem[] = [turn("user", "start"), turn("assistant", "claude's answer", { engine: "claude" })];
    for (let i = 0; i < 20; i++) {
      turns.push(turn("user", `question ${i} ${"q".repeat(2000)}`, { author: i % 2 ? "Bob" : "Alice" }));
      turns.push(turn("assistant", `answer ${i}`, { engine: "codex" }));
    }
    turns.push(turn("system", "Scheduled task finished"));
    turns.push(turn("user", `my key is ${token} ${"k".repeat(5000)}`, { author: "Alice" }));
    turns.push(turn("assistant", "do not paste keys", { engine: "codex" }));
    const s = session(turns, { lastEngine: "codex" });

    const delta = getDeltaTurnsForEngine(s, "claude");
    expect(delta).toHaveLength(8);
    expect(delta.at(-1)!.text).toBe("do not paste keys");
    expect(delta[0].text.length).toBeLessThan(900);
    expect(delta.at(-2)!.text.length).toBeLessThan(4100);
    expect(delta.map((t) => t.text).join("\n")).not.toContain(token);
    // The session's own history is not changed by this
    expect(s.turns.at(-2)!.text).toContain(token);

    const update = buildContextUpdate(s, "claude")!;
    expect(update.split("\n")[0]).toBe("[Context Update while you were away]");
    expect(update).toContain("[35 earlier messages are left out]");
    expect(update).toContain("[User (Bob)]: question 19");
    expect(update).toContain("[Assistant (codex)]: answer 19");
    expect(update).toContain("[System]: Scheduled task finished");
    expect(update).toContain("[User (Alice)]: my key is [REDACTED]");
    expect(update).not.toContain(token);
    expect(update.length).toBeLessThan(3 * 4100 + 5 * 900 + 200);

    expect(buildContextUpdate(session([turn("user", "q"), turn("assistant", "a", { engine: "claude" })]), "claude")).toBeNull();

    const w = join(dir, "w");
    saveHandoverNote(w, `${note} Token: ${token}`);
    const primer = buildContextHandoverPrimer(s, "grok", w)!;
    expect(primer).toContain("[REDACTED]");
    expect(primer).not.toContain(token);
  });
});

describe("message store", () => {
  const msg = (id: number, text: string, extra: Partial<StoredMessage> = {}): StoredMessage => ({ id: String(id), ts: id, sender: "u", senderId: "1", text, ...extra });

  it("reads the latest messages from the end of a long file, whole lines and whole characters", () => {
    const store = new MessageStore(dir);
    const path = join(dir, "messages", "g.jsonl");
    // Lines of many lengths, in three-byte characters: chunk borders fall inside lines and inside characters
    const text = (i: number) => `消息${i}:` + "记".repeat((i * 37) % 900);
    let all = "";
    for (let i = 1; i <= 3000; i++) all += JSON.stringify(msg(i, text(i))) + "\n";
    writeFileSync(path, all);
    expect(Buffer.byteLength(all)).toBeGreaterThan(20 * 64 * 1024);

    for (const limit of [1, 7, 50, 333]) {
      const got = store.getRecent("g", limit);
      expect(got.map((m) => m.id)).toEqual(Array.from({ length: limit }, (_, k) => String(3000 - limit + 1 + k)));
      expect(got.every((m) => m.text === text(Number(m.id)))).toBe(true);
    }
    expect(store.find("g", "2990")?.text).toBe(text(2990));
    expect(store.find("g", "5")).toBeUndefined();
    expect(store.query({ chatId: "g", search: "消息2999:", limit: 5 }).map((m) => m.id)).toEqual(["2999"]);

    // More asked for than there is: the first line is not taken for a partial one
    expect(store.getRecent("g", 5000)).toHaveLength(3000);
    expect(store.getRecent("g", 5000)[0].id).toBe("1");
  });

  it("still applies edits and deletions, and reads a short or missing file", () => {
    const store = new MessageStore(dir);
    expect(store.getRecent("none")).toEqual([]);
    for (let i = 1; i <= 5; i++) store.append("c", msg(i, `m${i}`));
    store.edit("c", "4", "m4 edited");
    store.remove("c", "5");
    expect(store.getRecent("c", 3).map((m) => m.text)).toEqual(["m2", "m3", "m4 edited"]);
    // A line that is being written has no line break yet
    appendFileSync(join(dir, "messages", "c.jsonl"), JSON.stringify(msg(6, "m6")));
    expect(store.getRecent("c", 4).map((m) => m.text)).toEqual(["m2", "m3", "m4 edited", "m6"]);
  });
});

describe("skill sync and the user's own links", () => {
  const skill = (path: string, body: string) => {
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, "SKILL.md"), `---\nname: x\n---\n${body}`);
  };
  const registry = () => new SkillRegistry({
    hubDir: join(dir, "hub"), agySkillsDir: join(dir, "agy"), claudeSkillsDir: join(dir, "claude"),
    codexSkillsDir: join(dir, "codex"), grokSkillsDir: join(dir, "grok"),
  });

  it("links the hub to a checkout the user linked, so that later edits there are seen", () => {
    const checkout = join(dir, "dev", "foo");
    skill(checkout, "v1");
    mkdirSync(join(dir, "claude"), { recursive: true });
    symlinkSync(checkout, join(dir, "claude", "foo"), "dir");
    const r = registry();
    r.sync();
    r.sync();
    expect(readlinkSync(join(dir, "claude", "foo"))).toBe(checkout);
    expect(lstatSync(join(dir, "hub", "foo")).isSymbolicLink()).toBe(true);

    writeFileSync(join(checkout, "SKILL.md"), "---\nname: x\n---\nv2");
    for (const cli of ["hub", "claude", "codex", "agy", "grok"]) {
      expect(readFileSync(join(dir, cli, "foo", "SKILL.md"), "utf-8")).toContain("v2");
    }
    expect(r.list().map((s) => s.synced)).toEqual([{ agy: true, claude: true, codex: true, grok: true }]);

    // Deleting the skill unlinks it everywhere and leaves the checkout alone
    expect(r.deleteSkill("foo")).toBe(true);
    expect(readdirSync(join(dir, "claude"))).toEqual([]);
    expect(readFileSync(join(checkout, "SKILL.md"), "utf-8")).toContain("v2");
  });

  it("leaves a link of the user's that has the name of a hub skill, also when its target is missing", () => {
    skill(join(dir, "hub", "foo"), "hub version");
    skill(join(dir, "hub", "bar"), "hub bar");
    skill(join(dir, "dev", "foo"), "my own version");
    mkdirSync(join(dir, "claude"), { recursive: true });
    mkdirSync(join(dir, "codex"), { recursive: true });
    symlinkSync(join(dir, "dev", "foo"), join(dir, "claude", "foo"), "dir");
    symlinkSync("/Volumes/not-mounted/foo", join(dir, "codex", "foo"), "dir");
    // A link of ours that points at the wrong hub entry is put right
    symlinkSync(join(dir, "hub", "foo"), join(dir, "codex", "bar"), "dir");

    const r = registry();
    r.sync();
    r.sync();
    expect(readlinkSync(join(dir, "claude", "foo"))).toBe(join(dir, "dev", "foo"));
    expect(readlinkSync(join(dir, "codex", "foo"))).toBe("/Volumes/not-mounted/foo");
    expect(readlinkSync(join(dir, "codex", "bar"))).toBe(join(dir, "hub", "bar"));
    expect(readFileSync(join(dir, "agy", "foo", "SKILL.md"), "utf-8")).toContain("hub version");
    expect(readFileSync(join(dir, "hub", "foo", "SKILL.md"), "utf-8")).toContain("hub version");
    expect(existsSync(join(dir, "hub", ".replaced"))).toBe(false);
    // Said once, not on every sync
    const warnings = vi.mocked(console.warn).mock.calls.map((c) => String(c[0]));
    expect(warnings.filter((w) => w.includes("your own link"))).toHaveLength(1);
  });

  it("keeps a skill where it is when the link that is to replace it cannot be made", () => {
    skill(join(dir, "claude", "mine"), "only copy in the CLI folder");
    // Stands in the way of the link, as a missing privilege would on Windows
    mkdirSync(join(dir, "claude", ".linking-mine", "x"), { recursive: true });
    registry().sync();
    expect(lstatSync(join(dir, "claude", "mine")).isSymbolicLink()).toBe(false);
    expect(readFileSync(join(dir, "claude", "mine", "SKILL.md"), "utf-8")).toContain("only copy in the CLI folder");
    expect(vi.mocked(console.warn).mock.calls.some((c) => String(c[0]).includes("Could not sync skill"))).toBe(true);

    // Once the link can be made, the folder becomes one, and nothing was put aside as a conflicting copy
    rmSync(join(dir, "claude", ".linking-mine"), { recursive: true });
    registry().sync();
    expect(readlinkSync(join(dir, "claude", "mine"))).toBe(join(dir, "hub", "mine"));
    expect(readFileSync(join(dir, "codex", "mine", "SKILL.md"), "utf-8")).toContain("only copy in the CLI folder");
  });
});
