import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import {
  configSchema,
  EngineTypeSchema,
  MINIMAX_DEFAULT_API_KEY_FILE,
  MINIMAX_DEFAULT_BASE_URL,
  MINIMAX_DEFAULT_MODEL,
} from "../config/schema.js";
import { ClaudeEngineAdapter, CLAUDE_MIN_AUTO_COMPACT_WINDOW, isForeignClaudeModel } from "../engines/claude/adapter.js";
import {
  buildMinimaxEnv,
  isMinimaxModel,
  MinimaxEngineAdapter,
  resolveMinimaxApiKey,
} from "../engines/minimax/adapter.js";
import { discoverMinimaxCapabilities } from "../engines/minimax/discovery.js";
import { EngineManager } from "../engines/manager.js";
import { SessionManager } from "../sessions/manager.js";
import { canDeliver, claudeStyleHooks, STEER_ENGINES } from "../steer/steer.js";
import type { EngineEvent, EngineRuntimeConfig } from "../engines/types.js";
import type { Session } from "../sessions/types.js";

// A made-up key: the tests check where it travels, never a real one
const DUMMY_KEY = "mm-test-key-0123456789";

const makeSession = (over: Partial<Session> = {}): Session => ({
  sessionId: "s1",
  chatId: "42",
  channelType: "telegram",
  activeEngine: "minimax",
  createdAt: Date.now(),
  lastActiveAt: Date.now(),
  isActive: true,
  sessionNum: 1,
  turns: [],
  ...over,
});

const drain = async (gen: AsyncGenerator<EngineEvent>) => {
  const events: EngineEvent[] = [];
  for await (const ev of gen) events.push(ev);
  return events;
};

describe("minimax config", () => {
  it("is an engine type and works without any config", () => {
    expect(EngineTypeSchema.parse("minimax")).toBe("minimax");
    const mm = configSchema.parse({}).engines.minimax;
    expect(mm).toMatchObject({
      binary: "claude",
      model: MINIMAX_DEFAULT_MODEL,
      extraArgs: [],
      customModels: [],
      baseUrl: MINIMAX_DEFAULT_BASE_URL,
      apiKeyFile: MINIMAX_DEFAULT_API_KEY_FILE,
    });
    expect(mm.apiKey).toBeUndefined();
    expect(MINIMAX_DEFAULT_BASE_URL).toBe("https://api.minimaxi.com/anthropic");
    expect(configSchema.parse({ defaultEngine: "minimax" }).engines.default).toBe("minimax");
    expect(configSchema.parse({ engines: { minimax: { model: "MiniMax-M2.5", effort: "max" } } }).engines.minimax).toMatchObject({
      model: "MiniMax-M2.5",
      effort: "max",
      binary: "claude",
    });
  });
});

describe("minimax API key", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "pa-minimax-key-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("prefers the inline key, else reads the file", () => {
    const file = join(dir, "key");
    writeFileSync(file, `${DUMMY_KEY}\n`);
    expect(resolveMinimaxApiKey({ apiKey: "inline-key", apiKeyFile: file })).toBe("inline-key");
    expect(resolveMinimaxApiKey({ apiKeyFile: file })).toBe(DUMMY_KEY);
    // An unset ${ENV} in config.yaml leaves an empty string: fall back to the file
    expect(resolveMinimaxApiKey({ apiKey: "  ", apiKeyFile: file })).toBe(DUMMY_KEY);
  });

  it("expands ~ to the home directory", () => {
    const missing = `~/.pa-minimax-test-${process.pid}-missing`;
    expect(() => resolveMinimaxApiKey({ apiKeyFile: missing })).toThrow(join(homedir(), `.pa-minimax-test-${process.pid}-missing`));
  });

  it("says which file is missing or empty, without any key in the message", () => {
    const missing = join(dir, "nope");
    expect(() => resolveMinimaxApiKey({ apiKeyFile: missing })).toThrow(`MiniMax API key not found: set engines.minimax.apiKey or put the key in ${missing}`);
    const empty = join(dir, "empty");
    writeFileSync(empty, "\n");
    expect(() => resolveMinimaxApiKey({ apiKeyFile: empty })).toThrow(`MiniMax API key file is empty: ${empty}`);
  });
});

