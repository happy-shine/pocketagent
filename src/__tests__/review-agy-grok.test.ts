import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import pino from "pino";
import { AGY_ROTATE_CONTEXT_TOKENS, AGY_ROTATE_HARD_FACTOR, AgyEngineAdapter } from "../engines/agy/adapter.js";
import { discoverAgyCapabilities } from "../engines/agy/discovery.js";
import { GrokEngineAdapter, isGrokSessionGone } from "../engines/grok/adapter.js";
import { discoverGrokCapabilities } from "../engines/grok/discovery.js";
import { grokPromptWithRules, grokRulesFitArgv } from "../engines/grok/parser.js";
import type { EngineEvent } from "../engines/types.js";
import { readHandoverNote, saveHandoverNote } from "../sessions/handover-note.js";
import type { Session } from "../sessions/types.js";
import { answerSteerHook, resolveHookNode, steerHookCommand, SteerMailbox, writeHookFile, type SteerItem } from "../steer/steer.js";

const log = pino({ level: "silent" });

const collect = async (gen: AsyncGenerator<EngineEvent>) => {
  const events: EngineEvent[] = [];
  for await (const ev of gen) events.push(ev);
  return events;
};
const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const until = async (ready: () => boolean, ms = 5000) => {
  const deadline = Date.now() + ms;
  while (!ready()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting");
    await new Promise((r) => setTimeout(r, 20));
  }
};
const makeSession = (activeEngine: Session["activeEngine"], over: Partial<Session> = {}): Session => ({
  sessionId: "s1",
  chatId: "chat-1",
  channelType: "telegram",
  activeEngine,
  createdAt: 0,
  lastActiveAt: 0,
  isActive: true,
  sessionNum: 1,
  turns: [],
  ...over,
});
const earlier = (engine: Session["activeEngine"]): Session["turns"] => [
  { id: "t1", ts: 1, role: "user", text: "earlier question" },
  { id: "t2", ts: 2, role: "assistant", engine, text: "earlier answer" },
];

// Stands in for `agy` in stream-json mode. It logs its arguments and each prompt, and answers one turn per prompt:
// HANG never ends, FAIL ends in an error event, FRAMES plays the events FAKE_AGY_FRAMES holds. A --conversation id
// that starts with "gone" cannot be resumed (exit 1), one that starts with "swapped" is silently replaced.
const FAKE_AGY = `#!/usr/bin/env node
const { appendFileSync, existsSync, readFileSync } = require("node:fs");
const args = process.argv.slice(2);
const log = (o) => appendFileSync(process.env.FAKE_LOG, JSON.stringify(o) + "\\n");
const i = args.indexOf("--conversation");
const asked = i >= 0 ? args[i + 1] : undefined;
if (process.env.FAKE_AGY_FAIL_START || (asked && asked.startsWith("gone"))) {
  log({ args, failed: true });
  process.stderr.write('warning: conversation "' + asked + '" not found\\n');
  process.exit(1);
}
if (process.env.FAKE_AGY_DEAF) process.on("SIGTERM", () => {});
const conversation = asked && !asked.startsWith("swapped") ? asked : "conv-" + process.pid;
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const context = () => {
  const file = process.env.FAKE_AGY_CONTEXT_FILE;
  return Number(file && existsSync(file) ? readFileSync(file, "utf8") : "1000");
};
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const prompt = JSON.parse(line).message.content;
  log({ args, pid: process.pid, prompt, env: { session: process.env.POCKETAGENT_SESSION_ID, steer: process.env.POCKETAGENT_STEER_URL, claudecode: process.env.CLAUDECODE } });
  out({ event: "init", conversation_id: conversation });
  if (process.env.FAKE_AGY_NOTE && prompt.includes("handover note")) {
    if (process.env.FAKE_AGY_NOTE === "error") out({ event: "error", message: "quota exhausted" });
    return;
  }
  if (prompt.includes("FRAMES")) {
    for (const frame of JSON.parse(process.env.FAKE_AGY_FRAMES)) out(frame);
    return;
  }
  out({ event: "step_update", step_update: { step_index: 1, step_type: "agent_response", state: "DONE", text_delta: "ok",
    usage: { input_tokens: 2000, cache_read_tokens: context() - 2000, output_tokens: 150 } } });
  if (prompt.includes("HANG")) {
    out({ event: "step_update", step_update: { step_index: 2, step_type: "tool", state: "ACTIVE", tool_name: "run_command" } });
    return;
  }
  if (prompt.includes("FAIL")) {
    out({ event: "error", message: "quota exceeded" });
    return;
  }
  out({ event: "result", result: { conversation_id: conversation, status: "SUCCESS", response: "ok" } });
});
`;

