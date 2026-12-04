import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, existsSync, writeFileSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { Logger } from "pino";
import type { Session } from "../../sessions/types.js";
import { buildContextHandoverPrimer, getDeltaTurnsForEngine } from "../../sessions/handover.js";
import { buildSystemPromptParts, splitRuleChunks } from "../prompt.js";
import { handleProcessErrors } from "../process-errors.js";
import { TextBlocks } from "../text-blocks.js";
import type {
  BotIdentity,
  EngineAdapter,
  EngineCapabilities,
  EngineEvent,
  EngineProcess,
  EngineRuntimeConfig,
} from "../types.js";
import { discoverClaudeCapabilities } from "./discovery.js";
import { claudeStyleHooks, steerHookUrl, STEER_URL_ENV } from "../../steer/steer.js";
import { markMemorySeen, sessionMemorySnapshot, takeMemoryUpdate } from "../../memory/prompt.js";

// Claude Code's own memory: auto memory (~/.claude/projects/<cwd>/memory) and its background consolidation
const CLAUDE_NATIVE_MEMORY_OFF_SETTINGS = { autoMemoryEnabled: false, autoDreamEnabled: false };
const CLAUDE_NATIVE_MEMORY_OFF_ENV = { CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" };
// Claude Code warns and degrades past 40,000 chars per instruction file; spill excess into .claude/rules/pa-overflow-*.md.
export const CLAUDE_MAX_RULE_FILE_BYTES = 38_000;

function writeClaudeWorkspaceRules(sessionDir: string, systemParts: string[]): void {
  const claudeMd = join(sessionDir, "CLAUDE.md");
  const chunks = splitRuleChunks(systemParts, CLAUDE_MAX_RULE_FILE_BYTES);
  if (chunks[0]) {
    writeFileSync(claudeMd, chunks[0]);
  }
  const rulesDir = join(sessionDir, ".claude", "rules");
  if (chunks.length > 1) {
    mkdirSync(rulesDir, { recursive: true });
    for (let i = 1; i < chunks.length; i++) {
      writeFileSync(join(rulesDir, `pa-overflow-${i}.md`), `${chunks[i]}\n`);
    }
  }
  if (existsSync(rulesDir)) {
    for (const f of readdirSync(rulesDir)) {
      const m = /^pa-overflow-(\d+)\.md$/.exec(f);
      if (m && Number(m[1]) >= chunks.length) {
        rmSync(join(rulesDir, f), { force: true });
      }
    }
  }
}

// Claude Code takes an auto-compact window of 100k tokens at least and reads a smaller one as 100k, with a warning
export const CLAUDE_MIN_AUTO_COMPACT_WINDOW = 100_000;

/**
 * Makes Claude Code summarize the conversation as it nears the limit, instead of only near the end of the model's
 * own window, which on a 1M-token model is long after replies have got worse. Overrides the variable when the
 * gateway's own environment sets it; a limit of 0 leaves that one, or Claude Code's default, in place.
 */
export function claudeContextLimitEnv(contextLimitTokens?: number): Record<string, string> {
  if (!contextLimitTokens) return {};
  return { CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(Math.max(contextLimitTokens, CLAUDE_MIN_AUTO_COMPACT_WINDOW)) };
}

/** Model names that belong to another engine's CLI, not to Claude Code's own (Anthropic) models. */
export function isForeignClaudeModel(m?: string): boolean {
  if (!m) return false;
  const lower = m.toLowerCase();
  return lower.startsWith("gemini") || lower.startsWith("gpt") || lower.startsWith("o1") || lower.startsWith("o3") || lower.startsWith("grok") || lower.startsWith("minimax");
}

export class ClaudeEngineAdapter implements EngineAdapter {
  // "minimax" runs the same CLI against another API (MinimaxEngineAdapter)
  readonly type: "claude" | "minimax" = "claude";
  readonly supportsSteer = true;

  private processes = new Map<string, EngineProcess>();
  protected config: EngineRuntimeConfig;
  protected log: Logger;

  constructor(config: EngineRuntimeConfig, log: Logger, module = "claude-engine-adapter") {
    this.config = config;
    this.log = log.child({ module });
  }

  /** The CLI conversation this session resumes; each engine that runs Claude Code keeps its own. */
  protected getEngineSessionId(session: Session): string | undefined {
    return session.claudeSessionId;
  }

  protected setEngineSessionId(session: Session, id: string): void {
    session.claudeSessionId = id;
  }

  protected resolveModel(session: Session): string | undefined {
    const rawModel = session.engineModels?.claude ?? (!isForeignClaudeModel(session.model) ? session.model : undefined);
    return rawModel ?? (!isForeignClaudeModel(this.config.model) ? this.config.model : undefined);
  }

  protected resolveEffort(session: Session): string | undefined {
    return session.engineEfforts?.claude ?? session.effort ?? this.config.effort;
  }

  /** Environment the CLI starts from, before PocketAgent's own variables are added. */
  protected spawnEnv(_model: string | undefined): NodeJS.ProcessEnv {
    return process.env;
  }

  async getCapabilities(forceRefresh?: boolean): Promise<EngineCapabilities> {
    return discoverClaudeCapabilities(this.config.binary, this.config.customModels, forceRefresh);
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
      steer: true,
      memory,
    });
    if (systemParts.length > 0) {
      writeClaudeWorkspaceRules(sessionDir, systemParts);
    }
    return memory;
  }

  acquire(session: Session, botId: string, botExtraArgs?: string[], identity?: BotIdentity): EngineProcess {
    const existing = this.processes.get(session.sessionId);
    if (existing && existing.process && !existing.process.killed) {
      this.refreshWorkspaceRules(existing.workspaceDir, session, botId, identity);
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

    // Inject prioritized system prompt & skills into CLAUDE.md (and .claude/rules/ if oversized) in workspace
    const memory = this.refreshWorkspaceRules(sessionDir, session, botId, identity);
    // Only seed memorySeen for a new conversation (or one that never recorded memory); if resuming an existing
    // conversation after an idle timeout, let takeMemoryUpdate() in sendMessage() surface any memory changes in-turn.
    if (!this.getEngineSessionId(session) || !session.memorySeen?.[this.type]) {
      markMemorySeen(session, this.type, memory);
    }
    const nativeMemoryOff = !this.config.nativeMemory;

    const args = [
      "-p",
      "--input-format", "stream-json",
      "--output-format", "stream-json",
      "--verbose",
      "--permission-mode", "bypassPermissions",
      // Hooks that relay messages sent during a turn into it
      "--settings", JSON.stringify({ ...claudeStyleHooks(this.type), ...(nativeMemoryOff ? CLAUDE_NATIVE_MEMORY_OFF_SETTINGS : {}) }),
    ];
    if (memory) {
      // One directory per flag: the option is variadic and would swallow a positional argument after it
      args.push("--add-dir", memory.chat.dir, "--add-dir", memory.bot.dir);
    }

    const resumeId = this.getEngineSessionId(session);
    if (resumeId) {
      args.push("--resume", resumeId);
    }

    const activeModel = this.resolveModel(session);
    if (activeModel) {
      args.push("--model", activeModel);
    }

    const activeEffort = this.resolveEffort(session);
    if (activeEffort) {
      args.push("--effort", activeEffort.toLowerCase());
    }

    args.push(...this.config.extraArgs);
    if (botExtraArgs) {
      args.push(...botExtraArgs);
    }

    this.log.info({ sessionId: session.sessionId, args }, "Spawning Claude process");
    const proc = spawn(this.config.binary, args, {
      stdio: ["pipe", "pipe", "pipe"],
      cwd: sessionDir,
      env: {
        ...this.spawnEnv(activeModel),
        ...(nativeMemoryOff ? CLAUDE_NATIVE_MEMORY_OFF_ENV : {}),
        ...claudeContextLimitEnv(this.config.contextLimitTokens),
        POCKETAGENT_SESSION_ID: session.sessionId,
        [STEER_URL_ENV]: steerHookUrl(this.config.apiPort),
      },
    });

    const ep: EngineProcess = {
      sessionId: session.sessionId,
      engineType: this.type,
      engineSessionId: resumeId,
      process: proc,
      busy: false,
      lastActiveAt: Date.now(),
      workspaceDir: sessionDir,
    };

    handleProcessErrors(proc, this.log, session.sessionId, () => {
      if (this.processes.get(session.sessionId) === ep) {
        this.processes.delete(session.sessionId);
      }
    });
    proc.on("exit", (code, signal) => {
      this.log.info({ sessionId: session.sessionId, code, signal }, "Claude process exited");
      if (this.processes.get(session.sessionId) === ep) {
        this.processes.delete(session.sessionId);
      }
    });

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
    if (!ep.process || !ep.process.stdin) {
      yield { type: "error", message: "Failed to spawn Claude process" };
      return;
    }

    ep.busy = true;
    ep.lastActiveAt = Date.now();
    this.clearIdleTimer(session.sessionId);

    // Check for Context Handover
    let fullPrompt = text;
    const engineSessionId = this.getEngineSessionId(session);
    if (!engineSessionId && session.turns && session.turns.length > 0) {
      const primer = buildContextHandoverPrimer(session, this.type, ep.workspaceDir);
      if (primer) {
        fullPrompt = `${primer}\n\n${text}`;
      }
    } else if (engineSessionId && session.lastEngine && session.lastEngine !== this.type) {
      // Switched back to this engine: inject delta turns
      const deltaTurns = getDeltaTurnsForEngine(session, this.type);
      if (deltaTurns.length > 0) {
        const deltaLines = deltaTurns.map(
          (t) => `[${t.role === "assistant" ? `Assistant (${t.engine})` : "User"}]: ${t.text}`,
        );
        fullPrompt = `[Context Update while you were away]\n${deltaLines.join("\n")}\n\n${text}`;
      }
    }
    const memoryUpdate = takeMemoryUpdate(this.config.memoryDir, botId, session, this.type);
    if (memoryUpdate) {
      fullPrompt = `${memoryUpdate}\n\n${fullPrompt}`;
    }

    const payload = JSON.stringify({
      type: "user",
      message: { role: "user", content: fullPrompt },
    });
    ep.process.stdin.write(payload + "\n");

    const rl = createInterface({ input: ep.process.stdout!, crlfDelay: Infinity });
    const blocks = new TextBlocks();
    let hasStreamedDeltas = false;
    let hasStreamedTool = false;

    try {
      for await (const line of rl) {
        const trimmed = line.trim();
        if (!trimmed) continue;

        let event: Record<string, unknown>;
        try {
          event = JSON.parse(trimmed);
        } catch {
          continue;
        }

        if (typeof event.session_id === "string" && !this.getEngineSessionId(session)) {
          this.setEngineSessionId(session, event.session_id);
          ep.engineSessionId = event.session_id;
          yield { type: "session_started", sessionId: event.session_id };
        }

        // Unwrap Claude Code stream_event if present
        let current = event;
        if (event.type === "stream_event" && event.event && typeof event.event === "object") {
          current = event.event as Record<string, unknown>;
        }

        const currentBlock = (current.content_block as any);
        const currentDelta = (current.delta as any);

        // Map events
        if (current.type === "system" && current.subtype === "compact_boundary") {
          const meta = (current.compact_metadata ?? {}) as Record<string, unknown>;
          session.usage = session.usage ?? {};
          session.usage.compactions = (session.usage.compactions ?? 0) + 1;
          session.usage.lastCompactionAt = Date.now();
          if (typeof meta.pre_tokens === "number") {
            session.usage.lastCompactionPreTokens = meta.pre_tokens;
          }
          if (typeof meta.trigger === "string") {
            session.usage.lastCompactionTrigger = meta.trigger;
          }
          if (session.memorySeen) delete session.memorySeen[this.type];
        } else if (current.type === "thinking_start" || current.subtype === "thinking" || (current.type === "content_block_start" && currentBlock?.type === "thinking")) {
          blocks.close();
          yield { type: "thinking_started" };
        } else if (current.type === "content_block_start" && currentBlock?.type === "tool_use") {
          blocks.close();
          hasStreamedTool = true;
          yield { type: "tool_started", name: currentBlock.name ?? "tool", detail: JSON.stringify(currentBlock.input ?? {}) };
        } else if (current.type === "tool_use") {
          const tool = currentBlock ?? current;
          blocks.close();
          yield { type: "tool_started", name: (tool as any).name ?? "tool", detail: JSON.stringify((tool as any).input ?? {}) };
        } else if (current.type === "content_block_start" && currentBlock?.type === "text") {
          // Streamed text: the deltas that follow belong to this new block
          blocks.close();
        } else if (current.type === "text" && typeof current.text === "string") {
          yield blocks.text(current.text, true);
        } else if (current.type === "content_block_delta" && currentDelta?.type === "text_delta" && typeof currentDelta.text === "string") {
          hasStreamedDeltas = true;
          yield blocks.text(currentDelta.text);
        } else if (current.type === "assistant" && current.message) {
          const msgUsage = (current.message as any).usage as Record<string, unknown> | undefined;
          if (msgUsage) {
            const ctxTokens =
              (typeof msgUsage.input_tokens === "number" ? msgUsage.input_tokens : 0) +
              (typeof msgUsage.cache_read_input_tokens === "number" ? msgUsage.cache_read_input_tokens : 0) +
              (typeof msgUsage.cache_creation_input_tokens === "number" ? msgUsage.cache_creation_input_tokens : 0);
            if (ctxTokens > 0) {
              session.usage = session.usage ?? {};
              session.usage.contextTokens = ctxTokens;
              session.usage.contextEngine = this.type;
            }
          }
          // Each content block of an assistant message is a whole block
          const content = (current.message as any).content;
          if (Array.isArray(content)) {
            for (const block of content) {
              if (block && typeof block === "object") {
                if (block.type === "tool_use" && typeof block.name === "string") {
                  if (!hasStreamedTool) {
                    blocks.close();
                    yield { type: "tool_started", name: block.name, detail: JSON.stringify(block.input ?? {}) };
                  }
                }
                if (block.type === "text" && typeof block.text === "string") {
                  if (!hasStreamedDeltas) {
                    yield blocks.text(block.text, true);
                  }
                }
              }
            }
          } else if (typeof content === "string") {
            if (!hasStreamedDeltas) {
              yield blocks.text(content, true);
            }
          }
          hasStreamedDeltas = false;
          hasStreamedTool = false;
        } else if (current.type === "result") {
          const resUsage = current.usage as Record<string, unknown> | undefined;
          if (resUsage || typeof current.total_cost_usd === "number") {
            session.usage = session.usage ?? {};
            if (resUsage && typeof resUsage.output_tokens === "number") {
              session.usage.lastOutputTokens = resUsage.output_tokens;
              session.usage.outputTokens = (session.usage.outputTokens ?? 0) + resUsage.output_tokens;
            }
            if (typeof current.total_cost_usd === "number") {
              session.usage.totalCostUsd = (session.usage.totalCostUsd ?? 0) + current.total_cost_usd;
            }
          }
          yield {
            type: "result",
            result: typeof current.result === "string" ? current.result : undefined,
            isError: Boolean(current.is_error),
          };
          return;
        }
      }
    } finally {
      rl.close();
      ep.busy = false;
      ep.lastActiveAt = Date.now();
      this.scheduleIdle(session.sessionId);
    }
  }

  sendControl(sessionId: string, request: Record<string, unknown>): boolean {
    const ep = this.processes.get(sessionId);
    if (!ep || !ep.process || !ep.process.stdin || ep.process.killed) {
      return false;
    }
    // Nothing to interrupt between turns
    if (request.subtype === "interrupt" && !ep.busy) return false;
    const msg = JSON.stringify({
      type: "control_request",
      request_id: `pa-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      request,
    });
    try {
      ep.process.stdin.write(msg + "\n");
      return true;
    } catch {
      return false;
    }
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
      this.log.info({ sessionId }, "Claude process idle timeout, terminating");
      if (ep.process && !ep.process.killed) {
        ep.process.kill("SIGTERM");
      }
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
      const ep = this.processes.get(oldestId);
      if (ep?.process && !ep.process.killed) {
        ep.process.kill("SIGTERM");
      }
      this.processes.delete(oldestId);
    }
  }
}