describe("minimax environment", () => {
  it("drops other providers' credentials and points Claude Code at MiniMax", () => {
    const env = buildMinimaxEnv(
      {
        PATH: "/usr/bin",
        HOME: "/home/x",
        ANTHROPIC_API_KEY: "sk-ant-other",
        ANTHROPIC_AUTH_TOKEN: "other-token",
        ANTHROPIC_BASE_URL: "https://example.invalid",
        ANTHROPIC_CUSTOM_HEADERS: "x: y",
        CLAUDE_CODE_OAUTH_TOKEN: "oauth",
        CLAUDE_CODE_USE_BEDROCK: "1",
        CLAUDE_CODE_USE_VERTEX: "1",
        CLAUDE_CODE_SUBAGENT_MODEL: "opus",
        CLAUDE_CODE_AUTO_COMPACT_WINDOW: "150000",
      },
      { baseUrl: MINIMAX_DEFAULT_BASE_URL, apiKey: DUMMY_KEY, model: "MiniMax-M3" },
    );
    expect(env).toMatchObject({
      PATH: "/usr/bin",
      HOME: "/home/x",
      CLAUDE_CODE_AUTO_COMPACT_WINDOW: "150000",
      ANTHROPIC_BASE_URL: MINIMAX_DEFAULT_BASE_URL,
      ANTHROPIC_AUTH_TOKEN: DUMMY_KEY,
      ANTHROPIC_MODEL: "MiniMax-M3",
      ANTHROPIC_SMALL_FAST_MODEL: "MiniMax-M3",
      ANTHROPIC_DEFAULT_SONNET_MODEL: "MiniMax-M3",
      ANTHROPIC_DEFAULT_OPUS_MODEL: "MiniMax-M3",
      ANTHROPIC_DEFAULT_HAIKU_MODEL: "MiniMax-M3",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    });
    for (const name of [
      "ANTHROPIC_API_KEY",
      "ANTHROPIC_CUSTOM_HEADERS",
      "CLAUDE_CODE_OAUTH_TOKEN",
      "CLAUDE_CODE_USE_BEDROCK",
      "CLAUDE_CODE_USE_VERTEX",
      "CLAUDE_CODE_SUBAGENT_MODEL",
    ]) {
      expect(env[name]).toBeUndefined();
    }
  });
});

describe("minimax models", () => {
  it("tells MiniMax models from the others", () => {
    expect(isMinimaxModel("MiniMax-M3")).toBe(true);
    expect(isMinimaxModel("minimax-m2.5")).toBe(true);
    expect(isMinimaxModel("opus")).toBe(false);
    expect(isMinimaxModel(undefined)).toBe(false);
    expect(isMinimaxModel("my-model", [{ id: "my-model", label: "Mine" }])).toBe(true);
    expect(isForeignClaudeModel("MiniMax-M3")).toBe(true);
    expect(isForeignClaudeModel("gpt-5")).toBe(true);
    expect(isForeignClaudeModel("opus")).toBe(false);
  });

  it("lists the built-in models plus custom ones, with Claude Code's efforts", async () => {
    const caps = await discoverMinimaxCapabilities([
      { id: "my-minimax-model", label: "Mine" },
      { id: "MiniMax-M4", label: "duplicate" },
    ]);
    expect(caps.models.map((m) => m.id)).toEqual(["MiniMax-M4", "MiniMax-M3.1-Flash", "MiniMax-M3", "MiniMax-M2.7", "MiniMax-M2.5", "my-minimax-model"]);
    expect(caps.models.find((m) => m.isDefault)?.id).toBe("MiniMax-M4");
    expect(caps.supportsEffort).toBe(true);
    expect(caps.efforts.map((e) => e.id)).toEqual(["low", "medium", "high", "xhigh", "max"]);
    const flash = await discoverMinimaxCapabilities([], "MiniMax-M3.1-Flash");
    expect(flash.models.filter((m) => m.isDefault).map((m) => m.id)).toEqual(["MiniMax-M3.1-Flash"]);
  });
});