describe("Antigravity adapter, reviewed", () => {
  let dir: string;
  let binary: string;
  let callsLog: string;
  let contextFile: string;
  const adapters: AgyEngineAdapter[] = [];
  const env = ["FAKE_LOG", "FAKE_AGY_CONTEXT_FILE", "FAKE_AGY_FAIL_START", "FAKE_AGY_DEAF", "FAKE_AGY_NOTE", "FAKE_AGY_FRAMES", "CLAUDECODE"];
  let savedEnv: Record<string, string | undefined>;

  const makeAdapter = (over: Record<string, unknown> = {}) => {
    const adapter = new AgyEngineAdapter(
      { type: "agy", binary, extraArgs: [], maxProcesses: 5, idleTimeoutMs: 60_000, workspaceDir: join(dir, "workspaces"), apiPort: 18790, agentsDir: join(dir, "agents"), ...over } as any,
      log,
    );
    adapters.push(adapter);
    return adapter;
  };
  const calls = (): any[] => (existsSync(callsLog) ? readFileSync(callsLog, "utf-8").trim().split("\n").map((l) => JSON.parse(l)) : []);
  const prompts = () => calls().filter((c) => c.prompt !== undefined);
  const setContext = (tokens: number) => writeFileSync(contextFile, String(tokens));
  const workspace = (sessionId = "s1") => join(dir, "workspaces", "bot", `chat-1_${sessionId}`);
  const ask = (adapter: AgyEngineAdapter, session: Session, text: string) => collect(adapter.sendMessage(session, text, "bot"));
  /** Runs a turn and stops it once a tool call shows. */
  const askAndStop = async (adapter: AgyEngineAdapter, session: Session, text: string) => {
    const events: EngineEvent[] = [];
    for await (const ev of adapter.sendMessage(session, text, "bot")) {
      events.push(ev);
      if (ev.type === "tool_started") expect(adapter.sendControl(session.sessionId, { subtype: "interrupt" })).toBe(true);
    }
    return events;
  };

  beforeEach(() => {
    savedEnv = Object.fromEntries(env.map((name) => [name, process.env[name]]));
    for (const name of env) delete process.env[name];
    dir = mkdtempSync(join(tmpdir(), "pa-review-agy-"));
    binary = join(dir, "agy");
    callsLog = join(dir, "calls.log");
    contextFile = join(dir, "context");
    writeFileSync(binary, FAKE_AGY);
    chmodSync(binary, 0o755);
    process.env.FAKE_LOG = callsLog;
    process.env.FAKE_AGY_CONTEXT_FILE = contextFile;
  });

  afterEach(async () => {
    for (const adapter of adapters.splice(0)) await adapter.shutdown();
    for (const name of env) {
      if (savedEnv[name] === undefined) delete process.env[name];
      else process.env[name] = savedEnv[name];
    }
    rmSync(dir, { recursive: true, force: true });
  });

  it("is gone when shutdown returns, although it ignores SIGTERM", async () => {
    process.env.FAKE_AGY_DEAF = "1";
    const adapter = makeAdapter();
    const turn = ask(adapter, makeSession("agy"), "HANG");
    await until(() => prompts().length === 1);
    const { pid } = prompts()[0];
    expect(isAlive(pid)).toBe(true);
    await adapter.shutdown();
    expect(isAlive(pid)).toBe(false);
    expect((await turn).at(-1)).toMatchObject({ type: "result", isError: true });
  }, 15_000);

  it("gets the session's variables, and none of an agent session the gateway was started from", async () => {
    process.env.CLAUDECODE = "1";
    await ask(makeAdapter(), makeSession("agy"), "hi");
    expect(prompts()[0].env).toEqual({ session: "s1", steer: "http://127.0.0.1:18790/api/steer/hook" });
  });

  it("keeps a large conversation after a stopped turn, and replaces it after the next clean one", async () => {
    const adapter = makeAdapter();
    const session = makeSession("agy");
    await ask(adapter, session, "small");
    const conversation = session.agySessionId;

    setContext(AGY_ROTATE_CONTEXT_TOKENS + 1);
    expect((await askAndStop(adapter, session, "HANG")).at(-1)).toEqual({ type: "result", result: "(Interrupted)", isError: false });
    expect(session.agySessionId).toBe(conversation);
    expect(session.usage?.compactions).toBeUndefined();

    // "Do this instead" reaches the conversation that knows the task
    await ask(adapter, session, "do this instead");
    // The old conversation is asked for its handover note right after; that prompt may be on record by now
    const last = prompts().filter((p: any) => !String(p.prompt).startsWith("[PocketAgent, not a chat message]")).at(-1);
    expect(last.args[last.args.indexOf("--conversation") + 1]).toBe(conversation);
    expect(last.prompt).toBe("do this instead");
    expect(session.agySessionId).toBeUndefined();
    expect(session.usage?.compactions).toBe(1);
  });

  it("keeps a large conversation after a failed turn", async () => {
    const adapter = makeAdapter();
    const session = makeSession("agy");
    await ask(adapter, session, "small");
    const conversation = session.agySessionId;
    setContext(AGY_ROTATE_CONTEXT_TOKENS + 1);
    expect(await ask(adapter, session, "FAIL")).toContainEqual({ type: "error", message: "quota exceeded" });
    expect(session.agySessionId).toBe(conversation);
    expect(session.usage?.compactions).toBeUndefined();
  });

  it("replaces a conversation far past the limit even after a stopped turn", async () => {
    const adapter = makeAdapter();
    const session = makeSession("agy");
    await ask(adapter, session, "small");
    setContext(AGY_ROTATE_CONTEXT_TOKENS * AGY_ROTATE_HARD_FACTOR + 1);
    await askAndStop(adapter, session, "HANG");
    expect(session.agySessionId).toBeUndefined();
    expect(session.usage?.lastCompactionTrigger).toBe("auto-rotate");
  });

  it("never replaces a conversation after its first turn", async () => {
    const adapter = makeAdapter({ contextLimitTokens: 500 });
    const session = makeSession("agy");
    // A limit below what a new conversation starts at
    await ask(adapter, session, "one");
    expect(session.agySessionId).toBeDefined();
    expect(session.usage?.compactions).toBeUndefined();
    await ask(adapter, session, "two");
    expect(session.agySessionId).toBeUndefined();
    expect(session.usage?.compactions).toBe(1);
  });

  it("starts a new conversation, with the chat so far, when the old one cannot be resumed", async () => {
    const adapter = makeAdapter();
    const session = makeSession("agy", { agySessionId: "gone-1", lastEngine: "agy", turns: earlier("agy") });
    const events = await ask(adapter, session, "now this");
    expect(events.some((e) => e.type === "error")).toBe(false);
    expect(events.at(-1)).toEqual({ type: "result", result: "ok", isError: false });
    expect(session.agySessionId).toMatch(/^conv-/);

    expect(calls().map((c) => Boolean(c.failed))).toEqual([true, false]);
    // The message went out once, to the new conversation, after the handover
    const [sent] = prompts();
    expect(prompts()).toHaveLength(1);
    expect(sent.args).not.toContain("--conversation");
    expect(sent.prompt).toContain("[Context Handover Notice]");
    expect(sent.prompt).toContain("earlier answer");
    expect(sent.prompt.split("now this")).toHaveLength(2);

    // The next turn carries on in it
    await ask(adapter, session, "and then");
    expect(prompts().at(-1).prompt).toBe("and then");
  });

  it("keeps the conversation id when a new conversation cannot be started either", async () => {
    process.env.FAKE_AGY_FAIL_START = "1";
    const adapter = makeAdapter();
    const session = makeSession("agy", { agySessionId: "gone-1", lastEngine: "agy", turns: earlier("agy") });
    const events = await ask(adapter, session, "now this");
    expect(events.filter((e) => e.type === "error")).toHaveLength(1);
    expect(events.at(-1)).toMatchObject({ type: "result", isError: true });
    expect(session.agySessionId).toBe("gone-1");
    expect(calls()).toHaveLength(2);
  });

  it("takes the id of the conversation Antigravity opened instead of the one asked for", async () => {
    const adapter = makeAdapter({ contextLimitTokens: 500 });
    const session = makeSession("agy", { agySessionId: "swapped-1", lastEngine: "agy", lastContextMessageId: "m9", turns: earlier("agy") });
    const events = await ask(adapter, session, "now this");
    expect(events.at(-1)).toMatchObject({ type: "result", isError: false });
    expect(session.agySessionId).toMatch(/^conv-/);
    // The next turn gives it the recent chat again, and its first turn does not replace it
    expect(session.lastContextMessageId).toBeUndefined();
    expect(session.usage?.compactions).toBeUndefined();
  });

  const unavailable = "API error (attempt 1): 503 Service Unavailable";
  const toolStep = { event: "step_update", step_update: { step_index: 2, step_type: "tool", state: "ACTIVE", tool_name: "run_command" } };
  const text = { event: "step_update", step_update: { step_index: 3, step_type: "agent_response", state: "DONE", text_delta: "done" } };
  const playFrames = async (frames: unknown[]) => {
    process.env.FAKE_AGY_FRAMES = JSON.stringify(frames);
    return ask(makeAdapter(), makeSession("agy"), "FRAMES");
  };

  it("gives up on a turn in which Antigravity goes quiet after an API-attempt error", async () => {
    process.env.FAKE_AGY_FRAMES = JSON.stringify([{ event: "error", message: unavailable }]);
    const adapter = makeAdapter();
    adapter.retryStallMs = 200;
    const started = Date.now();
    const events = await ask(adapter, makeSession("agy"), "FRAMES");
    expect(events.find((e) => e.type === "error")).toEqual({ type: "error", message: unavailable });
    expect(events.at(-1)).toMatchObject({ type: "result", isError: true });
    expect(Date.now() - started).toBeLessThan(5000);
  }, 10_000);

  it("waits through any API-attempt error that Antigravity retries", async () => {
    const events = await playFrames([{ event: "error", message: unavailable }, text, { event: "result", result: { status: "SUCCESS", response: "done" } }]);
    expect(events.some((e) => e.type === "error")).toBe(false);
    expect(events.at(-1)).toEqual({ type: "result", result: "done", isError: false });
  });

  it("counts a turn that got over the error with tool calls alone as answered", async () => {
    const events = await playFrames([{ event: "error", message: unavailable }, toolStep, { event: "result", result: { status: "ERROR", response: "", error: unavailable } }]);
    expect(events.some((e) => e.type === "error")).toBe(false);
    expect(events.at(-1)).toMatchObject({ type: "result", isError: false });
  });

  it("still fails a turn whose retried error nothing followed, or that ended in another error", async () => {
    const lost = await playFrames([{ event: "error", message: unavailable }, { event: "result", result: { status: "ERROR", response: "", error: unavailable } }]);
    expect(lost).toContainEqual({ type: "error", message: unavailable });
    expect(lost.at(-1)).toMatchObject({ type: "result", isError: true });

    const denied = await playFrames([{ event: "error", message: unavailable }, toolStep, { event: "result", result: { status: "ERROR", response: "", error: "Permission denied" } }]);
    expect(denied).toContainEqual({ type: "error", message: "Permission denied" });
    expect(denied.at(-1)).toMatchObject({ type: "result", isError: true });
  });

  it("does not hold the next message for a handover note that failed, and drops the stale note", async () => {
    process.env.FAKE_AGY_NOTE = "error";
    const adapter = makeAdapter();
    const session = makeSession("agy");
    await ask(adapter, session, "small");
    expect(saveHandoverNote(workspace(), "A note from a conversation replaced long ago: the export script still fails on empty rows.")).toBe(true);
    setContext(AGY_ROTATE_CONTEXT_TOKENS + 1);
    await ask(adapter, session, "big task");
    expect(session.agySessionId).toBeUndefined();

    setContext(1000);
    const started = Date.now();
    expect((await ask(adapter, session, "after")).at(-1)).toMatchObject({ type: "result", isError: false });
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(prompts().some((c) => c.prompt.includes("handover note"))).toBe(true);
    expect(readHandoverNote(workspace())).toBeUndefined();
  }, 20_000);

  it.each(["cron-job1", "btw-1a2b", "memory-bot-chat-1"])("asks no handover note of the throwaway session %s", async (sessionId) => {
    const adapter = makeAdapter();
    const session = makeSession("agy", { sessionId });
    await ask(adapter, session, "small");
    saveHandoverNote(workspace(sessionId), "The chat's own note, which a side question in the same workspace must leave alone.");
    setContext(AGY_ROTATE_CONTEXT_TOKENS + 1);
    await ask(adapter, session, "big task");
    expect(session.agySessionId).toBeUndefined();
    await new Promise((r) => setTimeout(r, 200));
    expect(prompts().map((c) => c.prompt)).toEqual(["small", "big task"]);
    expect(adapter.hasProcess(sessionId)).toBe(false);
    expect(readHandoverNote(workspace(sessionId))).toBeDefined();
  });

  it("leaves an unchanged hooks.json alone, and keeps the hooks of others in it", async () => {
    const adapter = makeAdapter();
    const session = makeSession("agy");
    const file = join(workspace(), ".agents", "hooks.json");
    mkdirSync(join(workspace(), ".agents"), { recursive: true });
    writeFileSync(file, JSON.stringify({ mine: { Stop: [{ type: "command", command: "true" }] } }));
    await ask(adapter, session, "one");
    const written = JSON.parse(readFileSync(file, "utf-8"));
    expect(Object.keys(written)).toEqual(["mine", "pocketagent-steer"]);
    const before = statSync(file);

    // A new process for the same workspace
    adapter.release(session.sessionId);
    await ask(adapter, session, "two");
    expect(calls().map((c) => c.pid)).toHaveLength(2);
    expect(statSync(file).ino).toBe(before.ino);
    expect(statSync(file).mtimeMs).toBe(before.mtimeMs);
    expect(readdirSync(join(workspace(), ".agents")).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });

  it("passes on every effort `agy --help` lists", async () => {
    const adapter = makeAdapter();
    for (const effort of ["none", "xhigh", "max"]) {
      await ask(adapter, makeSession("agy", { sessionId: effort, engineModels: { agy: "claude-opus-4-6-thinking" }, engineEfforts: { agy: effort } }), "hi");
      const { args } = prompts().at(-1);
      expect(args[args.indexOf("--effort") + 1]).toBe(effort);
    }
    await ask(adapter, makeSession("agy", { sessionId: "odd", engineEfforts: { agy: "ultra" } }), "hi");
    expect(prompts().at(-1).args).not.toContain("--effort");
  });

  it("says that the program is missing when Antigravity cannot be started", async () => {
    const adapter = makeAdapter({ binary: join(dir, "no-such-agy") });
    const events = await ask(adapter, makeSession("agy"), "hi");
    expect(events.find((e) => e.type === "error")).toMatchObject({ message: expect.stringMatching(/^Could not start Antigravity: the program ".*no-such-agy" was not found/) });
    expect(events.at(-1)).toMatchObject({ type: "result", isError: true });
  });
});

// Stands in for `grok`: logs its arguments and prompt, then streams one turn as the prompt asks.
const FAKE_GROK = `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const val = (flag) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : undefined; };
const prompt = fs.readFileSync(val("--prompt-file"), "utf-8");
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ args, pid: process.pid, prompt,
  env: { session: process.env.POCKETAGENT_SESSION_ID, steer: process.env.POCKETAGENT_STEER_URL, claudecode: process.env.CLAUDECODE } }) + "\\n");
const out = (e) => process.stdout.write(JSON.stringify(e) + "\\n");
const die = (text) => { process.stderr.write(text + "\\n"); process.exit(1); };
const resume = val("--resume");
if (resume === "missing-session") die("Error: Session does not exist: missing-session");
if (val("--model") === "typo") die("Error: model 'typo' not found (404)");
if (process.env.FAKE_GROK_STDERR) die(process.env.FAKE_GROK_STDERR);
if (process.env.FAKE_GROK_FAIL_NEW && !resume) die("boom");
const end = () => out({ type: "end", stopReason: "end_turn", sessionId: resume || val("--session-id") });
const stay = () => setInterval(() => {}, 1000);
if (prompt.includes("STOPME")) {
  process.on("SIGINT", () => { out({ type: "error", message: "cancelled" }); process.exit(130); });
  out({ type: "text", data: "working" });
  stay();
} else if (prompt.includes("RECOVER")) {
  out({ type: "text", data: "a" });
  out({ type: "error", message: "rate limited, retrying" });
  out({ type: "text", data: "b" });
  end();
} else if (prompt.includes("REFUSED")) {
  out({ type: "error", message: "401 Unauthorized" });
  end();
} else if (prompt.includes("FATAL")) {
  out({ type: "text", data: "a" });
  out({ type: "error", message: "boom" });
  process.exit(1);
} else if (prompt.includes("LINGER")) {
  process.on("SIGTERM", () => {});
  out({ type: "text", data: "done" });
  end();
  stay();
} else if (prompt.includes("DEAF")) {
  process.on("SIGTERM", () => {});
  out({ type: "text", data: "working" });
  stay();
} else {
  out({ type: "text", data: "Hello" });
  end();
}
`;

describe("Grok adapter, reviewed", () => {
  let dir: string;
  let binary: string;
  let callsLog: string;
  const adapters: GrokEngineAdapter[] = [];
  const env = ["FAKE_LOG", "FAKE_GROK_STDERR", "FAKE_GROK_FAIL_NEW", "CLAUDECODE", "GROK_HOME", "HOME"];
  let savedEnv: Record<string, string | undefined>;

  const makeAdapter = (over: Record<string, unknown> = {}, exitGraceMs?: number) => {
    const adapter = new GrokEngineAdapter(
      { type: "grok", binary, extraArgs: [], maxProcesses: 5, idleTimeoutMs: 60_000, workspaceDir: join(dir, "workspaces"), apiPort: 18790, agentsDir: join(dir, "agents"), ...over } as any,
      log,
      exitGraceMs,
    );
    adapters.push(adapter);
    return adapter;
  };
  const calls = (): any[] => (existsSync(callsLog) ? readFileSync(callsLog, "utf-8").trim().split("\n").map((l) => JSON.parse(l)) : []);
  const ask = (adapter: GrokEngineAdapter, session: Session, text: string, identity?: { name: string; username: string }) =>
    collect(adapter.sendMessage(session, text, "bot", undefined, identity));
  const hookFile = () => join(dir, "grok-home", "hooks", "pocketagent-steer.json");

  beforeEach(() => {
    savedEnv = Object.fromEntries(env.map((name) => [name, process.env[name]]));
    for (const name of env.filter((n) => n !== "HOME")) delete process.env[name];
    dir = mkdtempSync(join(tmpdir(), "pa-review-grok-"));
    binary = join(dir, "grok");
    callsLog = join(dir, "calls.log");
    writeFileSync(binary, FAKE_GROK);
    chmodSync(binary, 0o755);
    process.env.FAKE_LOG = callsLog;
    process.env.GROK_HOME = join(dir, "grok-home");
  });

  afterEach(async () => {
    for (const adapter of adapters.splice(0)) await adapter.shutdown();
    for (const name of env) {
      if (savedEnv[name] === undefined) delete process.env[name];
      else process.env[name] = savedEnv[name];
    }
    rmSync(dir, { recursive: true, force: true });
  });

  it("is gone when shutdown returns, although it ignores SIGTERM", async () => {
    const adapter = makeAdapter();
    const turn = ask(adapter, makeSession("grok"), "DEAF");
    await until(() => calls().length === 1);
    const { pid } = calls()[0];
    expect(isAlive(pid)).toBe(true);
    await adapter.shutdown();
    expect(isAlive(pid)).toBe(false);
    expect((await turn).at(-1)).toMatchObject({ type: "result", isError: true });
  }, 15_000);

  it("gets the session's variables, and none of an agent session the gateway was started from", async () => {
    process.env.CLAUDECODE = "1";
    await ask(makeAdapter(), makeSession("grok"), "hi");
    expect(calls()[0].env).toEqual({ session: "s1", steer: "http://127.0.0.1:18790/api/steer/hook" });
  });

  it("tells a vanished session from other things that were not found", () => {
    expect(isGrokSessionGone("Error: Session does not exist: abc", "abc")).toBe(true);
    expect(isGrokSessionGone("Session not found locally, trying backend\nSession not found on backend either", "abc")).toBe(true);
    expect(isGrokSessionGone("Error: Failed to restore session from remote: 404 Not Found", "abc")).toBe(true);
    expect(isGrokSessionGone("Error: abc was not found", "abc")).toBe(true);
    expect(isGrokSessionGone("Error: model 'typo' not found (404)", "abc")).toBe(false);
    expect(isGrokSessionGone("API error: 404 Not Found", "abc")).toBe(false);
    expect(isGrokSessionGone("warning: MCP server files: sh: npx: command not found\nError: rate limited", "abc")).toBe(false);
    // Each line is read on its own
    expect(isGrokSessionGone("Resuming session abc\nwarning: sh: npx: command not found", "zzz")).toBe(false);
  });

  it.each([
    ["an unknown model", { engineModels: { grok: "typo" } }, undefined],
    ["an MCP server's missing command", {}, "warning: MCP server files: sh: npx: command not found"],
  ] as const)("keeps the session after %s", async (_name, over, stderr) => {
    if (stderr) process.env.FAKE_GROK_STDERR = stderr;
    const session = makeSession("grok", { grokSessionId: "kept-session", ...over });
    const events = await ask(makeAdapter(), session, "hi");
    expect(events.at(-1)).toMatchObject({ type: "result", isError: true });
    expect(session.grokSessionId).toBe("kept-session");
    expect(calls()).toHaveLength(1);
  });

  it("starts a new session when the old one is gone, and keeps the old id when that fails too", async () => {
    const fresh = makeSession("grok", { grokSessionId: "missing-session", turns: earlier("grok") });
    expect((await ask(makeAdapter(), fresh, "now this")).at(-1)).toEqual({ type: "result", isError: false });
    expect(fresh.grokSessionId).toMatch(/^[0-9a-f-]{36}$/);
    expect(calls()[1].prompt).toContain("earlier answer");

    process.env.FAKE_GROK_FAIL_NEW = "1";
    const stuck = makeSession("grok", { sessionId: "s2", grokSessionId: "missing-session" });
    const events = await ask(makeAdapter(), stuck, "hi");
    expect(events.at(-1)).toMatchObject({ type: "result", isError: true, result: expect.stringContaining("boom") });
    expect(stuck.grokSessionId).toBe("missing-session");
  });

  it("reports a stopped turn as interrupted only, not as an error too", async () => {
    const adapter = makeAdapter();
    const events: EngineEvent[] = [];
    for await (const ev of adapter.sendMessage(makeSession("grok"), "STOPME", "bot")) {
      events.push(ev);
      if (ev.type === "text") expect(adapter.sendControl("s1", { subtype: "interrupt" })).toBe(true);
    }
    expect(events.some((e) => e.type === "error")).toBe(false);
    expect(events.filter((e) => e.type === "result")).toEqual([{ type: "result", result: "(Interrupted)", isError: false }]);
  });

  it("does not fail a turn that carried on after an error, and fails one that ended on it", async () => {
    const adapter = makeAdapter();
    const recovered = await ask(adapter, makeSession("grok"), "RECOVER");
    expect(recovered.some((e) => e.type === "error")).toBe(false);
    expect(recovered.filter((e) => e.type === "text").map((e: any) => e.text).join("")).toBe("ab");
    expect(recovered.at(-1)).toEqual({ type: "result", isError: false });

    const failed = await ask(adapter, makeSession("grok", { sessionId: "s2" }), "FATAL");
    expect(failed.slice(-2)).toEqual([{ type: "error", message: "boom" }, { type: "result", result: "boom", isError: true }]);

    // An "end" right behind the error is not getting over it
    const refused = await ask(adapter, makeSession("grok", { sessionId: "s3" }), "REFUSED");
    expect(refused.slice(-2)).toEqual([{ type: "error", message: "401 Unauthorized" }, { type: "result", result: "401 Unauthorized", isError: true }]);
    expect(refused.filter((e) => e.type === "result")).toHaveLength(1);
  });

  it("ends a Grok that stays after its turn has ended", async () => {
    const adapter = makeAdapter({}, 300);
    const started = Date.now();
    const events = await ask(adapter, makeSession("grok"), "LINGER");
    expect(events.at(-1)).toEqual({ type: "result", isError: false });
    expect(Date.now() - started).toBeLessThan(8000);
    expect(isAlive(calls()[0].pid)).toBe(false);
  }, 15_000);

  it("installs the global steer hooks when a turn starts, not before, and puts a deleted file back", async () => {
    const adapter = makeAdapter();
    expect(existsSync(hookFile())).toBe(false);
    await ask(adapter, makeSession("grok"), "hi");
    expect(Object.keys(JSON.parse(readFileSync(hookFile(), "utf-8")).hooks)).toEqual(["PostToolUse", "Stop"]);
    const before = statSync(hookFile());

    await ask(adapter, makeSession("grok"), "again");
    expect(statSync(hookFile()).ino).toBe(before.ino);

    rmSync(hookFile());
    await ask(adapter, makeSession("grok"), "once more");
    expect(existsSync(hookFile())).toBe(true);
  });

  it("takes an empty GROK_HOME as none", async () => {
    process.env.GROK_HOME = "";
    process.env.HOME = join(dir, "home");
    await ask(makeAdapter(), makeSession("grok"), "hi");
    expect(existsSync(join(dir, "home", ".grok", "hooks", "pocketagent-steer.json"))).toBe(true);
  });

  it("works on after the session's workspace was deleted", async () => {
    const adapter = makeAdapter();
    const session = makeSession("grok");
    await ask(adapter, session, "one");
    rmSync(join(dir, "workspaces"), { recursive: true, force: true });
    expect((await ask(adapter, session, "two")).at(-1)).toEqual({ type: "result", isError: false });
    expect(existsSync(join(dir, "workspaces", "bot", "chat-1_s1", "AGENTS.md"))).toBe(true);
  });

  it("says that the program is missing when Grok cannot be started", async () => {
    const adapter = makeAdapter({ binary: join(dir, "no-such-grok") });
    const session = makeSession("grok");
    const events = await ask(adapter, session, "hi");
    expect(events.find((e) => e.type === "error")).toMatchObject({ message: expect.stringMatching(/^Could not start Grok: the program ".*no-such-grok" was not found/) });
    expect(events.at(-1)).toMatchObject({ type: "result", isError: true });
    expect(session.grokSessionId).toBeUndefined();
  });

  it("knows how large a system prompt the command line takes", () => {
    expect(grokRulesFitArgv("x".repeat(20_000), "win32")).toBe(true);
    expect(grokRulesFitArgv("x".repeat(30_000), "win32")).toBe(false);
    // Quotes are escaped on Windows, which doubles them
    expect(grokRulesFitArgv('"'.repeat(15_000), "win32")).toBe(false);
    expect(grokRulesFitArgv("x".repeat(90_000), "linux")).toBe(true);
    expect(grokRulesFitArgv("规".repeat(45_000), "linux")).toBe(false);
    expect(grokPromptWithRules("RULES", "hello").split("\n")).toEqual([
      expect.stringContaining("[PocketAgent system instructions"),
      "RULES",
      "[End of PocketAgent system instructions]",
      "",
      "hello",
    ]);
  });

  it("puts a system prompt too large for the command line at the top of the first prompt", async () => {
    const adapter = makeAdapter();
    const session = makeSession("grok");
    await ask(adapter, session, "hi", { name: "N".repeat(130_000), username: "pocket_bot" });
    const [first] = calls();
    expect(first.args).not.toContain("--rules");
    expect(first.prompt.startsWith("[PocketAgent system instructions")).toBe(true);
    expect(first.prompt).toContain("@pocket_bot");
    expect(first.prompt.endsWith("[End of PocketAgent system instructions]\n\nhi")).toBe(true);

    // One of ordinary size stays a system prompt
    await ask(adapter, makeSession("grok", { sessionId: "s2" }), "hi", { name: "Pocket", username: "pocket_bot" });
    const second = calls()[1];
    expect(second.args[second.args.indexOf("--rules") + 1]).toContain("@pocket_bot");
    expect(second.prompt).toBe("hi");
  });
});

describe("steer hooks, reviewed", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "pa-review-steer-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const item = (text: string): SteerItem => ({ sessionId: "s1", messageId: `m-${text}`, senderName: "Alice", text });
  const boxWith = (text: string) => {
    const box = new SteerMailbox();
    box.push(item(text));
    return box;
  };

  it.skipIf(process.platform === "win32")("names a node on PATH that links to the running one, so an upgrade does not break the hooks", () => {
    const bin = join(dir, "bin");
    const other = join(dir, "other");
    mkdirSync(bin);
    mkdirSync(other);
    symlinkSync(process.execPath, join(bin, "node"));
    writeFileSync(join(other, "node"), "#!/bin/sh\n");

    expect(resolveHookNode(process.execPath, [other, "relative", bin].join(delimiter))).toBe(join(bin, "node"));
    // A different node, or none, on PATH: the running binary itself
    expect(resolveHookNode(process.execPath, [other, join(dir, "missing")].join(delimiter))).toBe(process.execPath);
    expect(resolveHookNode(join(dir, "deleted", "node"), bin)).toBe(join(dir, "deleted", "node"));
    // The command the hook files carry starts a node that exists
    const program = /^'([^']+)' -e /.exec(steerHookCommand("grok", "Stop"))?.[1];
    expect(program && existsSync(program)).toBe(true);
  });

  it("writes a hook file only when its content changes, and leaves no partial file", () => {
    const file = join(dir, "nested", "hooks.json");
    expect(writeHookFile(file, "one")).toBe(true);
    expect(writeHookFile(file, "one")).toBe(false);
    expect(writeHookFile(file, "two")).toBe(true);
    expect(readFileSync(file, "utf-8")).toBe("two");
    expect(readdirSync(join(dir, "nested"))).toEqual(["hooks.json"]);
  });

  it("gives nothing to the hook of an engine that does not run the session's turn", () => {
    const box = boxWith("for claude");
    // A grok started from the Claude turn's shell inherits the session id and fires the global Grok hook
    expect(answerSteerHook(box, "grok", "PostToolUse", "s1", {}, undefined, { engine: "claude" })).toEqual({ output: {}, delivered: [] });
    expect(box.pending("s1")).toBe(1);
    const own = answerSteerHook(box, "claude", "PostToolUse", "s1", {}, undefined, { engine: "claude" });
    expect(own.delivered.map((i) => i.text)).toEqual(["for claude"]);
  });

  it("gives an Antigravity hook the messages only from the session's own conversation", () => {
    const box = boxWith("for agy");
    const expected = { engine: "agy", agyConversationId: "main" };
    expect(answerSteerHook(box, "agy", "PreInvocation", "s1", { conversationId: "old" }, undefined, expected).output).toEqual({});
    expect(answerSteerHook(box, "agy", "PreInvocation", "s1", {}, undefined, expected).output).toEqual({});
    // The session has no conversation (the old one is writing its handover note): no hook may take the message
    expect(answerSteerHook(box, "agy", "PreInvocation", "s1", { conversationId: "old" }, undefined, { engine: "agy", agyConversationId: null }).output).toEqual({});
    expect(box.pending("s1")).toBe(1);
    const main = answerSteerHook(box, "agy", "PreInvocation", "s1", { conversationId: "main" }, undefined, expected);
    expect((main.output as any).injectSteps[0].userMessage).toContain("for agy");
  });

  it("gives a Grok hook nothing when it names another Grok session", () => {
    const box = boxWith("for grok");
    const expected = { engine: "grok", grokSessionId: "mine" };
    expect(answerSteerHook(box, "grok", "PostToolUse", "s1", { session_id: "other" }, undefined, expected).output).toEqual({});
    expect(answerSteerHook(box, "grok", "PostToolUse", "s1", { sessionId: "other" }, undefined, expected).output).toEqual({});
    expect(box.pending("s1")).toBe(1);
    // A payload without a session id is not told apart
    expect(answerSteerHook(box, "grok", "PostToolUse", "s1", {}, undefined, expected).delivered).toHaveLength(1);
    const again = boxWith("for grok");
    expect(answerSteerHook(again, "grok", "PostToolUse", "s1", { session_id: "mine" }, undefined, expected).delivered).toHaveLength(1);
  });

  it("answers as before when the caller says nothing about the turn", () => {
    expect(answerSteerHook(boxWith("x"), "grok", "PostToolUse", "s1", { session_id: "any" }).delivered).toHaveLength(1);
    expect(answerSteerHook(boxWith("x"), "agy", "PreInvocation", "s1", { conversationId: "any" }).delivered).toHaveLength(1);
  });
});

