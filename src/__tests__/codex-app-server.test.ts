import { mkdirSync, renameSync, chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { codexThreadCreatedAt } from "../engines/codex/rollout.js";
import { CodexEngineAdapter } from "../engines/codex/adapter.js";
import { appServerExtraArgs, codexConfigFingerprint } from "../engines/codex/app-server.js";
import type { EngineEvent, EngineRuntimeConfig } from "../engines/types.js";
import type { Session } from "../sessions/types.js";

// Stands in for the Codex CLI: logs every start and request, and acts by the text of the message
const FAKE_CODEX = `#!/usr/bin/env node
const fs = require("node:fs");
const log = (o) => fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify(o) + "\\n");
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const mode = fs.readFileSync(process.env.FAKE_LOG + ".mode", "utf-8");
const args = process.argv.slice(2);
const server = args[0] === "app-server";
log({ start: server ? "app-server" : "exec", args });
const archived = (id) => "session " + id + " is archived. Run \`codex unarchive " + id + "\` to unarchive it first.";
if (args[0] === "unarchive") {
  fs.writeFileSync(process.env.FAKE_LOG + ".restored", args[1]);
} else if (!server && mode.startsWith("archived")) {
  process.stdin.resume().on("end", () => {
    const id = args[args.indexOf("resume") + 1];
    if (fs.existsSync(process.env.FAKE_LOG + ".restored") && mode !== "archived-again") {
      out({ type: "thread.started", thread_id: id });
      out({ type: "item.completed", item: { type: "agent_message", text: "restored" } });
      return out({ type: "turn.completed" });
    }
    if (mode === "archived-midturn") out({ type: "turn.started" });
    if (mode === "archived-stderr") console.error("Error: " + archived(id));
    else out({ type: "turn.failed", error: { message: archived(id) } });
    process.exitCode = 1;
  });
} else if (!server) {
  process.stdin.resume().on("end", () => {
    out({ type: "thread.started", thread_id: "exec-thread" });
    out({ type: "item.completed", item: { type: "agent_message", text: "from exec" } });
    out({ type: "turn.completed" });
  });
} else if (mode === "old") {
  console.error("error: unrecognized subcommand 'app-server'");
  process.exit(2);
} else {
  let thread, turn = 0, restored = false;
  const note = (method, params) => out({ method, params: { threadId: thread, turnId: "turn-" + turn, ...params } });
  const done = (status, error = null) => note("turn/completed", { turn: { id: "turn-" + turn, status, error } });
  const say = (text) => note("item/completed", { item: { type: "agentMessage", id: "m", text } });
  require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
    const { id, method, params, result } = JSON.parse(line);
    log({ method, params, result });
    if (!method) { say("approval " + result.decision); return done("completed"); }
    if (id === undefined) return;
    if (method === "thread/resume" && params.threadId === "gone") return out({ id, error: { message: "no rollout found for thread id gone" } });
    if (method === "thread/resume" && (mode.startsWith("archived") || fs.existsSync(process.env.FAKE_LOG + ".moved")) && !restored)
      return out({ id, error: { message: archived(mode === "archived-other" ? "other" : params.threadId) } });
    if (method === "thread/unarchive") {
      if (mode === "archived-missing") return out({ id, error: { message: "thread not found" } });
      if (mode === "archived-denied") return out({ id, error: { message: "permission denied" } });
      restored = mode !== "archived-again";
    }
    if (method === "thread/start") thread = "thread-new";
    if (method === "thread/resume") thread = params.threadId;
    if (method === "turn/start") turn++;
    if (method === "turn/steer" && params.expectedTurnId !== "turn-" + turn) return out({ id, error: { message: "no such turn" } });
    out({ id, result: method === "thread/start" ? { thread: { id: thread } } : method === "turn/start" ? { turn: { id: "turn-" + turn } } : method === "config/read" ? { config: { model: "configured" } } : {} });
    if (method === "turn/interrupt") return done("interrupted");
    if (method === "turn/steer") { say("heard " + params.input[0].text); return done("completed"); }
    if (method !== "turn/start") return;
    note("turn/started", {});
    // A first message comes after the instructions
    const text = params.input[0].text.split("\\n").at(-1);
    if (/hang/.test(text)) return;
    if (/crash/.test(text)) { console.error("out of memory"); process.exit(3); }
    if (/fail/.test(text)) return done("failed", { message: "stream disconnected", additionalDetails: "tls handshake eof" });
    if (/approve/.test(text)) return out({ id: 900, method: "item/commandExecution/requestApproval", params: { threadId: thread } });
    note("error", { willRetry: true, error: { message: "Reconnecting... 2/5", additionalDetails: "websocket closed by server" } });
    note("item/started", { item: { type: "commandExecution", id: "c", command: "ls" } });
    note("item/completed", { threadId: "subagent", item: { type: "agentMessage", id: "s", text: "not for the chat" } });
    note("thread/tokenUsage/updated", { turnId: "an earlier turn", tokenUsage: { last: { outputTokens: 1000 } } });
    note("thread/tokenUsage/updated", { tokenUsage: { last: { outputTokens: 5 } } });
    note("item/agentMessage/delta", { itemId: "m", delta: "ans" });
    note("item/agentMessage/delta", { itemId: "m", delta: "wer" });
    say("answer " + turn);
    done("completed");
  });
}
`;

describe.skipIf(process.platform === "win32")("Codex app-server", () => {
  let dir: string;
  let adapter: CodexEngineAdapter;
  let session: Session;
  const saved = { log: process.env.FAKE_LOG, home: process.env.CODEX_HOME };

  const config = (over: Partial<EngineRuntimeConfig> = {}): EngineRuntimeConfig => ({
    type: "codex", binary: join(dir, "codex"), extraArgs: [], agentsDir: join(dir, "agents"), workspaceDir: join(dir, "ws"),
    apiPort: 0, maxProcesses: 2, idleTimeoutMs: 60000,
    codex: { sandbox: "danger-full-access", approvalPolicy: "never", appServer: true },
    ...over,
  });
  const create = (over?: Partial<EngineRuntimeConfig>) => new CodexEngineAdapter(config(over), pino({ level: "silent" }));
  const newSession = (sessionId: string) =>
    ({ sessionId, chatId: sessionId, channelType: "telegram", activeEngine: "codex", turns: [] }) as unknown as Session;
  const send = async (text: string, to = session) => {
    const events: EngineEvent[] = [];
    for await (const event of adapter.sendMessage(to, text, "bot")) events.push(event);
    return events;
  };
  const logged = () => readFileSync(process.env.FAKE_LOG!, "utf-8").trim().split("\n").map((l) => JSON.parse(l));
  const starts = () => logged().filter((l) => l.start).map((l) => l.start);
  const last = (method: string) => logged().filter((l) => l.method === method).at(-1)?.params;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "pa-codex-server-"));
    writeFileSync(join(dir, "codex"), FAKE_CODEX);
    chmodSync(join(dir, "codex"), 0o755);
    process.env.FAKE_LOG = join(dir, "log");
    process.env.CODEX_HOME = dir;
    writeFileSync(join(dir, "log.mode"), "");
    adapter = create();
    session = newSession("s");
  });

  afterEach(async () => {
    await adapter.shutdown();
    for (const [key, value] of [["FAKE_LOG", saved.log], ["CODEX_HOME", saved.home]] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  });

  it("answers every message of a conversation from one process", async () => {
    expect(await send("one")).toEqual([
      { type: "session_started", sessionId: "thread-new" },
      { type: "tool_started", name: "Network", detail: "Reconnecting... 2/5 (websocket closed by server)" },
      { type: "tool_started", name: "Bash", detail: "ls" },
      { type: "preview", text: "ans" },
      { type: "preview", text: "answer" },
      { type: "text", text: "answer 1" },
      { type: "result", isError: false },
    ]);
    expect((await send("two")).at(-2)).toEqual({ type: "text", text: "answer 2" });
    expect(starts()).toEqual(["app-server"]);
    expect(session.usage?.outputTokens).toBe(10);
  });

  it("resumes the thread in a new process when the model, the configuration or the sign-in changed", async () => {
    await send("one");
    session.engineModels = { codex: "other" };
    await send("two");
    expect(last("thread/resume")).toMatchObject({ threadId: "thread-new", model: "other" });
    expect(last("turn/start").model).toBe("other");
    session.engineModels = {};
    await send("three");
    expect(last("turn/start").model).toBe("configured");
    writeFileSync(join(dir, "auth.json"), "{}");
    await send("four");
    expect(starts()).toHaveLength(4);
  });

  const archivedId = "01900000-1234-7000-8000-0123456789ab";
  function archived(mode: string, exec = false) {
    session.codexSessionId = archivedId;
    writeFileSync(join(dir, "log.mode"), mode);
    if (exec) adapter.updateConfig({ codex: { sandbox: "read-only", approvalPolicy: "never", appServer: false } });
  }

  it("unarchives an archived thread before submitting the message once", async () => {
    archived("archived");
    const events = await send("hello");
    expect(events.at(-1)).toEqual({ type: "result", isError: false });
    expect(events.some(e => e.type === "error")).toBe(false);
    expect(logged().filter(l => /^(thread|turn)\//.test(l.method)).map(l => l.method)).toEqual([
      "thread/resume", "thread/unarchive", "thread/resume", "turn/start",
    ]);
    expect(last("thread/unarchive")).toEqual({ threadId: archivedId });
    expect(last("turn/start").threadId).toBe(archivedId);
    expect(session.codexSessionId).toBe(archivedId);
  });

  it("reconnects when Desktop archived the loaded session between messages", async () => {
    session.codexSessionId = archivedId;
    const d = codexThreadCreatedAt(archivedId)!;
    const folder = join(dir, "sessions", String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, "0"), String(d.getDate()).padStart(2, "0"));
    mkdirSync(folder, { recursive: true });
    const file = join(folder, "rollout-test-" + archivedId + ".jsonl");
    writeFileSync(file, "");
    await send("first");
    renameSync(file, join(dir, "log.moved"));
    expect((await send("second")).at(-1)).toEqual({ type: "result", isError: false });
    expect(starts()).toEqual(["app-server", "app-server"]);
    expect(last("thread/unarchive")).toEqual({ threadId: archivedId });
    expect(logged().filter(l => l.method === "turn/start").map(l => l.params.input[0].text)).toEqual(["first", "second"]);
  });

  it.each(["archived-denied", "archived-missing", "archived-again", "archived-other"])("keeps the original thread on %s", async mode => {
    archived(mode);
    const events = await send("hello");
    expect(events.at(-1)).toMatchObject({ isError: true, result: expect.stringContaining(mode === "archived-denied" ? "permission denied" : mode === "archived-missing" ? "thread not found" : "archived") });
    expect(logged().filter(l => l.method === "thread/unarchive")).toHaveLength(mode === "archived-other" ? 0 : 1);
    expect(last("turn/start")).toBeUndefined();
    expect(session.codexSessionId).toBe(archivedId);
  });

  it.each(["archived-json", "archived-stderr"])("recovers from %s in exec", async mode => {
    archived(mode, true);
    const events = await send("hello");
    expect(events.filter(e => e.type === "error" || e.type === "result")).toEqual([{ type: "result", isError: false }]);
    expect(logged().map(l => l.args)).toEqual([expect.arrayContaining(["resume", archivedId]), ["unarchive", archivedId], expect.arrayContaining(["resume", archivedId])]);
    expect(session.codexSessionId).toBe(archivedId);
  });

  it.each(["archived-again", "archived-midturn"])("does not replay exec work on %s", async mode => {
    archived(mode, true);
    expect((await send("hello")).at(-1)).toMatchObject({ isError: true, result: expect.stringContaining("archived") });
    expect(logged()).toHaveLength(mode === "archived-again" ? 3 : 1);
    expect(session.codexSessionId).toBe(archivedId);
  });

  it("starts a new thread when the old one is gone", async () => {
    session.codexSessionId = "gone";
    expect((await send("hello")).at(-1)).toEqual({ type: "result", isError: false });
    expect(session.codexSessionId).toBe("thread-new");
  });

  it("stops a running turn, and leaves no process behind", async () => {
    const turn = send("hang");
    await expect.poll(() => logged().some((l) => l.method === "turn/start")).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(adapter.sendControl("s", { subtype: "interrupt" })).toBe(true);
    expect((await turn).at(-1)).toEqual({ type: "result", result: "(Interrupted)", isError: false });
    expect((await send("again")).at(-1)).toEqual({ type: "result", isError: false });
    expect(starts()).toHaveLength(2);
  });

  it("takes a message into the running turn, even while that is still starting, and none between turns", async () => {
    expect(await adapter.steer("s", "nobody")).toBe(false);
    const turn = send("hang");
    expect(await adapter.steer("s", "use python")).toBe(true);
    expect(last("turn/steer")).toMatchObject({ threadId: "thread-new", expectedTurnId: "turn-1" });
    expect((await turn).slice(-2)).toEqual([{ type: "text", text: "heard use python" }, { type: "result", isError: false }]);
    expect(await adapter.steer("s", "too late")).toBe(false);
    // codex exec cannot take any
    expect(adapter.supportsSteer).toBe(true);
    adapter.updateConfig({ codex: { sandbox: "danger-full-access", approvalPolicy: "never", appServer: false } });
    expect(adapter.supportsSteer).toBe(false);
  });

  it("reports a failed turn and a crash with their reason, then works again", async () => {
    expect((await send("fail")).at(-1)).toEqual({ type: "result", isError: true, result: "stream disconnected (tls handshake eof)" });
    expect((await send("crash")).at(-1)).toMatchObject({ isError: true, result: expect.stringMatching(/code 3.*out of memory/s) });
    expect((await send("fine")).at(-1)).toEqual({ type: "result", isError: false });
  });

  it("declines approvals, which nobody could give", async () => {
    expect((await send("approve")).at(-2)).toEqual({ type: "text", text: "approval decline" });
  });

  it("uses codex exec with a CLI or an option the app-server does not support", async () => {
    writeFileSync(join(dir, "log.mode"), "old");
    expect((await send("one")).at(-2)).toEqual({ type: "text", text: "from exec" });
    await send("two");
    expect(starts()).toEqual(["app-server", "exec", "exec"]);
    expect(appServerExtraArgs(["-c", "a=1", "--enable=x"])).toEqual(["-c", "a=1", "--enable=x"]);
    expect(appServerExtraArgs(["--profile", "work"])).toBeUndefined();
  });

  it("ends the process of a conversation that is idle or makes room for another", async () => {
    await adapter.shutdown();
    adapter = create({ maxProcesses: 1, idleTimeoutMs: 300 });
    await send("one");
    const first = adapter.acquire(session, "bot").process!;
    await send("two", newSession("other"));
    await expect.poll(() => first.exitCode ?? first.signalCode).not.toBeNull();
    await expect.poll(() => adapter.getRunningCount()).toBe(0);
  });

  it("ignores the project entries Codex adds to its own configuration", () => {
    writeFileSync(join(dir, "config.toml"), 'model = "a"\n\n[tui]\nx = 1\n');
    const before = codexConfigFingerprint(dir);
    writeFileSync(join(dir, "config.toml"), 'model = "a"\n\n[projects."/a"]\ntrust_level = "trusted"\n\n[tui]\nx = 1\n');
    expect(codexConfigFingerprint(dir)).toBe(before);
    writeFileSync(join(dir, "config.toml"), 'model = "b"\n\n[tui]\nx = 1\n');
    expect(codexConfigFingerprint(dir)).not.toBe(before);
  });
});
