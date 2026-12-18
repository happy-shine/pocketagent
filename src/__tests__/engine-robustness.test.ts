import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { AgyEngineAdapter } from "../engines/agy/adapter.js";
import { ClaudeEngineAdapter } from "../engines/claude/adapter.js";
import { CodexEngineAdapter } from "../engines/codex/adapter.js";
import type { EngineAdapter, EngineEvent } from "../engines/types.js";
import type { Session } from "../sessions/types.js";

const log = pino({ level: "silent" });

describe("engine processes that misbehave", () => {
  let dir: string;
  const adapters: EngineAdapter[] = [];
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "pa-engines-"));
  });
  afterEach(async () => {
    for (const a of adapters.splice(0)) await a.shutdown();
    rmSync(dir, { recursive: true, force: true });
  });

  /** A stand-in CLI: a Node script that logs its arguments to calls.log. */
  function make<T extends EngineAdapter>(Adapter: new (config: any, l: any) => T, type: string, script: string): T {
    const binary = join(dir, `fake-${type}.cjs`);
    writeFileSync(
      binary,
      `#!${process.execPath}
const fs = require("fs");
fs.appendFileSync(${JSON.stringify(join(dir, "calls.log"))}, JSON.stringify(process.argv.slice(2)) + "\\n");
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const onLine = (f) => require("readline").createInterface({ input: process.stdin }).on("line", (l) => f(JSON.parse(l)));
const arg = (name) => process.argv[process.argv.indexOf(name) + 1];
${script}`,
    );
    chmodSync(binary, 0o755);
    const adapter = new Adapter(
      { type, binary, extraArgs: [], maxProcesses: 4, idleTimeoutMs: 60_000, workspaceDir: join(dir, "ws"), apiPort: 1, agentsDir: join(dir, "agents") },
      log,
    );
    adapters.push(adapter);
    return adapter;
  }
  const calls = (): string[][] =>
    existsSync(join(dir, "calls.log")) ? readFileSync(join(dir, "calls.log"), "utf-8").trim().split("\n").map((l) => JSON.parse(l)) : [];
  const makeSession = (activeEngine: Session["activeEngine"], over: Partial<Session> = {}): Session => ({
    sessionId: "s1", chatId: "c1", channelType: "telegram", activeEngine, createdAt: 0, lastActiveAt: 0, isActive: true,
    sessionNum: 1, turns: [], ...over,
  }) as Session;
  async function ask(adapter: EngineAdapter, session: Session, text = "hi"): Promise<EngineEvent[]> {
    const events: EngineEvent[] = [];
    for await (const ev of adapter.sendMessage(session, text, "bot")) events.push(ev);
    return events;
  }
  const claudeEcho = `
let n = 0;
onLine((m) => {
  n++;
  out({ type: "result", session_id: "conv", result: "answer " + n + " " + arg("--model"), total_cost_usd: n * 0.5 });
});`;

  it.each([
    ["claude", ClaudeEngineAdapter],
    ["agy", AgyEngineAdapter],
  ] as const)("reports a %s process that dies mid-turn as a failure, with its stderr", async (type, Adapter) => {
    const adapter = make(Adapter as any, type, `onLine(() => { console.error("out of credits"); process.exitCode = 3; process.stdin.destroy(); });`);
    const events = await ask(adapter, makeSession(type));
    expect(events.at(-2)).toMatchObject({ type: "error", message: expect.stringMatching(/code 3.*out of credits/) });
    expect(events.at(-1)).toMatchObject({ type: "result", isError: true });
  });

  it("restarts Claude with --resume after the model changed, and keeps the process otherwise", async () => {
    const adapter = make(ClaudeEngineAdapter, "claude", claudeEcho);
    const session = makeSession("claude", { engineModels: { claude: "opus" } });
    expect((await ask(adapter, session)).at(-1)).toMatchObject({ result: "answer 1 opus" });
    expect((await ask(adapter, session)).at(-1)).toMatchObject({ result: "answer 2 opus" });
    session.engineModels = { claude: "sonnet" };
    expect((await ask(adapter, session)).at(-1)).toMatchObject({ result: "answer 1 sonnet" });
    expect(calls()).toHaveLength(2);
    expect(calls()[1].join(" ")).toContain("--resume conv");
  });

  it("adds up what Claude turns cost, not the running totals", async () => {
    const adapter = make(ClaudeEngineAdapter, "claude", claudeEcho);
    const session = makeSession("claude");
    for (let i = 0; i < 3; i++) await ask(adapter, session);
    expect(session.usage?.totalCostUsd).toBeCloseTo(1.5);
  });

  it("does not take output Claude wrote between turns for the next answer", async () => {
    const adapter = make(ClaudeEngineAdapter, "claude", `
onLine((m) => {
  const q = m.message.content;
  out({ type: "result", session_id: "conv", result: "re: " + q });
  if (q === "one") setTimeout(() => out({ type: "result", session_id: "conv", result: "background task done" }), 20);
});`);
    const session = makeSession("claude");
    await ask(adapter, session, "one");
    await new Promise((r) => setTimeout(r, 200));
    expect((await ask(adapter, session, "two")).at(-1)).toMatchObject({ result: "re: two" });
  });

  it("starts a new Claude conversation, with the chat so far, when the old one is gone", async () => {
    const adapter = make(ClaudeEngineAdapter, "claude", `
if (process.argv.includes("--resume")) {
  onLine(() => { console.error("No conversation found with session ID: " + arg("--resume")); process.exit(1); });
} else {
  onLine((m) => out({ type: "result", session_id: "fresh", result: m.message.content }));
}`);
    const session = makeSession("claude", {
      claudeSessionId: "gone", lastEngine: "claude",
      turns: [{ role: "user", text: "earlier question", ts: 1 }, { role: "assistant", engine: "claude", text: "earlier answer", ts: 2 }, { role: "user", text: "now this", ts: 3 }] as any,
    });
    const events = await ask(adapter, session, "now this");
    expect(events.some((e) => e.type === "error")).toBe(false);
    const prompt = (events.at(-1) as { result: string }).result;
    expect(prompt).toContain("earlier answer");
    // The message itself is in the prompt once, not also as history
    expect(prompt.split("now this")).toHaveLength(2);
    expect(session.claudeSessionId).toBe("fresh");
  });

  it("starts a new Codex thread when the old one is gone, and survives U+2028 in its output", async () => {
    const adapter = make(CodexEngineAdapter, "codex", `
process.stdin.resume();
process.stdin.on("end", () => {
  if (process.argv.includes("resume")) { console.error("Error: no rollout found for thread id gone"); process.exit(1); }
  out({ type: "thread.started", thread_id: "fresh" });
  out({ type: "item.completed", item: { type: "agent_message", text: "a\\u2028b" } });
  out({ type: "turn.completed", usage: {} });
});`);
    const session = makeSession("codex", { codexSessionId: "gone" });
    const events = await ask(adapter, session);
    expect(events).toContainEqual(expect.objectContaining({ type: "text", text: "a b" }));
    expect(events.some((e) => e.type === "error")).toBe(false);
    expect(session.codexSessionId).toBe("fresh");
  });

  it("keeps what a Claude subagent wrote for the main agent out of the chat", async () => {
    const adapter = make(ClaudeEngineAdapter, "claude", `
onLine(() => {
  out({ type: "assistant", parent_tool_use_id: "toolu_1", message: { content: [{ type: "text", text: "subagent notes" }], usage: { input_tokens: 900000 } } });
  out({ type: "assistant", message: { content: [{ type: "text", text: "main answer" }], usage: { input_tokens: 1200 } } });
  out({ type: "result", session_id: "conv", result: "main answer" });
});`);
    const session = makeSession("claude");
    const said = (await ask(adapter, session)).filter((e) => e.type === "text").map((e: any) => e.text).join("");
    expect(said).toContain("main answer");
    expect(said).not.toContain("subagent notes");
    expect(session.usage?.contextTokens ?? 0).toBeLessThan(900000);
  });

  it("does not read what Antigravity wrote after a failed turn as the next answer", async () => {
    const adapter = make(AgyEngineAdapter, "agy", `
const say = (t) => { out({ event: "step_update", step_update: { step_type: "agent_response", text_delta: t } }); out({ event: "result", result: { status: "DONE", response: t } }); };
onLine((m) => {
  if (!m.message.content.includes("first question")) return setTimeout(() => say("answer two"), 400);
  out({ event: "error", message: "tool crashed" });
  // still at work on the first question when the second one arrives
  setTimeout(() => say("late answer one"), 150);
});`);
    const session = makeSession("agy");
    expect((await ask(adapter, session, "first question")).some((e) => e.type === "error")).toBe(true);
    expect((await ask(adapter, session, "second question")).at(-1)).toMatchObject({ type: "result", result: "answer two" });
  });

  it("finishes a Codex turn although a program it left running still holds its output", async () => {
    const adapter = make(CodexEngineAdapter, "codex", `
process.stdin.resume();
process.stdin.on("end", () => {
  // a dev server started by the agent: it inherits stdout and outlives the CLI
  require("child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 20000)"], { stdio: ["ignore", "inherit", "inherit"], detached: true }).unref();
  out({ type: "thread.started", thread_id: "t" });
  out({ type: "item.completed", item: { type: "agent_message", text: "started the server" } });
  out({ type: "turn.completed", usage: {} });
  process.exit(0);
});`);
    const started = Date.now();
    const events = await ask(adapter, makeSession("codex"));
    expect(events).toContainEqual(expect.objectContaining({ type: "text", text: "started the server" }));
    expect(events.at(-1)).toMatchObject({ type: "result", isError: false });
    expect(Date.now() - started).toBeLessThan(8000);
  }, 15_000);

  it("never passes --effort along with an Antigravity model that names its tier", async () => {
    // Like the real CLI: a tiered model together with --effort ends it with code 1 before the turn starts
    const adapter = make(AgyEngineAdapter, "agy", `
const tiered = /-(none|minimal|low|medium|high|xhigh|max)(-|$)/.test(arg("--model") || "");
if (tiered && process.argv.includes("--effort")) { console.error("model already sets the reasoning effort"); process.exit(1); }
onLine(() => out({ event: "result", result: { status: "DONE", response: "ok " + arg("--model") + " " + (process.argv.includes("--effort") ? arg("--effort") : "no-effort") } }));`);
    for (const model of ["gemini-4-hydrogen-xhigh", "gemini-4-argon-high", "gemini-4-carbon-max", "gemini-3.8-flash-minimal"]) {
      const session = makeSession("agy", { sessionId: model, engineModels: { agy: model }, engineEfforts: { agy: "medium" }, effort: "low" });
      expect((await ask(adapter, session)).at(-1), model).toMatchObject({ type: "result", result: `ok ${model} no-effort`, isError: false });
    }
    // A model without a tier of its own still takes the effort chosen for it
    const plain = makeSession("agy", { sessionId: "plain", engineModels: { agy: "claude-opus-4-6-thinking" }, engineEfforts: { agy: "medium" } });
    expect((await ask(adapter, plain)).at(-1)).toMatchObject({ result: "ok claude-opus-4-6-thinking medium" });
  });

  it("says why Antigravity quit when it rejects its arguments, instead of an empty answer", async () => {
    const adapter = make(AgyEngineAdapter, "agy", `console.error("Error: unknown reasoning effort"); process.exit(1);`);
    const events = await ask(adapter, makeSession("agy"));
    expect(events.find((e) => e.type === "error")).toMatchObject({ message: expect.stringMatching(/code 1.*unknown reasoning effort/s) });
    expect(events.at(-1)).toMatchObject({ type: "result", isError: true });
  });

  it("reports /stop on Antigravity as an interruption, not an error", async () => {
    const adapter = make(AgyEngineAdapter, "agy", `
onLine(() => out({ event: "step_update", step_update: { step_type: "agent_response", text_delta: "working" } }));
process.on("SIGTERM", () => { out({ event: "result", result: { status: "CANCELED" } }); setTimeout(() => process.exit(0), 20); });`);
    const events: EngineEvent[] = [];
    for await (const ev of adapter.sendMessage(makeSession("agy"), "hi", "bot")) {
      events.push(ev);
      if (ev.type === "text") adapter.sendControl("s1", { subtype: "interrupt" });
    }
    expect(events.at(-1)).toEqual({ type: "result", result: "(Interrupted)", isError: false });
  });
});
