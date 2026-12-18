import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, existsSync, writeFileSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Logger } from "pino";
import { isEphemeralSessionId } from "../../jobs/types.js";
import type { Session } from "../../sessions/types.js";
import { buildContextHandoverPrimer, buildContextUpdate } from "../../sessions/handover.js";
import { clearHandoverNote, HANDOVER_NOTE_PROMPT, saveHandoverNote } from "../../sessions/handover-note.js";
import { engineEnv } from "../env.js";
import { buildSystemPromptParts, splitRuleChunks } from "../prompt.js";
import { LineReader } from "../line-reader.js";
import { collectStderr, describeExit, describeSpawnFailure, handleProcessErrors, terminate, terminateAll } from "../process-errors.js";
import { TextBlocks } from "../text-blocks.js";
import type {
  BotIdentity,
  EngineAdapter,
  EngineCapabilities,
  EngineEvent,
  EngineProcess,
  EngineRuntimeConfig,
} from "../types.js";
import { AGY_EFFORTS, agyModelTier, discoverAgyCapabilities } from "./discovery.js";
import { agyHooks, steerHookUrl, STEER_URL_ENV, writeHookFile } from "../../steer/steer.js";
import { markMemorySeen, sessionMemorySnapshot, takeMemoryUpdate } from "../../memory/prompt.js";

// Default context size (tokens) past which the next turn starts a new Antigravity conversation; the gateway's
// engines.contextLimitTokens replaces it, and 0 there turns the switch off. Antigravity compacts its
// context on its own near 270k tokens, mid-task, after which it loses track of the task and of its instructions;
// starting over between turns, with a handover of the recent conversation, avoids that.
export const AGY_ROTATE_CONTEXT_TOKENS = 150_000;
// A turn that was stopped or failed leaves its conversation in place for the correction that usually follows.
// Past this many times the limit it is replaced all the same, before Antigravity compacts it on its own.
export const AGY_ROTATE_HARD_FACTOR = 1.5;
// "API error (attempt 1): 503 Service Unavailable": Antigravity is about to try again by itself
const RETRIED_ERROR_RE = /^API error \(attempt \d+\):/i;
// Antigravity's words for a --conversation id it does not have
const CONVERSATION_GONE_RE = /\bconversation\b.{0,80}\bnot found\b/i;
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
  const file = join(sessionDir, ".agents", "hooks.json");
  let existing: Record<string, unknown> = {};
  if (existsSync(file)) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(file, "utf-8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) existing = parsed as Record<string, unknown>;
    } catch {
      // An unreadable file is replaced
    }
  }
  // Antigravity reads the file whenever a hook is due, also for another conversation in this workspace
  writeHookFile(file, JSON.stringify({ ...existing, ...agyHooks() }, null, 2) + "\n");
}

type TurnOutcome = "ok" | "resume_failed";

type AgyProcess = EngineProcess & {
  // The conversation this process was started to resume
  resumes?: string;
  // Turns it has been given
  turns: number;
};

/** Scheduled runs, side questions and memory reviews: nothing follows their turn, so no note is written after it. */
function isThrowawaySession(sessionId: string): boolean {
  return isEphemeralSessionId(sessionId) || sessionId.startsWith("memory-");
}

export class AgyEngineAdapter implements EngineAdapter {
  readonly type = "agy" as const;
  readonly supportsSteer = true;
  // How long Antigravity may stay silent after one of its API-attempt errors before the turn is given up
  retryStallMs = 5 * 60_000;

  private processes = new Map<string, AgyProcess>();
  // Every Antigravity process that has not exited yet, also one a /stop or a release is still ending
  private running = new Set<ChildProcess>();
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

  acquire(session: Session, botId: string, botExtraArgs?: string[], identity?: BotIdentity): AgyProcess {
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
    if (!modelTier && activeEffort && AGY_EFFORTS.includes(activeEffort.toLowerCase())) {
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
      env: engineEnv({ POCKETAGENT_SESSION_ID: session.sessionId, [STEER_URL_ENV]: steerHookUrl(this.config.apiPort) }),
    });
    if (proc.pid !== undefined) {
      this.running.add(proc);
      proc.once("exit", () => this.running.delete(proc));
    }

    const ep: AgyProcess = {
      sessionId: session.sessionId,
      engineType: "agy",
      engineSessionId: session.agySessionId,
      resumes: session.agySessionId,
      turns: 0,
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
    const outcome = yield* this.runTurn(session, text, botId, botExtraArgs, identity);
    if (outcome !== "resume_failed") return;

    // Antigravity no longer has the conversation: start a new one, with a handover of the chat
    const lost = session.agySessionId;
    const memorySeen = session.memorySeen?.agy;
    this.log.warn({ sessionId: session.sessionId, conversation: lost }, "Agy could not resume the conversation, starting a new one");
    session.agySessionId = undefined;
    this.release(session.sessionId);
    try {
      yield* this.runTurn(session, text, botId, botExtraArgs, identity);
    } finally {
      // No new conversation came of it either: whatever was wrong, the old one may still be there next time
      if (!session.agySessionId) {
        session.agySessionId = lost;
        if (session.memorySeen) {
          if (memorySeen === undefined) delete session.memorySeen.agy;
          else session.memorySeen.agy = memorySeen;
        }
      }
    }
  }