describe("engine discovery, reviewed", () => {
  let dir: string;
  let counter: string;
  const savedHome = process.env.HOME;
  const savedGrokHome = process.env.GROK_HOME;
  const runs = () => (existsSync(counter) ? readFileSync(counter, "utf-8").trim().split("\n").length : 0);
  const script = (name: string, body: string) => {
    const file = join(dir, name);
    writeFileSync(file, `#!/bin/sh\necho run >> "${counter}"\n${body}\n`);
    chmodSync(file, 0o755);
    return file;
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "pa-review-discovery-"));
    counter = join(dir, "runs");
    process.env.GROK_HOME = join(dir, "grok-home");
    vi.useFakeTimers({ toFake: ["Date"] });
  });
  afterEach(() => {
    vi.useRealTimers();
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    if (savedGrokHome === undefined) delete process.env.GROK_HOME;
    else process.env.GROK_HOME = savedGrokHome;
    rmSync(dir, { recursive: true, force: true });
  });
  const later = (ms: number) => vi.setSystemTime(Date.now() + ms);

  it("falls back to the known Antigravity models when `agy models` lists nothing it can read", async () => {
    const caps = await discoverAgyCapabilities(script("agy-notice", 'echo "Please sign in to continue."'), [], true);
    expect(caps.models.map((m) => m.id)).toContain("gemini-4-argon-high");
  });

  it("asks Antigravity again soon after a failed listing, and keeps a good one for longer", async () => {
    const failing = script("agy-failing", "exit 1");
    await discoverAgyCapabilities(failing, [], true);
    await discoverAgyCapabilities(failing);
    expect(runs()).toBe(1);
    later(31_000);
    await discoverAgyCapabilities(failing);
    expect(runs()).toBe(2);

    const working = script("agy-working", "printf 'gemini-4-argon-high\\tGemini 4 Argon (High)\\n'");
    const caps = await discoverAgyCapabilities(working, [], true);
    expect(caps.models.map((m) => m.id)).toEqual(["gemini-4-argon-high"]);
    later(31_000);
    await discoverAgyCapabilities(working);
    expect(runs()).toBe(3);
    later(15 * 60_000);
    await discoverAgyCapabilities(working);
    expect(runs()).toBe(4);
  });

  it("asks Grok again soon after a failed listing, and keeps a good one for longer", async () => {
    const failing = script("grok-failing", "exit 1");
    await discoverGrokCapabilities(failing, [], true);
    later(29_000);
    await discoverGrokCapabilities(failing);
    expect(runs()).toBe(1);
    later(2_000);
    await discoverGrokCapabilities(failing);
    expect(runs()).toBe(2);

    const working = script("grok-working", "printf 'Default model: grok-4.7\\n\\nAvailable models:\\n  * grok-4.7 (default)\\n'");
    await discoverGrokCapabilities(working, [], true);
    later(31_000);
    await discoverGrokCapabilities(working);
    expect(runs()).toBe(3);
  });

  it("finds Grok's model cache under the home folder when GROK_HOME is not set", async () => {
    delete process.env.GROK_HOME;
    process.env.HOME = join(dir, "home");
    mkdirSync(join(dir, "home", ".grok"), { recursive: true });
    writeFileSync(join(dir, "home", ".grok", "models_cache.json"), JSON.stringify({ models: { "grok-from-cache": { info: { name: "From Cache" } } } }));
    const caps = await discoverGrokCapabilities(join(dir, "no-such-grok"), [], true);
    expect(caps.models.map((m) => m.id)).toEqual(["grok-from-cache"]);
  });
});
