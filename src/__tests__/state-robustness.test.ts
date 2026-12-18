import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import pino from "pino";
import { JobManager } from "../jobs/manager.js";
import { JobStore } from "../jobs/store.js";
import { applyMemoryOps } from "../memory/auto.js";
import { MAX_INDEX_BYTES, MEMORY_INDEX, readIndex, redactSecrets } from "../memory/store.js";
import { MemoryWriter, parseMemoryMeta } from "../memory/writer.js";
import { Scheduler } from "../scheduler/scheduler.js";
import { parseDateTime, parseScheduleInput } from "../scheduler/schedule.js";
import { CronStore } from "../scheduler/store.js";
import { SessionManager } from "../sessions/manager.js";
import { MessageStore } from "../sessions/message-store.js";
import { SessionStore } from "../sessions/store.js";
import { SkillRegistry } from "../skills/registry.js";

const log = pino({ level: "silent" });
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "pa-state-"));
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

describe("skill sync", () => {
  const skill = (path: string, body: string) => {
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, "SKILL.md"), `---\nname: x\n---\n${body}`);
  };
  const registry = () => new SkillRegistry({
    hubDir: join(dir, "hub"), agySkillsDir: join(dir, "agy"), claudeSkillsDir: join(dir, "claude"),
    codexSkillsDir: join(dir, "codex"), grokSkillsDir: join(dir, "grok"),
  });

  it("keeps a skill that has the name of another one in the hub", () => {
    skill(join(dir, "hub", "foo"), "hub version");
    skill(join(dir, "claude", "foo"), "my own version");
    registry().sync();
    expect(readFileSync(join(dir, "claude", "foo", "SKILL.md"), "utf-8")).toContain("hub version");
    const [kept] = readdirSync(join(dir, "hub", ".replaced"));
    expect(readFileSync(join(dir, "hub", ".replaced", kept, "SKILL.md"), "utf-8")).toContain("my own version");
  });

  it("survives a CLI folder that is a link to the hub, and a hub skill that links to a CLI folder", () => {
    skill(join(dir, "hub", "foo"), "foo");
    symlinkSync(join(dir, "hub"), join(dir, "claude"), "dir");
    skill(join(dir, "codex", "bar"), "bar");
    symlinkSync(join(dir, "codex", "bar"), join(dir, "hub", "bar"), "dir");
    registry().sync();
    registry().sync();
    expect(readFileSync(join(dir, "hub", "foo", "SKILL.md"), "utf-8")).toContain("foo");
    expect(readFileSync(join(dir, "codex", "bar", "SKILL.md"), "utf-8")).toContain("bar");
    expect(lstatSync(join(dir, "codex", "bar")).isSymbolicLink()).toBe(false);
  });

  it("leaves links to places that are missing for now", () => {
    mkdirSync(join(dir, "claude"), { recursive: true });
    symlinkSync("/Volumes/not-mounted/skill", join(dir, "claude", "ext"), "dir");
    registry().sync();
    expect(lstatSync(join(dir, "claude", "ext")).isSymbolicLink()).toBe(true);
  });

  it("does not overwrite an existing skill or delete the hub for a blank name", () => {
    const r = registry();
    const made = r.createSkill("查行情", 'Quotes: "live" # prices');
    expect(made).toMatchObject({ name: "查行情", description: 'Quotes: "live" # prices' });
    expect(() => r.createSkill("查行情", "again")).toThrow(/already exists/);
    expect(() => r.createSkill("!!", "")).toThrow();
    expect(r.deleteSkill("  ")).toBe(false);
    expect(existsSync(join(dir, "hub"))).toBe(true);
    expect(r.deleteSkill("查行情")).toBe(true);
    expect(readdirSync(join(dir, "claude"))).toEqual([]);
  });
});

describe("damaged state files", () => {
  it("are kept aside instead of being overwritten", () => {
    for (const [path, load] of [
      [join(dir, "jobs", "jobs.json"), () => new JobStore(join(dir, "jobs")).load()],
      [join(dir, "cron", "jobs.json"), () => new CronStore(join(dir, "cron")).loadJobs()],
    ] as const) {
      mkdirSync(join(path, ".."), { recursive: true });
      writeFileSync(path, '{"jobs": [{"id": "precious"');
      load();
      const kept = readdirSync(join(path, "..")).find((f) => f.includes(".corrupt-"));
      expect(readFileSync(join(path, "..", kept!), "utf-8")).toContain("precious");
    }
  });
});