describe("minimax engine wiring", () => {
  it("delivers steer messages like Claude Code and tags its hooks with its own engine", () => {
    expect(STEER_ENGINES.has("minimax")).toBe(true);
    expect(canDeliver("minimax", "PostToolUse", {})).toBe(true);
    expect(canDeliver("minimax", "PostToolUse", { agent_id: "a1" })).toBe(false);
    const hooks = (claudeStyleHooks("minimax") as any).hooks;
    expect(Object.keys(hooks)).toEqual(["PostToolUse", "Stop"]);
    expect(hooks.PostToolUse[0].hooks[0].command).toContain("engine=minimax&event=PostToolUse");
  });

  it("keeps its own session id", () => {
    const sm = new SessionManager();
    const session = sm.resolve({ chatId: "42", channelType: "telegram", defaultEngine: "minimax" });
    expect(session.activeEngine).toBe("minimax");
    sm.setEngineSessionId(session.sessionId, "minimax", "mm-1");
    expect(sm.getEngineSessionId(session.sessionId, "minimax")).toBe("mm-1");
    expect(sm.getEngineSessionId(session.sessionId, "claude")).toBeUndefined();
  });

  it("applies the context limit like Claude", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "pa-minimax-em-"));
    const em = new EngineManager(configSchema.parse({ engines: { contextLimitTokens: 40_000 } }), pino({ level: "silent" }), 0, dataDir);
    try {
      expect(em.getContextLimit("minimax")).toBe(CLAUDE_MIN_AUTO_COMPACT_WINDOW);
      expect(em.getContextLimit("minimax")).toBe(em.getContextLimit("claude"));
      const caps = await em.getAllCapabilities();
      expect(caps.minimax.models[0].id).toBe("MiniMax-M4");
    } finally {
      await em.shutdown();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe("MinimaxEngineAdapter", () => {
  let dir: string;
  let callLog: string;
  let keyFile: string;
  let logLines: string[];
  const saved: Record<string, string | undefined> = {};
  const OTHER_VARS = { ANTHROPIC_API_KEY: "sk-ant-should-not-pass", CLAUDE_CODE_OAUTH_TOKEN: "oauth-should-not-pass" };

  // Stream-json CLI standing in for Claude Code: logs its arguments, the provider variables and each prompt
  const FAKE_CLAUDE = String.raw`#!/usr/bin/env node
const { appendFileSync } = require("node:fs");
const readline = require("node:readline");
const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  const e = process.env;
  appendFileSync(e.FAKE_CLI_LOG, JSON.stringify({
    args: process.argv.slice(2),
    env: {
      ANTHROPIC_BASE_URL: e.ANTHROPIC_BASE_URL ?? null, ANTHROPIC_AUTH_TOKEN: e.ANTHROPIC_AUTH_TOKEN ?? null,
      ANTHROPIC_MODEL: e.ANTHROPIC_MODEL ?? null, ANTHROPIC_API_KEY: e.ANTHROPIC_API_KEY ?? null,
      CLAUDE_CODE_OAUTH_TOKEN: e.CLAUDE_CODE_OAUTH_TOKEN ?? null, POCKETAGENT_SESSION_ID: e.POCKETAGENT_SESSION_ID ?? null,
    },
    prompt: msg.message.content,
  }) + "\n");
  out({ type: "system", subtype: "init", session_id: e.FAKE_SESSION_ID || "mm-1" });
  out({ type: "result", result: "ok", is_error: false });
});
`;

  const runtime = (type: EngineRuntimeConfig["type"], over: Partial<EngineRuntimeConfig> = {}): EngineRuntimeConfig => {
    const binary = join(dir, "claude");
    writeFileSync(binary, FAKE_CLAUDE);
    chmodSync(binary, 0o755);
    return {
      type,
      binary,
      extraArgs: [],
      maxProcesses: 2,
      idleTimeoutMs: 60_000,
      workspaceDir: join(dir, "workspaces"),
      apiPort: 0,
      agentsDir: join(dir, "agents"),
      ...over,
    };
  };
  const calls = () => readFileSync(callLog, "utf-8").trim().split("\n").map((l) => JSON.parse(l));
  const captureLog = () => pino({ level: "trace" }, { write: (s: string) => void logLines.push(s) });

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "pa-minimax-adapter-"));
    mkdirSync(join(dir, "agents"), { recursive: true });
    callLog = join(dir, "calls.log");
    keyFile = join(dir, "minimax-api-key");
    writeFileSync(keyFile, `${DUMMY_KEY}\n`, { mode: 0o600 });
    logLines = [];
    process.env.FAKE_CLI_LOG = callLog;
    for (const [k, v] of Object.entries(OTHER_VARS)) {
      saved[k] = process.env[k];
      process.env[k] = v;
    }
  });
  afterEach(() => {
    delete process.env.FAKE_CLI_LOG;
    delete process.env.FAKE_SESSION_ID;
    for (const k of Object.keys(OTHER_VARS)) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    rmSync(dir, { recursive: true, force: true });
  });

  it("runs Claude Code against MiniMax with the key in env only, its own session and model", async () => {
    const adapter = new MinimaxEngineAdapter(
      runtime("minimax", { minimax: { baseUrl: MINIMAX_DEFAULT_BASE_URL, apiKeyFile: keyFile } }),
      captureLog(),
    );
    // The chat used Claude before: its model and conversation are not MiniMax's
    const session = makeSession({ model: "opus", claudeSessionId: "claude-9", engineEfforts: { minimax: "max" } });
    try {
      const events = await drain(adapter.sendMessage(session, "hello", "bot1"));
      expect(events.some((e) => e.type === "error")).toBe(false);
      const [first] = calls();
      expect(first.env).toMatchObject({
        ANTHROPIC_BASE_URL: MINIMAX_DEFAULT_BASE_URL,
        ANTHROPIC_AUTH_TOKEN: DUMMY_KEY,
        ANTHROPIC_MODEL: "MiniMax-M4",
        ANTHROPIC_API_KEY: null,
        CLAUDE_CODE_OAUTH_TOKEN: null,
        POCKETAGENT_SESSION_ID: "s1",
      });
      expect(first.args).toEqual(expect.arrayContaining(["--model", "MiniMax-M4", "--effort", "max"]));
      expect(first.args).not.toContain("--resume");
      expect(JSON.stringify(first.args)).not.toContain(DUMMY_KEY);
      const settings = JSON.parse(first.args[first.args.indexOf("--settings") + 1]);
      expect(settings.hooks.Stop[0].hooks[0].command).toContain("engine=minimax");

      expect(session.minimaxSessionId).toBe("mm-1");
      expect(session.claudeSessionId).toBe("claude-9");

      // A new process resumes MiniMax's own conversation, with the model picked for this engine
      adapter.release("s1");
      session.engineModels = { minimax: "MiniMax-M3.1-Flash" };
      await drain(adapter.sendMessage(session, "again", "bot1"));
      const second = calls()[1];
      expect(second.args).toEqual(expect.arrayContaining(["--resume", "mm-1", "--model", "MiniMax-M3.1-Flash"]));
      expect(second.env.ANTHROPIC_MODEL).toBe("MiniMax-M3.1-Flash");

      // The key never reaches the gateway log
      expect(logLines.length).toBeGreaterThan(0);
      expect(logLines.join("")).not.toContain(DUMMY_KEY);
    } finally {
      await adapter.shutdown();
    }
  });

  it("reports a missing key as a chat error without starting Claude Code", async () => {
    const missing = join(dir, "no-such-key");
    const adapter = new MinimaxEngineAdapter(
      runtime("minimax", { minimax: { baseUrl: MINIMAX_DEFAULT_BASE_URL, apiKeyFile: missing } }),
      captureLog(),
    );
    try {
      const events = await drain(adapter.sendMessage(makeSession(), "hello", "bot1"));
      expect(events).toEqual([{ type: "error", message: `MiniMax API key not found: set engines.minimax.apiKey or put the key in ${missing}` }]);
      expect(() => readFileSync(callLog)).toThrow();
      expect(adapter.hasProcess("s1")).toBe(false);
    } finally {
      await adapter.shutdown();
    }
  });

  it("leaves the Claude engine as it was", async () => {
    process.env.FAKE_SESSION_ID = "claude-1";
    const adapter = new ClaudeEngineAdapter(runtime("claude"), pino({ level: "silent" }));
    const session = makeSession({ activeEngine: "claude", model: "MiniMax-M3", minimaxSessionId: "mm-7" });
    try {
      await drain(adapter.sendMessage(session, "hello", "bot1"));
      const [first] = calls();
      // A MiniMax model is not passed to Claude, and Claude's own credentials stay in place
      expect(first.args).not.toContain("--model");
      expect(first.env.ANTHROPIC_API_KEY).toBe(OTHER_VARS.ANTHROPIC_API_KEY);
      expect(first.env.ANTHROPIC_BASE_URL).toBeNull();
      const settings = JSON.parse(first.args[first.args.indexOf("--settings") + 1]);
      expect(settings.hooks.Stop[0].hooks[0].command).toContain("engine=claude");
      expect(session.claudeSessionId).toBe("claude-1");
      expect(session.minimaxSessionId).toBe("mm-7");
    } finally {
      await adapter.shutdown();
    }
  });
});
