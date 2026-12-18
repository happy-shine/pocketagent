import { spawn } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CodexEngineAdapter } from "../engines/codex/adapter.js";
import { buildAppServerArgs, CodexAppServer } from "../engines/codex/app-server.js";
import { discoverCodexCapabilities } from "../engines/codex/discovery.js";
import { buildCodexSpawnArgs } from "../engines/codex/parser.js";
import type { EngineEvent, EngineRuntimeConfig } from "../engines/types.js";
import type { Session } from "../sessions/types.js";

// What clap prints, word for word: the reason first, then usage hints that fill the last lines
const CLAP_NO_SUBCOMMAND = "error: unrecognized subcommand 'app-server'\n\nUsage: codex [OPTIONS] [PROMPT]\n       codex [OPTIONS] <COMMAND> [ARGS]\n\nFor more information, try '--help'.";
const CLAP_BAD_ARGUMENT = "error: unexpected argument '--bogus' found\n\n  tip: to pass '--bogus' as a value, use '-- --bogus'\n\nUsage: codex exec [OPTIONS] [PROMPT]\n       codex exec [OPTIONS] <COMMAND> [ARGS]\n\nFor more information, try '--help'.";
const OFFLINE = "Reconnecting... waiting for network (Connection failed: error sending request)";

// Stands in for the Codex CLI: logs every start, prompt and request, and acts by the mode file and the message
const FAKE_CODEX = `#!/usr/bin/env node
const fs = require("node:fs");
const log = (o) => fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify(o) + "\\n");
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const mode = fs.readFileSync(process.env.FAKE_LOG + ".mode", "utf-8");
const args = process.argv.slice(2);
const server = args[0] === "app-server";
log({ start: server ? "app-server" : "exec", pid: process.pid, args, env: { session: process.env.POCKETAGENT_SESSION_ID, other: process.env.CLAUDE_CODE_SESSION_ID } });
const stay = () => setInterval(() => {}, 1000);
if (mode === "stubborn") { process.on("SIGTERM", () => {}); stay(); }
if (!server) {
  if (mode === "usage") { console.error(${JSON.stringify(CLAP_BAD_ARGUMENT)}); process.exit(2); }
  let prompt = "";
  process.stdin.on("data", (d) => { prompt += d; }).on("end", () => {
    log({ prompt });
    const text = prompt.split("\\n").at(-1);
    out({ type: "thread.started", thread_id: "exec-thread" });
    if (/hang/.test(text)) { process.on("SIGINT", () => process.exit(130)); return stay(); }
    if (/offline/.test(text)) out({ type: "error", message: ${JSON.stringify(OFFLINE)} });
    if (/notice/.test(text)) out({ type: "error", message: "model metadata not found" });
    if (/dies/.test(text)) { process.exitCode = 1; return; }
    out({ type: "item.completed", item: { type: "agent_message", text: "from exec" } });
    out({ type: "turn.completed" });
  });
} else if (mode === "old" || mode === "slow-old") {
  setTimeout(() => { console.error(${JSON.stringify(CLAP_NO_SUBCOMMAND)}); process.exit(2); }, mode === "old" ? 0 : 300);
} else {
  let thread, turn = 0;
  const note = (method, params) => out({ method, params: { threadId: thread, turnId: "turn-" + turn, ...params } });
  const done = (status) => note("turn/completed", { turn: { id: "turn-" + turn, status, error: null } });
  const say = (text) => note("item/completed", { item: { type: "agentMessage", id: "m", text } });
  require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
    const { id, method, params } = JSON.parse(line);
    log({ method, params });
    if (id === undefined) return;
    if (method === "thread/resume" && params.threadId === "bad") return out({ id, error: { code: -32600, message: "invalid session id: invalid character: expected an optional prefix of \`urn:uuid:\` followed by [0-9a-fA-F-], found \`b\` at 1" } });
    if (method === "thread/start") thread = "thread-new";
    if (method === "thread/resume") thread = params.threadId;
    if (method === "turn/start") turn++;
    const answer = () => out({ id, result: method === "thread/start" ? { thread: { id: thread } } : method === "turn/start" ? { turn: { id: "turn-" + turn } } : {} });
    if (method === "turn/start" && mode === "slow-start") return setTimeout(answer, 300);
    answer();
    if (method === "turn/interrupt") return done("interrupted");
    if (method === "turn/steer") { say("heard " + params.input[0].text); return /last/.test(params.input[0].text) ? done("completed") : undefined; }
    if (method !== "turn/start") return;
    const text = params.input[0].text.split("\\n").at(-1);
    if (/hang/.test(text)) return;
    if (/offline/.test(text)) {
      note("error", { willRetry: true, error: { message: "Reconnecting... waiting for network" } });
      note("error", { willRetry: true, error: { message: "Reconnecting... waiting for network" } });
    }
    say("answer " + turn);
    done("completed");
  });
}
`;