  private async *runTurn(
    session: Session,
    text: string,
    botId: string,
    botExtraArgs?: string[],
    identity?: BotIdentity,
  ): AsyncGenerator<EngineEvent, TurnOutcome> {
    const ep = this.acquire(session, botId, botExtraArgs, identity);
    if (!ep.process?.stdin || !ep.output) {
      // Why it did not start arrives as an "error" event a moment later
      await new Promise((resolve) => setImmediate(resolve));
      yield { type: "error", message: (ep.process && describeSpawnFailure("Antigravity", ep.process)) ?? "Failed to spawn Agy process" };
      return "ok";
    }

    ep.busy = true;
    ep.lastActiveAt = Date.now();
    this.clearIdleTimer(session.sessionId);
    this.interrupted.delete(session.sessionId);
    // The conversation this turn asks a new process to resume
    const resumes = ep.turns === 0 ? ep.resumes : undefined;
    ep.turns++;
    // A conversation's first turn; it has no id until Antigravity names it
    let firstTurn = !session.agySessionId;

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
      const update = buildContextUpdate(session, "agy", text);
      if (update) fullPrompt = `${update}\n\n${text}`;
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
    // API-attempt errors can be followed by an internal retry and a successful final response; the terminal result,
    // or the end of the process, tells whether the turn got over them.
    let pendingRetryError: string | undefined;
    let responseAfterRetryError = false;
    let stalled: ReturnType<typeof setTimeout> | undefined;
    const isRetryError = (message: string) => RETRIED_ERROR_RE.test(message);
    let turnOutputTokens = 0;
    let lastUsageStepKey: unknown;
    let hasStreamedText = false;
    // The turn reached its result, and that was not a failure
    let clean = false;
    let events = 0;

    try {
      for await (const line of lines) {
        let event: Record<string, unknown>;
        try {
          event = JSON.parse(line);
        } catch {
          continue;
        }
        events++;
        clearTimeout(stalled);

        const eventType = (event.event as string) || (event.type as string);

        // Error event
        if (eventType === "error") {
          const msg = typeof event.message === "string"
            ? event.message
            : (typeof event.error === "string" ? event.error : "Agy engine error");
          if (isRetryError(msg)) {
            pendingRetryError = msg;
            responseAfterRetryError = false;
            // Antigravity tries again by itself. If nothing at all follows, it gave up without saying so, and the
            // chat must not stay busy for ever: its process is ended, which fails the turn with this error.
            stalled = setTimeout(() => {
              this.log.warn({ sessionId: session.sessionId, error: msg }, "Antigravity went quiet after an API error, ending it");
              if (ep.process) terminate(ep.process);
            }, this.retryStallMs);
            stalled.unref();
            continue;
          }
          if (this.interrupted.delete(session.sessionId)) {
            yield { type: "result", result: "(Interrupted)", isError: false };
            return "ok";
          }
          // Antigravity may still be working on this turn; what it writes later would be read as the answer to the
          // next message. The next turn resumes the conversation in a new process instead.
          this.release(session.sessionId);
          if (resumes && events === 1 && CONVERSATION_GONE_RE.test(msg)) return "resume_failed";
          yield { type: "error", message: msg };
          return "ok";
        }

        // Session init
        if (eventType === "init" && typeof event.conversation_id === "string") {
          if (resumes && event.conversation_id !== resumes) {
            // Antigravity only warned about the id and opened a new conversation, which has this message already,
            // without a handover. The next turn gives it the recent chat again.
            this.log.warn(
              { sessionId: session.sessionId, requested: resumes, conversation: event.conversation_id },
              "Agy did not resume the conversation and started a new one",
            );
            session.lastContextMessageId = undefined;
            firstTurn = true;
          }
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
          // After a failed attempt the model answered after all, be it with a tool call alone
          if (pendingRetryError && step.step_type === "tool") responseAfterRetryError = true;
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
            return "ok";
          }
          const resObj = (event.result ?? {}) as Record<string, unknown>;
          const responseText = typeof resObj.response === "string" ? resObj.response : undefined;
          const errorText = typeof resObj.error === "string" && resObj.error.trim() ? resObj.error.trim() : undefined;
          const hasOutput = Boolean(responseText && responseText.trim()) || hasStreamedText;
          // A transport error that agy retried counts only if nothing was produced after it.
          const unrecoveredRetry = pendingRetryError && !responseAfterRetryError ? pendingRetryError : undefined;
          // result.error still names an attempt this turn got over; an answer given through tools has no text to show for it
          const overcome = Boolean(pendingRetryError) && responseAfterRetryError && (!errorText || isRetryError(errorText));
          const interrupted = ["CANCELED", "INTERRUPTED", "INVALID"].includes(String(resObj.status));
          const failure = errorText ?? unrecoveredRetry;

          // Agy populates result.error and result.status="ERROR" on every subsequent turn once any step in the
          // conversation trajectory has recorded an ERROR_MESSAGE (e.g. a transient HTTP retry on an earlier turn),
          // even when the turn succeeded and produced a full response. Only emit an error when no output was produced,
          // or when the last transport attempt failed and no response followed it.
          if ((!hasOutput && failure && !overcome) || unrecoveredRetry) {
            yield { type: "error", message: (unrecoveredRetry ?? failure)! };
          } else if (pendingRetryError) {
            this.log.info({ sessionId: session.sessionId }, "Agy API retry recovered; delivering final response");
          }

          const isError = Boolean(unrecoveredRetry) || interrupted || (!hasOutput && !overcome && (Boolean(errorText) || resObj.status === "ERROR"));
          clean = !isError;

          yield {
            type: "result",
            result: responseText,
            isError,
          };
          return "ok";
        }
      }
      if (this.interrupted.delete(session.sessionId)) {
        yield { type: "result", result: "(Interrupted)", isError: false };
        return "ok";
      }
      // A process that ended before it emitted a terminal result did not finish the turn
      const exit = await describeExit("Antigravity", ep.process, ep.stderr?.() ?? "");
      const code = ep.process.exitCode;
      // It was started to resume a conversation and quit before it said anything: it could not
      if (resumes && events === 0 && ep.process.pid !== undefined && code !== null && code !== 0) return "resume_failed";
      yield { type: "error", message: pendingRetryError ?? exit };
      yield { type: "result", isError: true };
      return "ok";
    } finally {
      clearTimeout(stalled);
      ep.busy = false;
      ep.lastActiveAt = Date.now();
      this.scheduleIdle(session.sessionId);
      const rotateAt = this.config.contextLimitTokens ?? AGY_ROTATE_CONTEXT_TOKENS;
      // After a turn that was stopped or failed, the conversation that knows the task stays for what the user says
      // next, and is replaced after its next clean turn. A conversation's first turn never replaces it: with a limit
      // below what a new conversation starts at, every turn would.
      const tooLarge = clean ? contextTokens > rotateAt : contextTokens > rotateAt * AGY_ROTATE_HARD_FACTOR;
      if (rotateAt > 0 && !firstTurn && tooLarge) {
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
        if (isThrowawaySession(session.sessionId)) {
          // Its workspace may be the chat's own (/btw), whose note stays
          this.release(session.sessionId);
        } else if (clean && this.processes.get(session.sessionId) === ep) {
          this.startHandoverNote(ep);
        } else {
          // A note from an earlier replacement says nothing about this conversation
          this.dropHandoverNote(ep.workspaceDir);
          this.release(session.sessionId);
        }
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
        if (!saved) this.dropHandoverNote(ep.workspaceDir);
        this.log.info({ sessionId, chars: note?.length, saved }, "Agy handover note");
      })
      .catch((err) => {
        this.dropHandoverNote(ep.workspaceDir);
        this.log.warn({ sessionId, error: err }, "Agy wrote no handover note");
      })
      .finally(() => {
        clearTimeout(timer);
        terminate(proc);
        if (this.handovers.get(sessionId)?.proc === proc) this.handovers.delete(sessionId);
      });
    this.handovers.set(sessionId, { done, proc });
  }

  /** Removes the note an earlier conversation left, so that it is not handed on as this one's. */
  private dropHandoverNote(workspaceDir: string): void {
    try {
      clearHandoverNote(workspaceDir);
    } catch (err) {
      this.log.warn({ workspaceDir, error: err instanceof Error ? err.message : String(err) }, "Could not remove the old handover note");
    }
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
      // A failed note turn must not hold the next message until the timeout; an attempt Antigravity retries may still come good
      if (type === "error" && !RETRIED_ERROR_RE.test(String(event.message ?? event.error ?? ""))) return undefined;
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

  /**
   * Returns once every Antigravity process is gone, those writing a handover note included: the caller exits next,
   * and a process that ignores SIGTERM during a tool command would go on working with nobody watching.
   */
  async shutdown(): Promise<void> {
    for (const id of this.processes.keys()) this.clearIdleTimer(id);
    this.processes.clear();
    await terminateAll(this.running);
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