describe("sessions", () => {
  it("switch by the number shown, also after another was deleted", () => {
    const manager = new SessionManager(new SessionStore(join(dir, "s")));
    const [a, , c] = [1, 2, 3].map(() => manager.createNew("c", "claude", undefined, undefined, undefined, { channelType: "telegram" }));
    manager.deleteSession("c", a.sessionId);
    expect(manager.switchTo("c", c.sessionNum)?.sessionId).toBe(c.sessionId);
  });
});

describe("background jobs", () => {
  const settings = {
    enabled: true, maxConcurrent: 3, maxPerChat: 3, maxQueuedPerChat: 5, maxPerTurn: 5,
    defaultTimeoutMs: 60_000, maxTimeoutMs: 60_000, historyLimit: 50, pollIntervalMs: 30,
  };
  const makeManager = () => new JobManager({ store: new JobStore(join(dir, "jobs")), log, getSettings: () => settings as any, onFinish: async () => "done" });
  const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

  it("leave an unrelated process alone that got a job's PID after a reboot", async () => {
    const other = spawn("sleep", ["30"], { detached: true });
    try {
      new JobStore(join(dir, "jobs")).save({
        seqs: {},
        jobs: [{ id: "j1", seq: 1, botId: "b", chatId: "c", channelType: "telegram", isGroup: false, title: "t", command: "x", cwd: dir, requester: {}, status: "running", createdAt: 1, startedAt: Date.now() - 86_400_000, pid: other.pid, timeoutMs: 1000 } as any],
      });
      const manager = makeManager();
      manager.start();
      await vi.waitFor(() => expect(manager.get("j1")!.status).not.toBe("running"), { timeout: 5000 });
      manager.stop();
      await new Promise((r) => setTimeout(r, 100));
      expect(alive(other.pid!)).toBe(true);
    } finally {
      other.kill("SIGKILL");
    }
  });

  it("are stopped with everything they started, even what ignores the first signal", async () => {
    const manager = makeManager();
    manager.start();
    const { job } = manager.create({
      botId: "b", chatId: "c", channelType: "telegram", isGroup: false, title: "", cwd: dir, requester: {},
      command: `(trap '' TERM; echo up > child.txt; sleep 30; sleep 1) & wait`,
    } as any);
    await vi.waitFor(() => expect(existsSync(join(dir, "child.txt"))).toBe(true), { timeout: 5000 });
    const group = job!.pid!;
    const groupAlive = () => { try { process.kill(-group, 0); return true; } catch { return false; } };
    manager.cancel(job!.id);
    await vi.waitFor(() => expect(manager.get(job!.id)!.status).toBe("cancelled"), { timeout: 15_000, interval: 50 });
    expect(groupAlive()).toBe(false);
    manager.stop();
  }, 20_000);
});

describe("schedules", () => {
  it("refuse dates that do not exist and honour tz for one-time tasks", () => {
    for (const bad of ["2026-02-31 09:00", "2026-10-04 25:00", "2026-13-01"]) expect(parseDateTime(bad, "UTC"), bad).toBeNaN();
    expect(parseDateTime("2026-10-04", "Asia/Shanghai")).toBe(Date.UTC(2026, 9, 3, 16));
    expect(parseScheduleInput({ at: "2026-10-04 09:00", tz: "America/New_York" }, "Asia/Shanghai").schedule).toEqual({ kind: "at", at: Date.UTC(2026, 9, 4, 13) });
  });

  const START = Date.UTC(2026, 9, 3);
  const settings = { enabled: true, timezone: "UTC", maxConcurrent: 1, maxJobsPerChat: 20, minIntervalMs: 60_000, defaultTimeoutMs: 60_000, maxTimeoutMs: 60_000, catchUpGraceMs: 600_000, maxConsecutiveErrors: 5, autoPauseAfterErrors: 5 };
  const input = (at: number) => ({ botId: "b", chatId: "c", channelType: "telegram", isGroup: false, prompt: "p", schedule: { kind: "at", at }, createdBy: { via: "command" } }) as any;

  it("keep a one-time task that was tried out with run now", async () => {
    vi.useFakeTimers({ now: START });
    const scheduler = new Scheduler({ store: new CronStore(join(dir, "cron")), log, getSettings: () => settings as any, execute: async () => ({ status: "ok" }) } as any);
    scheduler.start();
    const { job } = scheduler.create(input(START + 3_600_000));
    expect(scheduler.runNow(job!.id).ok).toBe(true);
    await vi.advanceTimersByTimeAsync(1000);
    expect(scheduler.get(job!.id)?.state.nextRunAt).toBe(START + 3_600_000);
    scheduler.stop();
  });

  it("do not pretend to resume a one-time task whose time has passed", async () => {
    vi.useFakeTimers({ now: START });
    const scheduler = new Scheduler({ store: new CronStore(join(dir, "cron")), log, getSettings: () => settings as any, execute: async () => ({ status: "ok" }) } as any);
    scheduler.start();
    const { job } = scheduler.create(input(START + 600_000));
    scheduler.update(job!.id, { enabled: false });
    await vi.advanceTimersByTimeAsync(1_200_000);
    expect(scheduler.update(job!.id, { enabled: true }).error).toMatch(/passed/);
    scheduler.stop();
  });
});

