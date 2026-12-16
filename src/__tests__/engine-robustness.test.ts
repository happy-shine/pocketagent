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
