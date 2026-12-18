import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import pino from "pino";
import { configSchema } from "../config/schema.js";
import { ClaudeEngineAdapter } from "../engines/claude/adapter.js";
import { discoverClaudeCapabilities } from "../engines/claude/discovery.js";
import { LineReader } from "../engines/line-reader.js";
import { EngineManager } from "../engines/manager.js";
import type { EngineEvent, EngineRuntimeConfig } from "../engines/types.js";
import type { Session } from "../sessions/types.js";

const log = pino({ level: "silent" });
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("Claude Code processes kept between turns", () => {
  let dir: string;
  const adapters: { shutdown(): Promise<void> }[] = [];
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "pa-claude-"));
  });
  afterEach(async () => {
    vi.useRealTimers();
    for (const a of adapters.splice(0)) await a.shutdown();
    rmSync(dir, { recursive: true, force: true });
  });

  /** A stand-in CLI: a Node script that logs its arguments to calls.log. `echo(m)` is how Claude Code replays a message. */
  function fake(script: string): string {
    const binary = join(dir, `fake-claude-${Math.random().toString(36).slice(2, 8)}.cjs`);
    writeFileSync(
      binary,
      `#!${process.execPath}
const fs = require("fs");
fs.appendFileSync(${JSON.stringify(join(dir, "calls.log"))}, JSON.stringify(process.argv.slice(2)) + "\\n");
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const onLine = (f) => require("readline").createInterface({ input: process.stdin }).on("line", (l) => f(JSON.parse(l)));
const arg = (name) => process.argv[process.argv.indexOf(name) + 1];
const say = (text) => out({ type: "assistant", session_id: "conv", message: { content: [{ type: "text", text }] } });
const echo = (m) => out({ type: "user", session_id: "conv", message: m.message, uuid: m.uuid, isReplay: true });
const done = (result) => out({ type: "result", session_id: "conv", result });
${script}`,
    );
    chmodSync(binary, 0o755);
    return binary;
  }
  function make(script: string, over: Partial<EngineRuntimeConfig> = {}): ClaudeEngineAdapter {
    const adapter = new ClaudeEngineAdapter(
      { type: "claude", binary: fake(script), extraArgs: [], maxProcesses: 4, idleTimeoutMs: 60_000, workspaceDir: join(dir, "ws"), apiPort: 1, agentsDir: join(dir, "agents"), ...over },
      log,
    );
    adapters.push(adapter);
    return adapter;
  }
  const calls = (): string[][] =>
    existsSync(join(dir, "calls.log")) ? readFileSync(join(dir, "calls.log"), "utf-8").trim().split("\n").map((l) => JSON.parse(l)) : [];
  const makeSession = (over: Partial<Session> = {}): Session => ({
    sessionId: "s1", chatId: "c1", channelType: "telegram", activeEngine: "claude", createdAt: 0, lastActiveAt: 0, isActive: true,
    sessionNum: 1, turns: [], ...over,
  }) as Session;
  async function ask(engine: Pick<ClaudeEngineAdapter, "sendMessage">, session: Session, text = "hi"): Promise<EngineEvent[]> {
    const events: EngineEvent[] = [];
    for await (const ev of engine.sendMessage(session, text, "bot")) events.push(ev);
    return events;
  }
  const said = (events: EngineEvent[]) => events.filter((e) => e.type === "text").map((e: any) => e.text).join("");

  // After its first answer the CLI starts a turn on its own (a background task finished); the second message
  // arrives while that turn runs. `rest` is what the CLI writes once it has the second message.
  const ownTurn = (rest: string) => `
let n = 0;
onLine((m) => {
  if (++n === 1) {
    echo(m); say("first answer"); done("first answer");
    setTimeout(() => {
      out({ type: "system", subtype: "init", session_id: "conv" });
      out({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "the build" } } });
    }, 30);
    return;
  }
  say("the build is done"); done("the build is done");
  ${rest}
});`;

  it("does not take the rest of a turn Claude began on its own for the reply to a message sent meanwhile", async () => {
    const adapter = make(ownTurn(`out({ type: "system", subtype: "init", session_id: "conv" }); echo(m); say("second answer"); done("second answer");`));
    const session = makeSession();
    expect((await ask(adapter, session, "one")).at(-1)).toMatchObject({ result: "first answer" });
    await wait(200);
    const events = await ask(adapter, session, "two");
    expect(said(events)).toBe("second answer");
    expect(events.at(-1)).toEqual({ type: "result", result: "second answer", isError: false });
    expect(calls()).toHaveLength(1);
    expect(calls()[0]).toContain("--replay-user-messages");
  });

  it("still ends the turn when the message is never echoed", async () => {
    const adapter = make(ownTurn(`say("second answer"); done("second answer");`));
    const session = makeSession();
    await ask(adapter, session, "one");
    await wait(200);
    expect((await ask(adapter, session, "two")).at(-1)).toEqual({ type: "result", result: "second answer", isError: false });
  });

  it("drops the whole of a line that began between turns", async () => {
    const stream = new PassThrough();
    const idle: string[] = [];
    const reader = new LineReader(stream, (line) => idle.push(line));
    const next = async () => {
      for await (const line of reader.lines()) return line;
    };
    stream.write('{"turn":1}\n{"late":1}\n');
    expect(await next()).toBe('{"turn":1}');
    // Read but not taken by the turn: it came after it
    expect(idle).toEqual(['{"late":1}']);
    stream.write('{"own":');
    await wait(10);
    const second = next();
    stream.write('"work"}\n{"turn":2}\n');
    expect(await second).toBe('{"turn":2}');
    expect(idle).toEqual(['{"late":1}', '{"own":"work"}']);
  });

  it("restarts Claude, resuming the conversation, when SOUL.md changed, and not otherwise", async () => {
    const adapter = make(`onLine((m) => { echo(m); done("ok"); });`);
    const session = makeSession();
    const soul = join(dir, "agents", "bot", "SOUL.md");
    mkdirSync(join(dir, "agents", "bot"), { recursive: true });
    writeFileSync(soul, "You are terse.");
    await ask(adapter, session);
    await ask(adapter, session);
    expect(calls()).toHaveLength(1);

    writeFileSync(soul, "You are chatty.");
    await ask(adapter, session);
    expect(calls()).toHaveLength(2);
    expect(calls()[1].join(" ")).toContain("--resume conv");
    expect(readFileSync(join(adapter.getWorkspaceDir("s1")!, "CLAUDE.md"), "utf-8")).toContain("You are chatty.");
  });

  it("lets a /stop end only the turn it was sent to", async () => {
    // The first turn ends as soon as it is stopped; the second one ignores the stop
    const adapter = make(`
let n = 0;
onLine((m) => {
  if (m.type === "control_request") { if (n === 1) done(""); return; }
  n++;
  echo(m); say("working " + n);
});`);
    const session = makeSession();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let stopped = () => {};
    const stopAtFirstText = async () => {
      const events: EngineEvent[] = [];
      for await (const ev of adapter.sendMessage(session, "hi", "bot")) {
        events.push(ev);
        if (ev.type === "text") {
          adapter.sendControl("s1", { subtype: "interrupt" });
          stopped();
        }
      }
      return events;
    };
    expect((await stopAtFirstText()).at(-1)).toEqual({ type: "result", result: "(Interrupted)", isError: false });

    vi.advanceTimersByTime(9000);
    const secondStop = new Promise<void>((resolve) => (stopped = resolve));
    const second = stopAtFirstText();
    await secondStop;
    // Ten seconds after the first stop, one and a half after the second
    vi.advanceTimersByTime(1500);
    expect(adapter.hasProcess("s1")).toBe(true);
    // The second turn's own ten seconds
    vi.advanceTimersByTime(9000);
    expect(adapter.hasProcess("s1")).toBe(false);
    expect((await second).at(-1)).toEqual({ type: "result", result: "(Interrupted)", isError: false });
  });

  it("explains a failure with what Claude wrote during that turn, not when it started", async () => {
    const adapter = make(`
console.error("Warning: MCP server foo failed to start");
let n = 0;
onLine((m) => {
  if (++n === 1) return done("ok");
  console.error("out of credits"); process.exitCode = 3; process.stdin.destroy();
});`);
    const session = makeSession();
    await ask(adapter, session);
    await wait(100);
    const error = (await ask(adapter, session)).find((e) => e.type === "error") as { message: string };
    expect(error.message).toMatch(/code 3.*out of credits/s);
    expect(error.message).not.toContain("MCP server");
  });

  describe("environment", () => {
    const names = ["CLAUDE_CODE_AUTO_COMPACT_WINDOW", "CLAUDE_CODE_DISABLE_AUTO_MEMORY", "CLAUDECODE"];
    let before: (string | undefined)[];
    beforeEach(() => {
      before = names.map((name) => process.env[name]);
      // As inherited from the shell that started the gateway
      process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = "999999";
      process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = "1";
      process.env.CLAUDECODE = "1";
    });
    afterEach(() => {
      names.forEach((name, i) => (before[i] === undefined ? delete process.env[name] : (process.env[name] = before[i])));
    });
    const PRINT_ENV = `onLine(() => done(JSON.stringify([${names.map((n) => `process.env.${n}`).join(", ")}, process.env.POCKETAGENT_SESSION_ID].map((v) => v ?? null))));`;
    const env = async (over: Partial<EngineRuntimeConfig>) =>
      JSON.parse(((await ask(make(PRINT_ENV, over), makeSession())).at(-1) as { result: string }).result);

    it("removes what the config says not to set, although the gateway inherited it", async () => {
      expect(await env({ contextLimitTokens: 0, nativeMemory: true })).toEqual([null, null, null, "s1"]);
    });

    it("sets what the config asks for over what the gateway inherited", async () => {
      expect(await env({ contextLimitTokens: 150_000, nativeMemory: false })).toEqual(["150000", "1", null, "s1"]);
    });
  });

  it("is gone when shutdown returns, also a process that ignores SIGTERM", async () => {
    const adapter = make(`process.on("SIGTERM", () => {}); onLine(() => done(String(process.pid)));`);
    const pid = Number(((await ask(adapter, makeSession())).at(-1) as { result: string }).result);
    expect(() => process.kill(pid, 0)).not.toThrow();
    await adapter.shutdown();
    expect(() => process.kill(pid, 0)).toThrow();
  }, 10_000);

  it("shows API retries and a compaction as status lines, each once", async () => {
    const adapter = make(`
onLine((m) => {
  out({ type: "system", subtype: "init", session_id: "conv" });
  out({ type: "system", subtype: "api_retry", attempt: 1, max_retries: 10, retry_delay_ms: 500, error_status: 529, error: "overloaded" });
  out({ type: "system", subtype: "api_retry", attempt: 2, max_retries: 10, retry_delay_ms: 1000, error_status: 529, error: "overloaded" });
  out({ type: "system", subtype: "status", status: "compacting" });
  out({ type: "system", subtype: "status", status: "compacting" });
  out({ type: "system", subtype: "compact_boundary", compact_metadata: { trigger: "auto", pre_tokens: 160000 } });
  out({ type: "system", subtype: "status", status: null });
  echo(m); say("answer"); done("answer");
});`);
    const session = makeSession();
    const events = await ask(adapter, session);
    expect(events.filter((e) => e.type === "tool_started").map((e: any) => e.name)).toEqual([
      "API busy, retrying (1/10)",
      "API busy, retrying (2/10)",
      "Compacting the conversation…",
    ]);
    expect(said(events)).toBe("answer");
    expect(session.usage?.compactions).toBe(1);
  });

  describe("through the engine manager", () => {
    const PRINT_ARGS = `onLine(() => done(["--model", "--effort"].map((name) => (process.argv.includes(name) ? arg(name) : "-")).join(" ")));`;
    const config = (claude: Record<string, unknown>, engines: Record<string, unknown> = {}) =>
      configSchema.parse({ engines: { ...engines, claude } }) as any;

    it("ends a session's processes of every engine, not only the one in use", async () => {
      const manager = new EngineManager(config({ binary: fake(PRINT_ARGS) }), log, 1, dir);
      adapters.push(manager);
      const session = makeSession();
      await ask(manager, session);
      const claude = manager.getAdapter("claude");
      expect(claude.hasProcess("s1")).toBe(true);

      // Switched to Codex, then deleted
      session.activeEngine = "codex";
      manager.release("s1", session.activeEngine);
      expect(claude.hasProcess("s1")).toBe(true);
      manager.releaseAll("s1");
      expect(claude.hasProcess("s1")).toBe(false);
    });

    it("gives an adapter the same settings on a config change as when it was made", async () => {
      const binary = fake(PRINT_ARGS);
      const manager = new EngineManager(config({ binary, model: "sonnet" }), log, 1, dir);
      adapters.push(manager);
      const session = makeSession();
      expect((await ask(manager, session)).at(-1)).toMatchObject({ result: "sonnet -" });
      const workspace = manager.getWorkspaceDir("s1", "claude");
      expect(workspace).toContain(join(dir, "workspaces"));
      expect(manager.getContextLimit("claude")).toBe(150_000);

      manager.updateConfig(config({ binary, model: "opus", effort: "max" }, { contextLimitTokens: 0 }));
      expect((await ask(manager, session)).at(-1)).toMatchObject({ result: "opus max" });
      expect(manager.getWorkspaceDir("s1", "claude")).toBe(workspace);
      expect(manager.getContextLimit("claude")).toBeUndefined();
    });
  });
});

