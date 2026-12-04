import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { AgyEngineAdapter } from "../engines/agy/adapter.js";
import { ClaudeEngineAdapter } from "../engines/claude/adapter.js";
import { CodexEngineAdapter } from "../engines/codex/adapter.js";
import type { EngineRuntimeConfig } from "../engines/types.js";
import type { Session } from "../sessions/types.js";

// Quits without reading its prompt, like `agy` does when the account is not eligible
const QUITTER = `#!/bin/sh\nexec 0<&-\nsleep 0.2\nexit 1\n`;
// More than a pipe buffers, so the write is still pending when the process quits
const LONG_PROMPT = "x".repeat(2_000_000);

const ENGINES = {
  agy: AgyEngineAdapter,
  claude: ClaudeEngineAdapter,
  codex: CodexEngineAdapter,
} as const;

describe.each(Object.keys(ENGINES) as (keyof typeof ENGINES)[])("%s process failures", (type) => {
  let testDir: string;
  let uncaught: unknown[];
  const onUncaught = (err: unknown) => { uncaught.push(err); };
  let previous: NodeJS.UncaughtExceptionListener[];

  beforeEach(() => {
    testDir = mkdtempSync(join(tmpdir(), "pa-engine-errors-"));
    uncaught = [];
    previous = process.listeners("uncaughtException");
    process.removeAllListeners("uncaughtException");
    process.on("uncaughtException", onUncaught);
  });

  afterEach(() => {
    process.removeAllListeners("uncaughtException");
    for (const listener of previous) process.on("uncaughtException", listener);
    rmSync(testDir, { recursive: true, force: true });
  });

  const runTurn = async (binary: string) => {
    const config: EngineRuntimeConfig = {
      type,
      binary,
      extraArgs: [],
      maxProcesses: 5,
      idleTimeoutMs: 60000,
      workspaceDir: join(testDir, "workspaces"),
      apiPort: 18790,
      agentsDir: join(testDir, "agents"),
    };
    const adapter = new ENGINES[type](config, pino({ level: "silent" }));
    const session: Session = {
      sessionId: "s-1",
      chatId: "chat-1",
      channelType: "discord",
      activeEngine: type,
      createdAt: Date.now(),
      lastActiveAt: Date.now(),
      isActive: true,
      sessionNum: 1,
      turns: [],
    };
    for await (const _ of adapter.sendMessage(session, LONG_PROMPT, "bot-1")) { /* drain */ }
    await new Promise((r) => setTimeout(r, 300));
    await adapter.shutdown();
  };

  it("survives a process that quits before reading its prompt", async () => {
    const binary = join(testDir, "quitter");
    writeFileSync(binary, QUITTER);
    chmodSync(binary, 0o755);
    await runTurn(binary);
    expect(uncaught).toEqual([]);
  });

  it("survives a binary that cannot be started", async () => {
    await runTurn(join(testDir, "missing"));
    expect(uncaught).toEqual([]);
  });
});
