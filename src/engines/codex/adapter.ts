import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { Logger } from "pino";
import type { Session } from "../../sessions/types.js";
import { buildContextHandoverPrimer, getDeltaTurnsForEngine } from "../../sessions/handover.js";
import { buildSystemPromptParts, prioritizeSystemPromptParts } from "../prompt.js";
import type {
  BotIdentity,
  EngineAdapter,
  EngineCapabilities,
  EngineEvent,
  EngineProcess,
  EngineRuntimeConfig,
} from "../types.js";
import { discoverCodexCapabilities } from "./discovery.js";
import { buildCodexSpawnArgs, mapCodexEvent, parseCodexJsonLine } from "./parser.js";
import { findCodexRollout, readCodexContextSize } from "./rollout.js";
import { handleProcessErrors } from "../process-errors.js";
import { TextBlocks } from "../text-blocks.js";
import { markMemorySeen, sessionMemorySnapshot, takeMemoryUpdate } from "../../memory/prompt.js";

// Reasoning efforts Codex models take; an effort another engine left on the session (or a typo) is not passed on
const CODEX_EFFORTS = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]);

export class CodexEngineAdapter implements EngineAdapter {
  readonly type = "codex" as const;

  private processes = new Map<string, EngineProcess>();
  // Sessions whose running turn /stop ended
  private interrupted = new Set<string>();
  // Rollout file of each Codex thread, once found
  private rollouts = new Map<string, string>();
  private config: EngineRuntimeConfig;
  private log: Logger;

  constructor(config: EngineRuntimeConfig, log: Logger) {
    this.config = config;
    this.log = log.child({ module: "codex-engine-adapter" });
  }

  async getCapabilities(forceRefresh?: boolean): Promise<EngineCapabilities> {
    return discoverCodexCapabilities(this.config.binary, this.config.customModels, forceRefresh);
  }

  private refreshWorkspaceRules(sessionDir: string, session: Session, botId: string, identity?: BotIdentity) {
    const memory = sessionMemorySnapshot(this.config.memoryDir, botId, session);
    const systemParts = buildSystemPromptParts({
      agentsDir: this.config.agentsDir,
      botId,
      apiPort: this.config.apiPort,
      chatId: session.chatId,
      channelType: session.channelType,
      isGroup: Boolean(session.isGroup),
      identity,
      backgroundJobs: this.config.backgroundJobs,
      memory,
    });
    if (systemParts.length > 0) {
      const ordered = prioritizeSystemPromptParts(systemParts);
      writeFileSync(join(sessionDir, "AGENTS.md"), ordered.join("\n\n---\n\n"));
    }
    return memory;
  }

  acquire(session: Session, botId: string, botExtraArgs?: string[], identity?: BotIdentity): EngineProcess {
    const existing = this.processes.get(session.sessionId);
    if (existing) {
      existing.promptMemory = this.refreshWorkspaceRules(existing.workspaceDir, session, botId, identity);
      this.resetIdleTimer(session.sessionId);
      return existing;
    }

    if (this.processes.size >= this.config.maxProcesses) {
      this.evictOldest();
    }

    const safeChatId = session.chatId.replace(/[^a-zA-Z0-9_-]/g, "_");
    const sessionDir = join(
      this.config.workspaceDir,
      botId,
      `${safeChatId}_${session.workspaceId ?? session.sessionId}`,
    );
    mkdirSync(sessionDir, { recursive: true });

    // Inject prioritized system prompt & skills into AGENTS.md in workspace on every turn
    const memory = this.refreshWorkspaceRules(sessionDir, session, botId, identity);

    const ep: EngineProcess = {
      sessionId: session.sessionId,
      engineType: "codex",
      engineSessionId: session.codexSessionId,
      busy: false,
      lastActiveAt: Date.now(),
      workspaceDir: sessionDir,
      promptMemory: memory,
    };

    this.processes.set(session.sessionId, ep);
    this.scheduleIdle(session.sessionId);
    return ep;
  }