describe("Claude model list", () => {
  let dir: string;
  let before: string | undefined;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "pa-claude-home-"));
    before = process.env.CLAUDE_CONFIG_DIR;
    // Claude Code's own variable for where its files are: the real ~/.claude is not read
    process.env.CLAUDE_CONFIG_DIR = dir;
    writeFileSync(
      join(dir, ".claude.json"),
      JSON.stringify({ additionalModelOptionsCache: [{ value: "claude-opus-4-8", label: "Opus 4.8", description: "Opus 4.8 · earlier model" }] }),
    );
  });
  afterEach(() => {
    if (before === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = before;
    rmSync(dir, { recursive: true, force: true });
  });
  const defaultOf = async (configured?: { model?: string; effort?: string }, refresh = true) =>
    (await discoverClaudeCapabilities("claude", [], refresh, configured)).models.filter((m) => m.isDefault).map((m) => m.id);

  it("marks the model Claude Code's settings name, also a variant of an alias", async () => {
    expect(await defaultOf()).toEqual(["sonnet"]);
    for (const [model, listed] of [["opus[1m]", "opus"], ["opusplan", "opus"], ["claude-fable-5", "fable"], ["claude-opus-4-8", "claude-opus-4-8"]]) {
      writeFileSync(join(dir, "settings.json"), JSON.stringify({ model }));
      expect(await defaultOf(), model).toEqual([listed]);
    }
  });

  it("marks the model and effort config.yaml sets for the engine, ahead of Claude Code's own", async () => {
    writeFileSync(join(dir, "settings.json"), JSON.stringify({ model: "opus" }));
    const caps = await discoverClaudeCapabilities("claude", [{ id: "claude-custom-x", label: "Custom X" }], true, { model: "haiku", effort: "MAX" });
    expect(caps.models.filter((m) => m.isDefault).map((m) => m.id)).toEqual(["haiku"]);
    for (const m of caps.models.filter((m) => m.supportedEfforts)) {
      expect(m.defaultEffort, m.id).toBe("max");
      expect(m.supportedEfforts!.filter((e) => e.isDefault).map((e) => e.id), m.id).toEqual(["max"]);
    }
    expect(caps.models.find((m) => m.id === "claude-custom-x")?.defaultEffort).toBe("max");

    // Asked again with another default, the cached list is not the answer
    expect(await defaultOf({ model: "opus[1m]" }, false)).toEqual(["opus"]);
    expect(await defaultOf({}, false)).toEqual(["opus"]);
    // A model outside the listed families is what runs, so it is listed
    const bedrock = await discoverClaudeCapabilities("claude", [], false, { model: "us.anthropic.some-model-v1:0" });
    expect(bedrock.models.find((m) => m.isDefault)).toMatchObject({ id: "us.anthropic.some-model-v1:0", label: "us.anthropic.some-model-v1:0" });
    // An effort Claude Code does not have changes nothing
    const odd = await discoverClaudeCapabilities("claude", [], false, { effort: "ultra" });
    expect(odd.models.find((m) => m.id === "opus")?.defaultEffort).toBe("medium");
  });

  it("names no version for an alias, and keeps the name of a model with an id of its own", async () => {
    const { models } = await discoverClaudeCapabilities("claude", [], true);
    for (const alias of ["sonnet", "opus", "fable", "haiku"]) {
      const model = models.find((m) => m.id === alias)!;
      expect(`${model.label} ${model.description}`, alias).not.toMatch(/\d/);
      expect(model.label).toContain("(latest)");
    }
    expect(models.find((m) => m.id === "claude-opus-4-8")?.label).toBe("Claude Opus 4.8");
  });
});