const gone = (pid: number) => {
  try {
    process.kill(pid, 0);
    return false;
  } catch {
    return true;
  }
};

describe.skipIf(process.platform === "win32")("Codex adapter, reviewed", () => {
  let dir: string;
  let adapter: CodexEngineAdapter;
  let session: Session;
  let logLines: Array<{ level: number; msg: string }>;
  const savedEnv: Record<string, string | undefined> = {};
  const setEnv = (name: string, value: string) => {
    if (!(name in savedEnv)) savedEnv[name] = process.env[name];
    process.env[name] = value;
  };

  const codex = (appServer: boolean, approvalPolicy: "never" | "untrusted" = "never") =>
    ({ sandbox: "danger-full-access" as const, approvalPolicy, appServer });
  const config = (over: Partial<EngineRuntimeConfig> = {}): EngineRuntimeConfig => ({
    type: "codex", binary: join(dir, "codex"), extraArgs: [], agentsDir: join(dir, "agents"), workspaceDir: join(dir, "ws"),
    apiPort: 0, maxProcesses: 2, idleTimeoutMs: 60000, codex: codex(true),
    ...over,
  });
  const create = (over?: Partial<EngineRuntimeConfig>) =>
    new CodexEngineAdapter(config(over), pino({ level: "info" }, { write: (line: string) => { logLines.push(JSON.parse(line)); } }));
  const newSession = (sessionId: string, over: Partial<Session> = {}) =>
    ({ sessionId, chatId: sessionId, channelType: "telegram", activeEngine: "codex", turns: [], ...over }) as unknown as Session;
  const send = async (text: string, to = session) => {
    const events: EngineEvent[] = [];
    for await (const event of adapter.sendMessage(to, text, "bot")) events.push(event);
    return events;
  };
  const mode = (name: string) => writeFileSync(join(dir, "log.mode"), name);
  const logged = () => readFileSync(join(dir, "log"), "utf-8").trim().split("\n").map((l) => JSON.parse(l));
  const starts = () => logged().filter((l) => l.start).map((l) => l.start);
  const requests = (method: string) => logged().filter((l) => l.method === method).map((l) => l.params);

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "pa-codex-review-"));
    writeFileSync(join(dir, "codex"), FAKE_CODEX);
    chmodSync(join(dir, "codex"), 0o755);
    setEnv("FAKE_LOG", join(dir, "log"));
    setEnv("CODEX_HOME", dir);
    mode("");
    logLines = [];
    adapter = create();
    session = newSession("s");
  });

  afterEach(async () => {
    await adapter.shutdown();
    for (const [name, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
      delete savedEnv[name];
    }
    rmSync(dir, { recursive: true, force: true });
  });

  describe("on codex exec", () => {
    beforeEach(() => {
      adapter = create({ codex: codex(false) });
    });

    it("answers although Codex reported a reconnect or a notice on the way", async () => {
      const normal = await send("plain");
      expect(normal.slice(-2)).toEqual([{ type: "text", text: "from exec" }, { type: "result", result: undefined, isError: false }]);
      expect(await send("offline", newSession("b"))).toEqual(normal);
      expect(await send("notice", newSession("c"))).toEqual(normal);
    });

    it("still fails a turn that ended without an answer, with the error Codex gave", async () => {
      expect((await send("notice dies")).slice(-2)).toEqual([
        { type: "error", message: "model metadata not found" },
        { type: "result", result: "model metadata not found", isError: true },
      ]);
      expect((await send("offline dies", newSession("b"))).at(-1)).toMatchObject({ isError: true, result: expect.stringContaining("code 1") });
    });

    it("passes the approval policy where codex exec reads it, and none it would quit over", async () => {
      const args = (approvalPolicy: "never" | "on-request" | "untrusted") =>
        buildCodexSpawnArgs({ binary: "codex", prompt: "", extraArgs: [], sandbox: "read-only", approvalPolicy }).args;
      expect(args("never")).not.toContain("--ask-for-approval");
      expect(args("never").slice(0, args("never").indexOf("exec")).join(" ")).toContain("-c approval_policy=never");
      expect(args("on-request")).toContain("approval_policy=on-request");
      expect(args("untrusted")).toContain("approval_policy=on-request");

      await adapter.shutdown();
      adapter = create({ codex: codex(false, "untrusted") });
      // "untrusted" means asking before commands, and exec cannot be asked: its nearest policy would run them all
      // in an unrestricted sandbox. The turn says so instead of running with less care than was configured.
      const started = () => { try { return logged().filter((l) => l.start).length; } catch { return 0; } };
      const before = started();
      expect((await send("one")).at(-1)).toMatchObject({ isError: true, result: expect.stringMatching(/"untrusted" needs the Codex app-server/) });
      expect(started()).toBe(before);
    });

    it("shows a usage error with its reason first", async () => {
      mode("usage");
      expect((await send("one")).at(-1)).toMatchObject({
        isError: true,
        result: expect.stringMatching(/^Codex exited with code 2: error: unexpected argument '--bogus' found\n/),
      });
    });

    it("says that the program is missing, not how spawning it failed", async () => {
      for (const appServer of [false, true]) {
        await adapter.shutdown();
        adapter = create({ binary: join(dir, "missing"), codex: codex(appServer) });
        const events = await send("one", newSession(`missing-${appServer}`));
        expect(events.at(-1)).toMatchObject({ isError: true, result: expect.stringMatching(/^Could not start Codex: the program ".*missing" was not found/) });
        expect(JSON.stringify(events)).not.toContain("ENOENT");
      }
    });
  });

  it("stops trying the app-server once clap said the CLI has none", async () => {
    mode("old");
    expect((await send("one")).at(-2)).toEqual({ type: "text", text: "from exec" });
    await send("two");
    expect(starts()).toEqual(["app-server", "exec", "exec"]);
    expect(adapter.supportsSteer).toBe(false);
  });

  it("takes no message into a turn on codex exec, without making it wait", async () => {
    await adapter.shutdown();
    adapter = create({ extraArgs: ["--profile", "work"] });
    const turn = send("hang");
    const asked = Date.now();
    expect(await adapter.steer("s", "use python")).toBe(false);
    expect(Date.now() - asked).toBeLessThan(1000);
    expect(logLines.some((l) => /app-server does not take/.test(l.msg))).toBe(true);
    await expect.poll(() => logged().some((l) => l.prompt)).toBe(true);
    expect(adapter.sendControl("s", { subtype: "interrupt" })).toBe(true);
    expect((await turn).at(-1)).toEqual({ type: "result", result: "(Interrupted)", isError: false });
    expect(starts()).toEqual(["exec"]);
  });

  it("gives a waiting message back at once when the turn falls back to codex exec", async () => {
    mode("slow-old");
    const turn = send("one");
    const asked = Date.now();
    expect(await adapter.steer("s", "use python")).toBe(false);
    expect(Date.now() - asked).toBeLessThan(5000);
    expect((await turn).at(-2)).toEqual({ type: "text", text: "from exec" });
  });

  it("hands messages sent while the turn is starting to Codex in the order they came", async () => {
    mode("slow-start");
    const turn = send("hang");
    const taken = await Promise.all([adapter.steer("s", "first"), adapter.steer("s", "second"), adapter.steer("s", "the last")]);
    expect(taken).toEqual([true, true, true]);
    expect(requests("turn/steer").map((p) => p.input[0].text)).toEqual(["first", "second", "the last"]);
    expect((await turn).filter((e) => e.type === "text").map((e) => (e as { text: string }).text))
      .toEqual(["heard first", "heard second", "heard the last"]);
  });

  it("does not deliver a message that gave up waiting for the turn", async () => {
    mode("slow-start");
    const proc = spawn(join(dir, "codex"), ["app-server"], { stdio: ["pipe", "pipe", "pipe"] });
    const server = new CodexAppServer(proc, "");
    try {
      await server.initialize();
      await server.start({ cwd: dir, approvalPolicy: "never", sandbox: "read-only" });
      const turn = server.turn("hang");
      const first = turn.next();
      await expect(server.steer("impatient", 50)).rejects.toThrow(/in time/);
      await Promise.all([server.steer("patient", 5000), server.steer("the last", 5000)]);
      for (let note = await first; !note.done; note = await turn.next());
      expect(requests("turn/steer").map((p) => p.input[0].text)).toEqual(["patient", "the last"]);
      // Between turns nothing waits for a turn that may never come
      await expect(server.steer("nobody", 5000)).rejects.toThrow(/No turn/);
    } finally {
      server.stop();
    }
  });

  it("ends an idle app-server when a turn goes to codex exec, so that /stop reaches the turn", async () => {
    await send("one");
    const idle = adapter.acquire(session, "bot").process!;
    adapter.updateConfig({ codex: codex(false) });
    const turn = send("hang");
    await expect.poll(() => logged().some((l) => l.prompt)).toBe(true);
    await expect.poll(() => idle.exitCode ?? idle.signalCode).not.toBeNull();
    expect(adapter.sendControl("s", { subtype: "interrupt" })).toBe(true);
    expect((await turn).at(-1)).toEqual({ type: "result", result: "(Interrupted)", isError: false });
    expect(starts()).toEqual(["app-server", "exec"]);
  });

  it("shows a reconnect as a step, once for as long as the notice stays the same", async () => {
    expect(await send("offline")).toEqual([
      { type: "session_started", sessionId: "thread-new" },
      { type: "tool_started", name: "Network", detail: "Reconnecting... waiting for network" },
      { type: "text", text: "answer 1" },
      { type: "result", isError: false },
    ]);
  });

  it("leaves the instructions to the AGENTS.md Codex reads itself, with room for all of it", async () => {
    const limit = "project_doc_max_bytes=262144";
    expect(buildCodexSpawnArgs({ binary: "codex", prompt: "", extraArgs: [], sandbox: "read-only", approvalPolicy: "never" }).args).toContain(limit);
    expect(buildAppServerArgs({ extraArgs: [], sandbox: "read-only" })).toContain(limit);

    await send("hello");
    expect(requests("turn/start")[0].input[0].text).toBe("hello");
    expect(readFileSync(join(adapter.getWorkspaceDir("s")!, "AGENTS.md"), "utf-8").length).toBeGreaterThan(100);

    await adapter.shutdown();
    adapter = create({ codex: codex(false) });
    await send("hello", newSession("on-exec"));
    expect(logged().find((l) => l.prompt)?.prompt).toBe("hello");
  });

  it("starts a new thread when the stored id is not one Codex could have given", async () => {
    session.codexSessionId = "bad";
    expect((await send("hello")).at(-1)).toEqual({ type: "result", isError: false });
    expect(session.codexSessionId).toBe("thread-new");
  });

  it("gives its processes the session, and not the identity of an agent session that started the gateway", async () => {
    setEnv("CLAUDE_CODE_SESSION_ID", "someone-else");
    setEnv("POCKETAGENT_SESSION_ID", "someone-else");
    await send("one");
    adapter.updateConfig({ codex: codex(false) });
    await send("two");
    expect(logged().filter((l) => l.start).map((l) => [l.start, l.env])).toEqual([
      ["app-server", { session: "s" }],
      ["exec", { session: "s" }],
    ]);
  });

  it("leaves no process behind on shutdown, also one that ignores being asked", async () => {
    mode("stubborn");
    const onServer = send("hang");
    adapter.updateConfig({ codex: codex(false) });
    const onExec = send("hang", newSession("other"));
    await expect.poll(() => starts()).toHaveLength(2);
    const pids = logged().filter((l) => l.start).map((l) => l.pid as number);
    await adapter.shutdown();
    expect(pids.map(gone)).toEqual([true, true]);
    await Promise.all([onServer, onExec]);
  }, 15_000);
});