describe("memory upkeep", () => {
  const ref = { botId: "b", chatId: "c", channelType: "telegram" };
  const memo = (name: string, body: string) => `---\nname: ${name}\ndescription: d\nmetadata:\n  type: user\n---\n${body}\n`;

  it("never deletes memories whose merged file was not written", () => {
    const store = new MemoryWriter(join(dir, "memory"));
    applyMemoryOps(store, ref, [{ action: "write", file: "a.md", content: memo("a", "fact") }]);
    const res = applyMemoryOps(store, ref, [
      { action: "delete", file: "a.md", reason: "merged" },
      { action: "write", file: "both.md", content: "no front matter" },
    ]);
    expect(res.deleted).toEqual([]);
    expect(store.readText("chat", ref, "a.md")).toContain("fact");
  });

  it("does not touch a memory that changed since the review read it, nor the index by another case", () => {
    const store = new MemoryWriter(join(dir, "memory"));
    applyMemoryOps(store, ref, [{ action: "write", file: "a.md", content: memo("a", "corrected") }]);
    const updatedAt = store.list("chat", ref)[0].updatedAt;
    const write = [{ action: "write" as const, file: "a.md", content: memo("a", "stale") }];
    applyMemoryOps(store, ref, write, new Map([["a.md", updatedAt - 1000]]));
    expect(store.readText("chat", ref, "a.md")).toContain("corrected");
    applyMemoryOps(store, ref, write, new Map([["a.md", updatedAt]]));
    expect(store.readText("chat", ref, "a.md")).toContain("stale");
    expect(applyMemoryOps(store, ref, [{ action: "write", file: "memory.md", content: memo("m", "x") }]).written).toEqual([]);
  });

  it("redacts a Telegram token that ends in a dash", () => {
    const token = `1234567890:AA${"x".repeat(32)}-`;
    expect(redactSecrets(`token ${token} end`).text).not.toContain("xxxxxxxx");
  });
});

