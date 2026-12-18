import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, existsSync, writeFileSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Logger } from "pino";
import type { Session } from "../../sessions/types.js";
import { buildContextHandoverPrimer, getDeltaTurnsForEngine } from "../../sessions/handover.js";
import { HANDOVER_NOTE_PROMPT, saveHandoverNote } from "../../sessions/handover-note.js";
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
import { agyModelTier, discoverAgyCapabilities } from "./discovery.js";
import { agyHooks, steerHookUrl, STEER_URL_ENV } from "../../steer/steer.js";
import { markMemorySeen, sessionMemorySnapshot, takeMemoryUpdate } from "../../memory/prompt.js";

// Default context size (tokens) past which the next turn starts a new Antigravity conversation; the gateway's
// engines.contextLimitTokens replaces it, and 0 there turns the switch off. Antigravity compacts its
// context on its own near 270k tokens, mid-task, after which it loses track of the task and of its instructions;
// starting over between turns, with a handover of the recent conversation, avoids that.
export const AGY_ROTATE_CONTEXT_TOKENS = 150_000;
// How long the old conversation gets to write its handover note; a message sent meanwhile waits for it
const HANDOVER_NOTE_TIMEOUT_MS = 60_000;
// Antigravity truncates any single rule file (AGENTS.md or .agents/rules/*.md) past 24,000 bytes.
// Keep each generated rule file under 23,000 bytes and spill excess sections into .agents/rules/pa-overflow-*.md.
export const AGY_MAX_RULE_FILE_BYTES = 23_000;
const AGY_ALWAYS_ON_HEADER = "---\ntrigger: always_on\n---\n\n";

/** How Antigravity should work, from watching it take many slow, tiny steps and lose track after compaction. */
export const AGY_WORKING_STYLE =
  "## Antigravity notes\n" +
  "- Do not read Antigravity's own transcript or log files (under ~/.gemini). If your context was compacted, continue from the summary and the workspace files.";

/**
 * Splits oversized parts on paragraph boundaries and packs them into chunks where the first chunk fits in AGENTS.md
 * (<= maxBytes) and subsequent chunks fit in .agents/rules/pa-overflow-*.md (<= maxBytes including frontmatter).
 */
export function splitAgyRuleChunks(parts: string[], maxBytes = AGY_MAX_RULE_FILE_BYTES): string[] {
  return splitRuleChunks(parts, maxBytes, AGY_ALWAYS_ON_HEADER);
}