describe.skipIf(process.platform === "win32")("Codex model list", () => {
  let dir: string;
  const savedHome = process.env.CODEX_HOME;

  // `codex debug models`: counts its runs, and prints a catalog larger than execFile's default buffer
  const FAKE_MODELS = `#!/usr/bin/env node
const fs = require("node:fs");
fs.appendFileSync(__dirname + "/runs", "x");
if (fs.readFileSync(__dirname + "/mode", "utf-8") === "fail") process.exit(1);
setTimeout(() => process.stdout.write(JSON.stringify({ models: [{ slug: "big-model", visibility: "list", priority: 1, description: "x".repeat(2 * 1024 * 1024) }] })), 100);
`;
  const runs = () => readFileSync(join(dir, "runs"), "utf-8").length;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "pa-codex-models-"));
    writeFileSync(join(dir, "codex"), FAKE_MODELS);
    chmodSync(join(dir, "codex"), 0o755);
    writeFileSync(join(dir, "mode"), "ok");
    // No models_cache.json there to fall back on
    process.env.CODEX_HOME = dir;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (savedHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = savedHome;
    rmSync(dir, { recursive: true, force: true });
  });

  it("asks the CLI once for callers that come together, and takes a catalog of several megabytes", async () => {
    const binary = join(dir, "codex");
    const [a, b, c] = await Promise.all([
      discoverCodexCapabilities(binary, [], true),
      discoverCodexCapabilities(binary, [], true),
      discoverCodexCapabilities(binary),
    ]);
    expect(runs()).toBe(1);
    expect(a.models.map((m) => m.id)).toEqual(["big-model"]);
    expect(b).toBe(a);
    expect(c).toBe(a);
  });

  it("offers the built-in list after a failed lookup, and looks again half a minute later", async () => {
    const binary = join(dir, "codex");
    writeFileSync(join(dir, "mode"), "fail");
    const fallback = await discoverCodexCapabilities(binary, [], true);
    expect(fallback.models.map((m) => m.id)).toEqual(["gpt-6-astra", "gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna", "gpt-5.5", "gpt-5.3-codex-spark"]);
    expect(fallback.models.filter((m) => m.isDefault).map((m) => m.id)).toEqual(["gpt-6-astra"]);
    expect(fallback.models.find((m) => m.id === "gpt-5.6-sol")).toMatchObject({ defaultEffort: "low", supportedEfforts: expect.arrayContaining([{ id: "low", label: "Low", isDefault: true }]) });
    expect(fallback.models.find((m) => m.id === "gpt-5.6-luna")?.supportedEfforts?.map((e) => e.id)).toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect(fallback.models.find((m) => m.id === "gpt-5.5")?.supportedEfforts?.map((e) => e.id)).toEqual(["low", "medium", "high", "xhigh"]);
    expect(fallback.efforts.map((e) => e.id)).toEqual(["low", "medium", "high", "xhigh", "max", "ultra"]);

    writeFileSync(join(dir, "mode"), "ok");
    expect(await discoverCodexCapabilities(binary)).toBe(fallback);
    expect(runs()).toBe(1);

    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + 31_000);
    expect((await discoverCodexCapabilities(binary)).models.map((m) => m.id)).toEqual(["big-model"]);
    // A list that was read is kept for longer
    vi.spyOn(Date, "now").mockReturnValue(now + 10 * 60_000);
    await discoverCodexCapabilities(binary);
    expect(runs()).toBe(2);
  });
});