describe("state fixes from the full review", () => {
  it("moves aside a session file with the wrong shape instead of failing on it", () => {
    const base = join(dir, "s");
    mkdirSync(join(base, "c"), { recursive: true });
    writeFileSync(join(base, "c", "state.json"), '{"note": "precious", "sessions": {}}');
    const manager = new SessionManager(new SessionStore(base));
    manager.loadAll();
    expect(manager.createNew("c", "claude", undefined, undefined, undefined, { channelType: "telegram" }).sessionNum).toBe(1);
    const kept = readdirSync(join(base, "c")).find((f) => f.includes(".corrupt-"));
    expect(readFileSync(join(base, "c", kept!), "utf-8")).toContain("precious");
  });

  it("keeps a topic's own messages in view in a busy group, and chat ids inside the messages folder", () => {
    const store = new MessageStore(dir);
    const msg = (id: number, threadId?: string) => ({ id: String(id), ts: id, sender: "u", senderId: "1", text: `m${id}`, threadId });
    for (let i = 1; i <= 5; i++) store.append("g", msg(i, "7"));
    for (let i = 6; i <= 300; i++) store.append("g", msg(i, "8"));
    expect(store.getRecent("g", 100, { threadId: "7" }).map((m) => m.text)).toEqual(["m1", "m2", "m3", "m4", "m5"]);
    expect(store.getRecent("g", 3, { threadId: "8" }).map((m) => m.text)).toEqual(["m298", "m299", "m300"]);

    writeFileSync(join(dir, "secret.jsonl"), JSON.stringify(msg(1)) + "\n");
    expect(store.getRecent("../secret")).toEqual([]);
    store.append("../../escaped", msg(2));
    expect(existsSync(join(dir, "..", "escaped.jsonl"))).toBe(false);
    expect(readdirSync(join(dir, "messages")).every((f) => /^[A-Za-z0-9_-]+\.jsonl$/.test(f))).toBe(true);
  });

  it("recalls a Latin alias only as a word of its own, and reads fields that carry a comment", () => {
    const store = new MemoryWriter(join(dir, "memory"));
    const ref = { botId: "b", chatId: "c", channelType: "telegram" };
    const file = "---\nname: ai-notes\ndescription: d\nmetadata:\n  type: project # user | feedback | project | reference\n  aliases: [ai, 模型]  # words that recall this\n---\nbody\n";
    expect(parseMemoryMeta(file)).toMatchObject({ type: "project", aliases: ["ai", "模型"] });
    applyMemoryOps(store, ref, [{ action: "write", file: "ai-notes.md", content: file }]);
    const hit = (text: string) => store.matchAliases(text, [["chat", ref]]).length;
    expect(hit("she said it again, he paid")).toBe(0);
    expect(hit("What about AI?")).toBe(1);
    expect(hit("换个模型试试")).toBe(1);
  });

  it("redacts a secret that lies across the point where a long index is cut", () => {
    const mdir = join(dir, "m");
    mkdirSync(mdir);
    const token = "123456789:" + "A".repeat(35);
    const lead = "- [a](a.md) — " + "x".repeat(MAX_INDEX_BYTES - 40) + " ";
    writeFileSync(join(mdir, MEMORY_INDEX), lead + token + "\n");
    expect(redactSecrets(token).found).toBe(1);
    expect(readIndex(mdir).text).not.toMatch(/123456789:A/);
  });

  it("reads a time without an offset in the task's timezone, never the machine's", () => {
    expect(parseDateTime("2026-10-04T09:00:00.000", "Asia/Shanghai")).toBe(Date.UTC(2026, 9, 4, 1));
    expect(parseDateTime("2026-10-04T09:00:00.000Z", "Asia/Shanghai")).toBe(Date.UTC(2026, 9, 4, 9));
    expect(parseDateTime("2026-10-04T09:00+08:00", "UTC")).toBe(Date.UTC(2026, 9, 4, 1));
    expect(parseDateTime("October 4, 2026 09:00", "Asia/Shanghai")).toBeNaN();
  });

  const settings = { enabled: true, timezone: "UTC", maxConcurrent: 1, maxJobsPerChat: 20, minIntervalMs: 60_000, defaultTimeoutMs: 60_000, maxTimeoutMs: 60_000, catchUpGraceMs: 600_000, maxConsecutiveErrors: 5, autoPauseAfterErrors: 5 };
  const scheduler = () => new Scheduler({ store: new CronStore(join(dir, "cron")), log, getSettings: () => settings as any, execute: async () => ({ status: "ok" }) } as any);
  const daily = { botId: "b", chatId: "c", channelType: "telegram", isGroup: false, prompt: "p", schedule: { kind: "cron", expr: "0 9 * * *", tz: "UTC" }, createdBy: { via: "command" } } as any;

  it("refuses a run timeout that a timer cannot hold", () => {
    const s = scheduler();
    expect(s.create({ ...daily, timeoutMs: 30 * 24 * 3_600_000 }).error).toMatch(/at most 24 hours/);
    expect(s.create({ ...daily, timeoutMs: 60_000 }).job?.timeoutMs).toBe(60_000);
  });

  it("loads the other tasks when one stored schedule cannot be read, and pauses that one", () => {
    const first = scheduler();
    const bad = first.create(daily).job!;
    const good = first.create({ ...daily, prompt: "q" }).job!;
    const path = join(dir, "cron", "jobs.json");
    const stored = JSON.parse(readFileSync(path, "utf-8"));
    for (const j of stored.jobs ?? stored) {
      delete j.state.nextRunAt;
      if (j.id === bad.id) j.schedule.expr = "not a schedule";
    }
    writeFileSync(path, JSON.stringify(stored));
    const second = scheduler();
    expect(second.get(bad.id)).toMatchObject({ enabled: false, state: { pausedReason: expect.stringMatching(/Invalid schedule/) } });
    expect(second.get(good.id)?.state.nextRunAt).toBeGreaterThan(0);
  });
});