  async *sendMessage(
    session: Session,
    text: string,
    botId: string,
    botExtraArgs?: string[],
    identity?: BotIdentity,
  ): AsyncGenerator<EngineEvent> {
    const ep = this.acquire(session, botId, botExtraArgs, identity);
    ep.busy = true;
    ep.lastActiveAt = Date.now();
    this.clearIdleTimer(session.sessionId);
    this.interrupted.delete(session.sessionId);

    // Context Handover check
    let fullPrompt = text;
    if (!session.codexSessionId) {
      let agentsMdContent = "";
      try {
        agentsMdContent = readFileSync(join(ep.workspaceDir, "AGENTS.md"), "utf-8");
      } catch {}

      if (session.turns && session.turns.length > 0) {
        const primer = buildContextHandoverPrimer(session, "codex", ep.workspaceDir);
        if (primer) {
          fullPrompt = `${primer}\n\n${text}`;
        }
      }

      if (agentsMdContent) {
        fullPrompt = `<pocketagent-system>\n${agentsMdContent}\n</pocketagent-system>\n\n${fullPrompt}`;
        markMemorySeen(session, "codex", ep.promptMemory);
      }
    } else if (session.codexSessionId && session.lastEngine && session.lastEngine !== "codex") {
      const deltaTurns = getDeltaTurnsForEngine(session, "codex");
      if (deltaTurns.length > 0) {
        const deltaLines = deltaTurns.map(
          (t) => `[${t.role === "assistant" ? `Assistant (${t.engine})` : "User"}]: ${t.text}`,
        );
        fullPrompt = `[Context Update while you were away]\n${deltaLines.join("\n")}\n\n${text}`;
      }
    }

    const memoryUpdate = takeMemoryUpdate(this.config.memoryDir, botId, session, "codex");
    if (memoryUpdate) {
      fullPrompt = `${memoryUpdate}\n\n${fullPrompt}`;
    }

    const finalPrompt = fullPrompt;

    const extraArgs = [...this.config.extraArgs];
    if (botExtraArgs) extraArgs.push(...botExtraArgs);

    const isForeignModel = (m?: string) => {
      if (!m) return false;
      const lower = m.toLowerCase();
      return lower.startsWith("gemini") || lower.startsWith("claude") || lower.includes("sonnet") || lower.includes("opus") || lower.includes("haiku") || lower.startsWith("grok");
    };

    const rawModel = session.engineModels?.codex ?? (!isForeignModel(session.model) ? session.model : undefined);
    const activeModel = rawModel ?? (!isForeignModel(this.config.model) ? this.config.model : undefined);
    if (activeModel) extraArgs.push("--model", activeModel);

    const activeEffort = session.engineEfforts?.codex ?? session.effort ?? this.config.effort;
    if (activeEffort && CODEX_EFFORTS.has(activeEffort.toLowerCase())) {
      extraArgs.push("-c", `model_reasoning_effort=${activeEffort.toLowerCase()}`);
    }

    const spawnCmd = buildCodexSpawnArgs({
      binary: this.config.binary,
      prompt: finalPrompt,
      engineSessionId: session.codexSessionId,
      extraArgs,
      sandbox: this.config.codex?.sandbox ?? "danger-full-access",
      approvalPolicy: this.config.codex?.approvalPolicy ?? "never",
      nativeMemory: this.config.nativeMemory,
      autoCompactTokens: this.config.contextLimitTokens,
      writableDirs: ep.promptMemory ? [ep.promptMemory.chat.dir, ep.promptMemory.bot.dir] : undefined,
    });

    this.log.info({ sessionId: session.sessionId, args: spawnCmd.args }, "Spawning Codex turn process");
    const proc = spawn(spawnCmd.cmd, spawnCmd.args, {
      stdio: ["pipe", "pipe", "pipe"],
      cwd: ep.workspaceDir,
      env: { ...process.env, POCKETAGENT_SESSION_ID: session.sessionId },
    });
    ep.process = proc;
    handleProcessErrors(proc, this.log, session.sessionId);

    let processError: string | undefined;
    const closed = new Promise<number | null>((resolve) => {
      proc.once("error", (err) => { processError = err.message; });
      proc.once("close", resolve);
    });
    proc.stderr?.resume();
    proc.stdin?.on("error", (err) => { processError ??= err.message; });
    proc.stdin?.end(spawnCmd.stdin);

    const rl = createInterface({ input: proc.stdout!, crlfDelay: Infinity });
    const blocks = new TextBlocks();
    let result: Extract<EngineEvent, { type: "result" }> | undefined;
    let lastError: string | undefined;
    let retry: string | undefined;

    try {
      for await (const line of rl) {
        const jsonEvent = parseCodexJsonLine(line);
        if (!jsonEvent) continue;
        if (jsonEvent.type === "turn.completed") recordTurnOutput(session, jsonEvent.usage);

        const events = mapCodexEvent(jsonEvent);
        for (const ev of events) {
          if (ev.type === "error") {
            // Codex reports retry progress as an error. Once forwarded, an error
            // permanently marks the turn failed in the shared response collector.
            const match = jsonEvent.type === "error" && /^Reconnecting(?:\.{3}|…)\s+(\d+\/\d+)\b/i.exec(ev.message.trim());
            if (match) {
              retry = match[1];
              this.log.info({ sessionId: session.sessionId, attempt: retry }, "Codex reconnecting");
              continue;
            }
            lastError = ev.message;
          }
          if (ev.type === "result") {
            result = ev;
            continue;
          }
          if (ev.type === "session_started") {
            session.codexSessionId = ev.sessionId;
            ep.engineSessionId = ev.sessionId;
          }
          // Codex reports each agent message whole
          if (ev.type === "text") {
            yield blocks.text(ev.text, true);
            continue;
          }
          if (ev.type === "tool_started" || ev.type === "thinking_started") blocks.close();
          yield ev;
        }
      }
      const code = await closed;
      if (this.interrupted.delete(session.sessionId) && !result) {
        yield { type: "result", result: "(Interrupted)", isError: false };
      } else if (result?.isError) {
        yield result;
      } else if (!result || code !== 0 || processError || lastError) {
        const reason = code === 0 ? "without a terminal event" : `with ${proc.signalCode ?? "code " + code}`;
        const detail = retry ? ` after reconnect attempt ${retry}` : "";
        const message = lastError ?? processError ?? `Codex exited ${reason}${detail}`;
        if (!lastError) yield { type: "error", message };
        yield { type: "result", result: message, isError: true };
      } else {
        yield result;
      }
    } finally {
      rl.close();
      this.recordContextSize(session);
      ep.busy = false;
      ep.lastActiveAt = Date.now();
      this.scheduleIdle(session.sessionId);
    }
  }