function writeAgyWorkspaceRules(sessionDir: string, systemParts: string[]): void {
  const agentsMd = join(sessionDir, "AGENTS.md");
  const geminiMd = join(sessionDir, "GEMINI.md");
  // Earlier versions wrote the same rules to GEMINI.md too; drop that copy, not a GEMINI.md someone else wrote
  if (existsSync(geminiMd) && existsSync(agentsMd) && readFileSync(geminiMd, "utf-8") === readFileSync(agentsMd, "utf-8")) {
    rmSync(geminiMd, { force: true });
  }

  const chunks = splitAgyRuleChunks(systemParts);
  writeFileSync(agentsMd, chunks[0] ?? "");

  const rulesDir = join(sessionDir, ".agents", "rules");
  if (chunks.length > 1) {
    mkdirSync(rulesDir, { recursive: true });
    for (let i = 1; i < chunks.length; i++) {
      writeFileSync(join(rulesDir, `pa-overflow-${i}.md`), `${AGY_ALWAYS_ON_HEADER}${chunks[i]}\n`);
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

/** Adds the steer hooks to the workspace's `.agents/hooks.json`, keeping any other hooks defined there. */
function writeAgySteerHooks(sessionDir: string): void {
  const dir = join(sessionDir, ".agents");
  const file = join(dir, "hooks.json");
  let existing: Record<string, unknown> = {};
  if (existsSync(file)) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(file, "utf-8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) existing = parsed as Record<string, unknown>;
    } catch {
      // An unreadable file is replaced
    }
  }
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, JSON.stringify({ ...existing, ...agyHooks() }, null, 2) + "\n");
}

export class AgyEngineAdapter implements EngineAdapter {
  readonly type = "agy" as const;
  readonly supportsSteer = true;

  private processes = new Map<string, EngineProcess>();
  // Sessions whose running turn /stop ended
  private interrupted = new Set<string>();
  // Conversations that were replaced and are writing a note for their successor, per session
  private handovers = new Map<string, { done: Promise<void>; proc: ChildProcess; awaited?: boolean }>();
  private config: EngineRuntimeConfig;
  private log: Logger;

  constructor(config: EngineRuntimeConfig, log: Logger) {
    this.config = config;
    this.log = log.child({ module: "agy-engine-adapter" });
  }

  async getCapabilities(forceRefresh?: boolean): Promise<EngineCapabilities> {
    return discoverAgyCapabilities(this.config.binary, this.config.customModels, forceRefresh);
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
    systemParts.push(AGY_WORKING_STYLE);
    writeAgyWorkspaceRules(sessionDir, systemParts);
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

    // Antigravity loads AGENTS.md (and .agents/rules/*.md) from its working directory as rules: part of every request,
    // so unlike a prompt they survive its context compaction.
    const memory = this.refreshWorkspaceRules(sessionDir, session, botId, identity);
    const args = [
      "--dangerously-skip-permissions",
      "--output-format", "stream-json",
      "--input-format", "stream-json",
    ];
    if (memory) {
      args.push("--add-dir", memory.chat.dir, "--add-dir", memory.bot.dir);
    }

    const isForeignModel = (m?: string) => {
      if (!m) return false;
      const lower = m.toLowerCase();
      return lower.startsWith("gpt") || lower.startsWith("o1") || lower.startsWith("o3") || lower.startsWith("grok");
    };

    const rawModel = session.engineModels?.agy ?? (!isForeignModel(session.model) ? session.model : undefined);
    const activeModel = rawModel ?? (!isForeignModel(this.config.model) ? this.config.model : undefined);
    if (activeModel) {
      args.push("--model", activeModel);
    }

    // A model id that names its tier (gemini-4-argon-medium, gemini-4-hydrogen-xhigh) is that tier: Antigravity
    // exits with code 1 when --effort comes with it, whatever effort the session or the bot's defaults hold
    const modelTier = agyModelTier(activeModel);
    const rawEffort = session.engineEfforts?.agy ?? session.effort;
    const activeEffort = rawEffort ?? this.config.effort;
    if (!modelTier && activeEffort && ["low", "medium", "high"].includes(activeEffort.toLowerCase())) {
      args.push("--effort", activeEffort.toLowerCase());
    }

    args.push(...this.config.extraArgs);
    if (botExtraArgs) {
      args.push(...botExtraArgs);
    }

    // The process stays up between turns; a model, effort or option changed since takes a new one
    const settings = JSON.stringify([this.config.binary, args, null]);
    const existing = this.processes.get(session.sessionId);
    if (existing?.process && !existing.process.killed) {
      if (existing.busy || existing.settings === settings) {
        this.resetIdleTimer(session.sessionId);
        return existing;
      }
      this.log.info({ sessionId: session.sessionId }, "Agy settings changed, restarting its process");
      this.release(session.sessionId);
    }

    if (this.processes.size >= this.config.maxProcesses) {
      this.evictOldest();
    }

    // Only seed memorySeen for a brand-new conversation (or one that never recorded memory); if resuming an existing
    // conversation after an idle timeout, let takeMemoryUpdate() in sendMessage() surface any memory changes in-turn.
    if (!session.agySessionId || !session.memorySeen?.agy) {
      markMemorySeen(session, "agy", memory);
    }
    try {
      writeAgySteerHooks(sessionDir);
    } catch (err) {
      this.log.warn({ error: err instanceof Error ? err.message : String(err), sessionDir }, "Could not write Agy steer hooks");
    }

    if (session.agySessionId) {
      args.push("--conversation", session.agySessionId);
    }

    this.log.info({ sessionId: session.sessionId, args }, "Spawning Agy process");
    const proc = spawn(this.config.binary, args, {
      stdio: ["pipe", "pipe", "pipe"],
      cwd: sessionDir,
      env: { ...process.env, POCKETAGENT_SESSION_ID: session.sessionId, [STEER_URL_ENV]: steerHookUrl(this.config.apiPort) },
    });

    const ep: EngineProcess = {
      sessionId: session.sessionId,
      engineType: "agy",
      engineSessionId: session.agySessionId,
      process: proc,
      busy: false,
      lastActiveAt: Date.now(),
      workspaceDir: sessionDir,
      settings,
      stderr: collectStderr(proc),
      // A process that could not be started (say, no file descriptors left) has no pipes
      output: proc.stdout
        ? new LineReader(proc.stdout, () => {
            this.log.debug({ sessionId: session.sessionId }, "Agy wrote something between turns");
          })
        : undefined,
    };

    handleProcessErrors(proc, this.log, session.sessionId, () => {
      if (this.processes.get(session.sessionId) === ep) {
        this.processes.delete(session.sessionId);
      }
    });
    proc.on("exit", (code, signal) => {
      this.log.info({ sessionId: session.sessionId, code, signal }, "Agy process exited");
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
    const handover = this.handovers.get(session.sessionId);
    if (handover) {
      handover.awaited = true;
      await handover.done;
      if (this.interrupted.delete(session.sessionId)) {
        yield { type: "result", result: "(Interrupted)", isError: false };
        return;
      }
    }
    const ep = this.acquire(session, botId, botExtraArgs, identity);
    if (!ep.process?.stdin || !ep.output) {
      yield { type: "error", message: "Failed to spawn Agy process" };
      return;
    }

    ep.busy = true;
    ep.lastActiveAt = Date.now();
    this.clearIdleTimer(session.sessionId);
    this.interrupted.delete(session.sessionId);

    // Check for Context Handover (the system prompt reaches Antigravity as AGENTS.md rules, see acquire)
    let fullPrompt = text;
    if (!session.agySessionId) {
      if (session.turns && session.turns.length > 0) {
        const primer = buildContextHandoverPrimer(session, "agy", ep.workspaceDir, undefined, text);
        if (primer) {
          fullPrompt = `${primer}\n\n${text}`;
        }
      }
    } else if (session.agySessionId && session.lastEngine && session.lastEngine !== "agy") {
      const deltaTurns = getDeltaTurnsForEngine(session, "agy", text);
      if (deltaTurns.length > 0) {
        const deltaLines = deltaTurns.map(
          (t) => `[${t.role === "assistant" ? `Assistant (${t.engine})` : "User"}]: ${t.text}`,
        );
        fullPrompt = `[Context Update while you were away]\n${deltaLines.join("\n")}\n\n${text}`;
      }
    }
    const memoryUpdate = takeMemoryUpdate(this.config.memoryDir, botId, session, "agy");
    if (memoryUpdate) {
      fullPrompt = `${memoryUpdate}\n\n${fullPrompt}`;
    }

    const payload = JSON.stringify({
      event: "user",
      message: { content: fullPrompt },
    });
    const lines = ep.output.lines();
    ep.process.stdin.write(payload + "\n");

    const blocks = new TextBlocks();
    let textStepKey: unknown;
    // Tokens the latest model call was given, i.e. how large the conversation has grown
    let contextTokens = 0;
    // API-attempt errors can be followed by an internal retry and a successful final response.
    let pendingRetryError: string | undefined;
    let responseAfterRetryError = false;
    const isRetryError = (message: string) =>
      /^API error \(attempt \d+\):/i.test(message) &&
      /\bEOF\b|\bECONNRESET\b|connection reset|request timed out|i\/o timeout|TLS handshake timeout/i.test(message);
    let turnOutputTokens = 0;
    let lastUsageStepKey: unknown;
    let hasStreamedText = false;
    let finished = false;

    try {
      for await (const line of lines) {
        let event: Record<string, unknown>;
        try {
          event = JSON.parse(line);
        } catch {
          continue;
        }

        const eventType = (event.event as string) || (event.type as string);

        // Error event
        if (eventType === "error") {
          const msg = typeof event.message === "string"
            ? event.message
            : (typeof event.error === "string" ? event.error : "Agy engine error");
          if (isRetryError(msg)) {
            pendingRetryError = msg;
            responseAfterRetryError = false;
            continue;
          }
          if (this.interrupted.delete(session.sessionId)) {
            yield { type: "result", result: "(Interrupted)", isError: false };
            return;
          }
          // Antigravity may still be working on this turn; what it writes later would be read as the answer to the
          // next message. The next turn resumes the conversation in a new process instead.
          this.release(session.sessionId);
          yield { type: "error", message: msg };
          return;
        }

        // Session init
        if (eventType === "init" && typeof event.conversation_id === "string") {
          session.agySessionId = event.conversation_id;
          ep.engineSessionId = event.conversation_id;
          yield { type: "session_started", sessionId: event.conversation_id };
        } else if (typeof event.session_id === "string" && !session.agySessionId) {
          session.agySessionId = event.session_id;
          ep.engineSessionId = event.session_id;
          yield { type: "session_started", sessionId: event.session_id };
        }

        // Step update
        if (eventType === "step_update" && event.step_update && typeof event.step_update === "object") {
          const step = event.step_update as Record<string, unknown>;
          if (step.step_type === "agent_response") {
            const stepKey = step.step_index ?? step.stepIndex ?? step.step_id ?? step.id;
            const usage = step.usage as Record<string, unknown> | undefined;
            if (usage && typeof usage.input_tokens === "number") {
              contextTokens = usage.input_tokens + (typeof usage.cache_read_tokens === "number" ? usage.cache_read_tokens : 0);
              session.usage = session.usage ?? {};
              session.usage.contextTokens = contextTokens;
              session.usage.contextEngine = "agy";
              if (typeof usage.output_tokens === "number" && usage.output_tokens > 0 && stepKey !== lastUsageStepKey) {
                lastUsageStepKey = stepKey;
                turnOutputTokens += usage.output_tokens;
                session.usage.lastOutputTokens = turnOutputTokens;
                session.usage.outputTokens = (session.usage.outputTokens ?? 0) + usage.output_tokens;
              }
            }
            if (typeof step.text_delta === "string" && step.text_delta) {
              if (pendingRetryError) responseAfterRetryError = true;
              // Deltas of one response step form one block; a different step starts a new one
              const newStep = stepKey !== undefined && textStepKey !== undefined && stepKey !== textStepKey;
              if (stepKey !== undefined) textStepKey = stepKey;
              hasStreamedText = true;
              yield blocks.text(step.text_delta, newStep);
            }
            if (step.state === "ACTIVE" && !step.text_delta) {
              yield { type: "thinking_started" };
            }
          } else if (step.step_type === "tool" && step.state === "ACTIVE") {
            blocks.close();
            const toolName = typeof step.tool_name === "string" ? step.tool_name : "tool";
            const toolInfo = (step.tool_info as Record<string, unknown>) ?? {};
            yield {
              type: "tool_started",
              name: toolName,
              detail: JSON.stringify(toolInfo.parameters ?? {}),
            };
          }
        }

        // Result finalize
        if (eventType === "result") {
          if (this.interrupted.delete(session.sessionId)) {
            yield { type: "result", result: "(Interrupted)", isError: false };
            return;
          }
          finished = true;
          const resObj = (event.result ?? {}) as Record<string, unknown>;
          const responseText = typeof resObj.response === "string" ? resObj.response : undefined;
          const errorText = typeof resObj.error === "string" && resObj.error.trim() ? resObj.error.trim() : undefined;
          const hasOutput = Boolean(responseText && responseText.trim()) || hasStreamedText;
          // A transport error that agy retried counts only if nothing was produced after it.
          const unrecoveredRetry = pendingRetryError && !responseAfterRetryError ? pendingRetryError : undefined;
          const interrupted = ["CANCELED", "INTERRUPTED", "INVALID"].includes(String(resObj.status));
          const failure = errorText ?? unrecoveredRetry;

          // Agy populates result.error and result.status="ERROR" on every subsequent turn once any step in the
          // conversation trajectory has recorded an ERROR_MESSAGE (e.g. a transient HTTP retry on an earlier turn),
          // even when the turn succeeded and produced a full response. Only emit an error when no output was produced,
          // or when the last transport attempt failed and no response followed it.
          if ((!hasOutput && failure) || unrecoveredRetry) {
            yield { type: "error", message: (unrecoveredRetry ?? failure)! };
          } else if (pendingRetryError) {
            this.log.info({ sessionId: session.sessionId }, "Agy API retry recovered; delivering final response");
          }

          const isError = Boolean(unrecoveredRetry) || interrupted || (!hasOutput && (Boolean(errorText) || resObj.status === "ERROR"));

          yield {
            type: "result",
            result: responseText,
            isError,
          };
          return;
        }
      }
      if (this.interrupted.delete(session.sessionId)) {
        yield { type: "result", result: "(Interrupted)", isError: false };
      } else {
        // A process that ended before it emitted a terminal result did not finish the turn
        yield { type: "error", message: pendingRetryError ?? (await describeExit("Antigravity", ep.process, ep.stderr?.() ?? "")) };
        yield { type: "result", isError: true };
      }
    } finally {
      ep.busy = false;
      ep.lastActiveAt = Date.now();
      this.scheduleIdle(session.sessionId);
      const rotateAt = this.config.contextLimitTokens ?? AGY_ROTATE_CONTEXT_TOKENS;
      if (rotateAt > 0 && contextTokens > rotateAt) {
        this.log.info(
          { sessionId: session.sessionId, conversation: session.agySessionId, contextTokens },
          "Agy conversation is large; the next turn starts a new one",
        );
        session.usage = session.usage ?? {};
        session.usage.compactions = (session.usage.compactions ?? 0) + 1;
        session.usage.lastCompactionAt = Date.now();
        session.usage.lastCompactionPreTokens = contextTokens;
        session.usage.lastCompactionTrigger = "auto-rotate";
        session.agySessionId = undefined;
        // The new conversation gets the recent chat again, not just what was said since this turn
        session.lastContextMessageId = undefined;
        if (session.memorySeen) delete session.memorySeen.agy;
        if (finished && this.processes.get(session.sessionId) === ep) this.startHandoverNote(ep);
        else this.release(session.sessionId);
      }
    }
  }

  /**
   * Has a conversation that is being replaced write down what its successor needs. Its process is no longer the
   * session's and ends with the note.
   */
  private startHandoverNote(ep: EngineProcess): void {
    const { sessionId } = ep;
    const proc = ep.process!;
    this.clearIdleTimer(sessionId);
    this.processes.delete(sessionId);
    const timer = setTimeout(() => terminate(proc), HANDOVER_NOTE_TIMEOUT_MS);
    const done = this.readHandoverNote(ep)
      .then((note) => {
        const saved = note !== undefined && saveHandoverNote(ep.workspaceDir, note);
        this.log.info({ sessionId, chars: note?.length, saved }, "Agy handover note");
      })
      .catch((err) => this.log.warn({ sessionId, error: err }, "Agy wrote no handover note"))
      .finally(() => {
        clearTimeout(timer);
        terminate(proc);
        if (this.handovers.get(sessionId)?.proc === proc) this.handovers.delete(sessionId);
      });
    this.handovers.set(sessionId, { done, proc });
  }

  private async readHandoverNote(ep: EngineProcess): Promise<string | undefined> {
    const lines = ep.output!.lines();
    ep.process!.stdin!.write(JSON.stringify({ event: "user", message: { content: HANDOVER_NOTE_PROMPT } }) + "\n");
    let note = "";
    for await (const line of lines) {
      let event: any;
      try {
        event = JSON.parse(line);
      } catch {
        continue;
      }
      const type = event.event ?? event.type;
      const step = event.step_update;
      // It was told not to act; nobody would see what it does
      if (type === "step_update" && step?.step_type === "tool") return undefined;
      if (type === "step_update" && step?.step_type === "agent_response" && typeof step.text_delta === "string") note += step.text_delta;
      if (type === "result") return note || (typeof event.result?.response === "string" ? event.result.response : undefined);
    }
    return undefined;
  }

  /**
   * Antigravity's stream-json input takes only "user" messages and ignores any other event, so an interrupt ends
   * the process instead; the next turn resumes the conversation with --conversation.
   */
  sendControl(sessionId: string, request: Record<string, unknown>): boolean {
    if (request.subtype !== "interrupt") return false;
    const handover = this.handovers.get(sessionId);
    if (handover?.awaited) {
      this.interrupted.add(sessionId);
      terminate(handover.proc);
      return true;
    }
    const ep = this.processes.get(sessionId);
    if (!ep?.busy || !ep.process || ep.process.exitCode !== null || ep.process.signalCode !== null) {
      return false;
    }
    const proc = ep.process;
    this.interrupted.add(sessionId);
    this.clearIdleTimer(sessionId);
    this.processes.delete(sessionId);
    // A tool command that ignores SIGTERM must not keep the turn running
    terminate(proc);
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
    const handover = this.handovers.get(sessionId);
    if (handover) terminate(handover.proc);
    const ep = this.processes.get(sessionId);
    if (!ep) return;
    this.clearIdleTimer(sessionId);
    if (ep.process) terminate(ep.process);
    this.processes.delete(sessionId);
  }

  async shutdown(): Promise<void> {
    for (const { proc } of this.handovers.values()) terminate(proc);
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
      this.log.info({ sessionId }, "Agy process idle timeout, terminating");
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
