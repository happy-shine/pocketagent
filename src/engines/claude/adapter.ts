import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, existsSync, writeFileSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Logger } from "pino";
import type { Session } from "../../sessions/types.js";
import { buildContextHandoverPrimer, getDeltaTurnsForEngine } from "../../sessions/handover.js";
import { buildSystemPromptParts, splitRuleChunks } from "../prompt.js";
import { LineReader } from "../line-reader.js";
import { collectStderr, describeExit, handleProcessErrors, terminate } from "../process-errors.js";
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

// How long Claude Code gets to end a turn it was asked to interrupt before its process is ended
const CLAUDE_INTERRUPT_GRACE_MS = 10_000;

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

const RESUME_FAILED_RE = /no conversation found/i;

export class ClaudeEngineAdapter implements EngineAdapter {
  readonly type = "claude" as const;
  readonly supportsSteer = true;

  private processes = new Map<string, EngineProcess>();
  // Sessions whose running turn /stop ended
  private interrupted = new Set<string>();
  private config: EngineRuntimeConfig;
  private log: Logger;

  constructor(config: EngineRuntimeConfig, log: Logger) {
    this.config = config;
    this.log = log.child({ module: "claude-engine-adapter" });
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
    const safeChatId = session.chatId.replace(/[^a-zA-Z0-9_-]/g, "_");
    const sessionDir = join(
      this.config.workspaceDir,
      botId,
      `${safeChatId}_${session.workspaceId ?? session.sessionId}`,
    );
    mkdirSync(sessionDir, { recursive: true });

    // Inject prioritized system prompt & skills into CLAUDE.md (and .claude/rules/ if oversized) in workspace
    const memory = this.refreshWorkspaceRules(sessionDir, session, botId, identity);
    const nativeMemoryOff = !this.config.nativeMemory;

    const args = [
      "-p",
      "--input-format", "stream-json",
      "--output-format", "stream-json",
      "--verbose",
      "--include-partial-messages",
      "--permission-mode", "bypassPermissions",
      // Hooks that relay messages sent during a turn into it
      "--settings", JSON.stringify({ ...claudeStyleHooks("claude"), ...(nativeMemoryOff ? CLAUDE_NATIVE_MEMORY_OFF_SETTINGS : {}) }),
    ];
    if (memory) {
      // One directory per flag: the option is variadic and would swallow a positional argument after it
      args.push("--add-dir", memory.chat.dir, "--add-dir", memory.bot.dir);
    }

    const isForeignModel = (m?: string) => {
      if (!m) return false;
      const lower = m.toLowerCase();
      return lower.startsWith("gemini") || lower.startsWith("gpt") || lower.startsWith("o1") || lower.startsWith("o3") || lower.startsWith("grok");
    };

    const rawModel = session.engineModels?.claude ?? (!isForeignModel(session.model) ? session.model : undefined);
    const activeModel = rawModel ?? (!isForeignModel(this.config.model) ? this.config.model : undefined);
    if (activeModel) {
      args.push("--model", activeModel);
    }

    const rawEffort = session.engineEfforts?.claude ?? session.effort;
    const activeEffort = rawEffort ?? this.config.effort;
    if (activeEffort) {
      args.push("--effort", activeEffort.toLowerCase());
    }

    args.push(...this.config.extraArgs);
    if (botExtraArgs) {
      args.push(...botExtraArgs);
    }

    // The process stays up between turns; a model, effort or option changed since takes a new one
    const settings = JSON.stringify([this.config.binary, args, { nativeMemoryOff, limit: this.config.contextLimitTokens }]);
    const existing = this.processes.get(session.sessionId);
    if (existing?.process && !existing.process.killed) {
      if (existing.busy || existing.settings === settings) {
        this.resetIdleTimer(session.sessionId);
        return existing;
      }
      this.log.info({ sessionId: session.sessionId }, "Claude settings changed, restarting its process");
      this.release(session.sessionId);
    }

    if (this.processes.size >= this.config.maxProcesses) {
      this.evictOldest();
    }

    // Only seed memorySeen for a new conversation (or one that never recorded memory); if resuming an existing
    // conversation after an idle timeout, let takeMemoryUpdate() in sendMessage() surface any memory changes in-turn.
    if (!session.claudeSessionId || !session.memorySeen?.claude) {
      markMemorySeen(session, "claude", memory);
    }
    if (session.claudeSessionId) {
      args.push("--resume", session.claudeSessionId);
    }

    this.log.info({ sessionId: session.sessionId, args }, "Spawning Claude process");
    const proc = spawn(this.config.binary, args, {
      stdio: ["pipe", "pipe", "pipe"],
      cwd: sessionDir,
      env: {
        ...process.env,
        ...(nativeMemoryOff ? CLAUDE_NATIVE_MEMORY_OFF_ENV : {}),
        ...claudeContextLimitEnv(this.config.contextLimitTokens),
        POCKETAGENT_SESSION_ID: session.sessionId,
        [STEER_URL_ENV]: steerHookUrl(this.config.apiPort),
      },
    });

    const ep: EngineProcess = {
      sessionId: session.sessionId,
      engineType: "claude",
      engineSessionId: session.claudeSessionId,
      process: proc,
      busy: false,
      lastActiveAt: Date.now(),
      workspaceDir: sessionDir,
      settings,
      stderr: collectStderr(proc),
      // A process that could not be started (say, no file descriptors left) has no pipes
      output: proc.stdout
        ? new LineReader(proc.stdout, () => {
            this.log.debug({ sessionId: session.sessionId }, "Claude wrote something between turns");
          })
        : undefined,
    };

    handleProcessErrors(proc, this.log, session.sessionId, () => {
      if (this.processes.get(session.sessionId) === ep) {
        this.processes.delete(session.sessionId);
      }
    });
    proc.on("exit", (code, signal) => {
      this.log.info({ sessionId: session.sessionId, code, signal }, "Claude process exited");
      clearTimeout(ep.idleTimer);
      // A command it left running may hold the pipe open
      setTimeout(() => ep.output?.end(), 1000).unref();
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
    const outcome = yield* this.runTurn(session, text, botId, botExtraArgs, identity);
    if (outcome === "resume_failed") {
      // The conversation is gone (Claude Code deletes old ones): start a new one with a handover of the chat
      this.log.warn({ sessionId: session.sessionId, claudeSessionId: session.claudeSessionId }, "Claude conversation not found, starting a new one");
      session.claudeSessionId = undefined;
      this.release(session.sessionId);
      yield* this.runTurn(session, text, botId, botExtraArgs, identity);
    }
  }

  private async *runTurn(
    session: Session,
    text: string,
    botId: string,
    botExtraArgs?: string[],
    identity?: BotIdentity,
  ): AsyncGenerator<EngineEvent, "ok" | "resume_failed"> {
    const ep = this.acquire(session, botId, botExtraArgs, identity);
    if (!ep.process?.stdin || !ep.output) {
      yield { type: "error", message: "Failed to spawn Claude process" };
      return "ok";
    }

    ep.busy = true;
    ep.lastActiveAt = Date.now();
    this.clearIdleTimer(session.sessionId);
    this.interrupted.delete(session.sessionId);
    const resumed = Boolean(session.claudeSessionId);
    let answered = false;

    // Check for Context Handover
    let fullPrompt = text;
    if (!session.claudeSessionId && session.turns && session.turns.length > 0) {
      const primer = buildContextHandoverPrimer(session, "claude", ep.workspaceDir, undefined, text);
      if (primer) {
        fullPrompt = `${primer}\n\n${text}`;
      }
    } else if (session.claudeSessionId && session.lastEngine && session.lastEngine !== "claude") {
      // Switched back to Claude: inject delta turns
      const deltaTurns = getDeltaTurnsForEngine(session, "claude", text);
      if (deltaTurns.length > 0) {
        const deltaLines = deltaTurns.map(
          (t) => `[${t.role === "assistant" ? `Assistant (${t.engine})` : "User"}]: ${t.text}`,
        );
        fullPrompt = `[Context Update while you were away]\n${deltaLines.join("\n")}\n\n${text}`;
      }
    }
    const memoryUpdate = takeMemoryUpdate(this.config.memoryDir, botId, session, "claude");
    if (memoryUpdate) {
      fullPrompt = `${memoryUpdate}\n\n${fullPrompt}`;
    }

    const payload = JSON.stringify({
      type: "user",
      message: { role: "user", content: fullPrompt },
    });
    const lines = ep.output.lines();
    ep.process.stdin.write(payload + "\n");

    const blocks = new TextBlocks();
    let hasStreamedDeltas = false;
    let hasStreamedTool = false;
    let preview = "";

    try {
      for await (const line of lines) {
        let event: Record<string, unknown>;
        try {
          event = JSON.parse(line);
        } catch {
          continue;
        }

        if (typeof event.session_id === "string" && !session.claudeSessionId) {
          session.claudeSessionId = event.session_id;
          ep.engineSessionId = event.session_id;
          yield { type: "session_started", sessionId: event.session_id };
        }

        // Pieces of a message being written. They are only shown: the whole blocks that follow count, as Claude Code
        // starts a message over when the connection fails.
        if (event.type === "stream_event") {
          const part = (event.event ?? {}) as { type?: string; content_block?: { type?: string }; delta?: { type?: string; text?: string } };
          // Subagents write for the main agent, not for the chat
          if (event.parent_tool_use_id) continue;
          if (part.type === "content_block_start") {
            preview = "";
            if (part.content_block?.type === "thinking") yield { type: "thinking_started" };
          } else if (part.type === "content_block_delta" && part.delta?.type === "text_delta" && part.delta.text) {
            preview += part.delta.text;
            yield { type: "preview", text: preview };
          }
          continue;
        }
        const current = event;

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
          if (session.memorySeen) delete session.memorySeen.claude;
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
        } else if (current.type === "assistant" && current.message && current.parent_tool_use_id) {
          // A subagent's message: written for the main agent, and its usage is that of the subagent's own context
          hasStreamedDeltas = false;
          hasStreamedTool = false;
        } else if (current.type === "assistant" && current.message) {
          answered = true;
          const msgUsage = (current.message as any).usage as Record<string, unknown> | undefined;
          if (msgUsage) {
            const ctxTokens =
              (typeof msgUsage.input_tokens === "number" ? msgUsage.input_tokens : 0) +
              (typeof msgUsage.cache_read_input_tokens === "number" ? msgUsage.cache_read_input_tokens : 0) +
              (typeof msgUsage.cache_creation_input_tokens === "number" ? msgUsage.cache_creation_input_tokens : 0);
            if (ctxTokens > 0) {
              session.usage = session.usage ?? {};
              session.usage.contextTokens = ctxTokens;
              session.usage.contextEngine = "claude";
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
              const before = ep.costUsd ?? 0;
              const cost = current.total_cost_usd;
              session.usage.totalCostUsd = (session.usage.totalCostUsd ?? 0) + (cost >= before ? cost - before : cost);
              ep.costUsd = cost;
            }
          }
          const errors = Array.isArray(current.errors) ? current.errors.filter((e) => typeof e === "string").join("\n") : "";
          const result = typeof current.result === "string" && current.result ? current.result : errors || undefined;
          if (this.interrupted.delete(session.sessionId)) {
            yield { type: "result", result: "(Interrupted)", isError: false };
            return "ok";
          }
          if (resumed && !answered && current.is_error && RESUME_FAILED_RE.test(result ?? "")) return "resume_failed";
          yield { type: "result", result, isError: Boolean(current.is_error) };
          return "ok";
        }
      }

      // The process ended without a result
      if (this.interrupted.delete(session.sessionId)) {
        yield { type: "result", result: "(Interrupted)", isError: false };
        return "ok";
      }
      const message = await describeExit("Claude Code", ep.process, ep.stderr?.() ?? "");
      if (resumed && !answered && RESUME_FAILED_RE.test(message)) return "resume_failed";
      yield { type: "error", message };
      yield { type: "result", isError: true };
      return "ok";
    } finally {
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
      if (request.subtype === "interrupt") {
        this.interrupted.add(sessionId);
        const proc = ep.process;
        setTimeout(() => {
          // Still set: the turn has not ended. The next one resumes the conversation in a new process.
          if (this.interrupted.has(sessionId) && this.processes.get(sessionId) === ep && ep.busy) terminate(proc);
        }, CLAUDE_INTERRUPT_GRACE_MS).unref();
      }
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
    if (ep.process) terminate(ep.process);
    this.processes.delete(sessionId);
  }

  async shutdown(): Promise<void> {
    for (const [id, ep] of this.processes) {
      this.clearIdleTimer(id);
      if (ep.process) terminate(ep.process);
    }
    this.processes.clear();
  }

  private scheduleIdle(sessionId: string): void {
    this.clearIdleTimer(sessionId);
    const ep = this.processes.get(sessionId);
    if (!ep) return;
    ep.idleTimer = setTimeout(() => {
      this.log.info({ sessionId }, "Claude process idle timeout, terminating");
      if (ep.process) terminate(ep.process);
      if (this.processes.get(sessionId) === ep) this.processes.delete(sessionId);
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
      this.release(oldestId);
    }
  }
}