  /** Reads the thread's size after the turn from its rollout file, since `codex exec --json` does not report it. */
  private recordContextSize(session: Session): void {
    const threadId = session.codexSessionId;
    if (!threadId) return;
    let path = this.rollouts.get(threadId);
    if (!path) {
      path = findCodexRollout(threadId);
      if (!path) return;
      this.rollouts.set(threadId, path);
    }
    const size = readCodexContextSize(path);
    if (!size) return;
    session.usage = session.usage ?? {};
    session.usage.contextTokens = size.tokens;
    session.usage.contextEngine = "codex";
  }

  /** Each Codex turn is its own `codex exec` process, so an interrupt stops that process. */
  sendControl(sessionId: string, request: Record<string, unknown>): boolean {
    if (request.subtype !== "interrupt") return false;
    const ep = this.processes.get(sessionId);
    const proc = ep?.process;
    if (!ep?.busy || !proc || proc.exitCode !== null || proc.signalCode !== null) return false;
    this.interrupted.add(sessionId);
    if (!proc.kill("SIGINT")) return false;
    setTimeout(() => {
      if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGTERM");
    }, 5000).unref();
    return true;
  }

  hasProcess(sessionId: string): boolean {
    const ep = this.processes.get(sessionId);
    return Boolean(ep && ep.process && !ep.process.killed);
  }

  isBusy(sessionId: string): boolean {
    const ep = this.processes.get(sessionId);
    return Boolean(ep && ep.busy);
  }

  getWorkspaceDir(sessionId: string): string | undefined {
    return this.processes.get(sessionId)?.workspaceDir;
  }

  getRunningCount(): number {
    return this.processes.size;
  }

  updateConfig(config: Partial<EngineRuntimeConfig>): void {
    Object.assign(this.config, config);
  }

  release(sessionId: string): void {
    const ep = this.processes.get(sessionId);
    if (!ep) return;
    this.clearIdleTimer(sessionId);
    if (ep.process && !ep.process.killed) {
      ep.process.kill("SIGTERM");
    }
    this.processes.delete(sessionId);
  }

  async shutdown(): Promise<void> {
    for (const [id, ep] of this.processes) {
      this.clearIdleTimer(id);
      if (ep.process && !ep.process.killed) {
        ep.process.kill("SIGTERM");
      }
    }
    this.processes.clear();
  }

  private scheduleIdle(sessionId: string): void {
    this.clearIdleTimer(sessionId);
    const ep = this.processes.get(sessionId);
    if (!ep) return;
    ep.idleTimer = setTimeout(() => {
      this.processes.delete(sessionId);
    }, this.config.idleTimeoutMs);
  }

  private clearIdleTimer(sessionId: string): void {
    const ep = this.processes.get(sessionId);
    if (ep?.idleTimer) {
      clearTimeout(ep.idleTimer);
      ep.idleTimer = undefined;
    }
  }

  private resetIdleTimer(sessionId: string): void {
    this.clearIdleTimer(sessionId);
    this.scheduleIdle(sessionId);
  }

  private evictOldest(): void {
    let oldestId: string | null = null;
    let oldestTime = Infinity;

    for (const [id, ep] of this.processes) {
      if (!ep.busy && ep.lastActiveAt < oldestTime) {
        oldestTime = ep.lastActiveAt;
        oldestId = id;
      }
    }

    if (oldestId) {
      this.processes.delete(oldestId);
    }
  }
}

/** Output tokens of a turn, from the summed usage on `turn.completed`. */
function recordTurnOutput(session: Session, usage: unknown): void {
  if (typeof usage !== "object" || usage === null) return;
  const output = (usage as Record<string, unknown>).output_tokens;
  if (typeof output !== "number" || output <= 0) return;
  session.usage = session.usage ?? {};
  session.usage.lastOutputTokens = output;
  session.usage.outputTokens = (session.usage.outputTokens ?? 0) + output;
}
