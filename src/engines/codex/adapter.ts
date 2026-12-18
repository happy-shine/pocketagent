import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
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
import {
  appServerExtraArgs,
  buildAppServerArgs,
  CodexAppServer,
  codexConfigFingerprint,
  toExecEvent,
} from "./app-server.js";
import { discoverCodexCapabilities } from "./discovery.js";
import { buildCodexSpawnArgs, mapCodexEvent, parseCodexJsonLine } from "./parser.js";
import { findCodexRollout, readCodexContextSize } from "./rollout.js";
import { LineReader } from "../line-reader.js";
import { collectStderr, describeExit, handleProcessErrors, terminate } from "../process-errors.js";
import { TextBlocks } from "../text-blocks.js";
import { markMemorySeen, sessionMemorySnapshot, takeMemoryUpdate } from "../../memory/prompt.js";

// Reasoning efforts Codex models take; an effort another engine left on the session (or a typo) is not passed on
const CODEX_EFFORTS = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]);

// The last one: the user switched Codex to another model provider, which it does not allow within a thread
const RESUME_FAILED_RE = /no rollout found|thread not found|session not found|cannot change this thread's model provider/i;

type TurnOutcome = "ok" | "resume_failed";

interface CodexEngineProcess extends EngineProcess {
  // Set while the conversation runs on a `codex app-server`
  server?: CodexAppServer;
  // Digest of the workspace instructions without the memory, whose changes reach the conversation in its messages
  rules?: string;
}

interface CodexTurn {
  session: Session;
  ep: CodexEngineProcess;
  prompt: string;
  extraArgs: string[];
  model?: string;
  effort?: string;
}

// How long a message waits for a turn that is still starting before it gets a turn of its own
const STEER_WAIT_MS = 30_000;

export class CodexEngineAdapter implements EngineAdapter {
  readonly type = "codex" as const;

  private processes = new Map<string, CodexEngineProcess>();
  // Codex binaries without a working `app-server`
  private execOnly = new Set<string>();
  // Sessions whose running turn /stop ended
  private interrupted = new Set<string>();
  // Rollout file of each Codex thread, once found
  private rollouts = new Map<string, string>();
  private config: EngineRuntimeConfig;
  private log: Logger;

  /** Only the app-server takes messages during a turn, `codex exec` does not. */
  get supportsSteer(): boolean {
    return Boolean(this.config.codex?.appServer) && !this.execOnly.has(this.config.binary);
  }

  constructor(config: EngineRuntimeConfig, log: Logger) {
    this.config = config;
    this.log = log.child({ module: "codex-engine-adapter" });
  }

  async getCapabilities(forceRefresh?: boolean): Promise<EngineCapabilities> {
    return discoverCodexCapabilities(this.config.binary, this.config.customModels, forceRefresh);
  }

  private refreshWorkspaceRules(sessionDir: string, session: Session, botId: string, identity?: BotIdentity) {
    const memory = sessionMemorySnapshot(this.config.memoryDir, botId, session);
    const prompt = {
      agentsDir: this.config.agentsDir,
      botId,
      apiPort: this.config.apiPort,
      chatId: session.chatId,
      channelType: session.channelType,
      isGroup: Boolean(session.isGroup),
      identity,
      backgroundJobs: this.config.backgroundJobs,
      steer: this.supportsSteer,
    };
    const systemParts = buildSystemPromptParts({ ...prompt, memory });
    if (systemParts.length > 0) {
      const ordered = prioritizeSystemPromptParts(systemParts);
      writeFileSync(join(sessionDir, "AGENTS.md"), ordered.join("\n\n---\n\n"));
    }
    const rules = createHash("sha1").update(buildSystemPromptParts(prompt).join("\n")).digest("hex");
    return { memory, rules };
  }

  acquire(session: Session, botId: string, botExtraArgs?: string[], identity?: BotIdentity): CodexEngineProcess {
    const existing = this.processes.get(session.sessionId);
    if (existing) {
      const { memory, rules } = this.refreshWorkspaceRules(existing.workspaceDir, session, botId, identity);
      existing.promptMemory = memory;
      existing.rules = rules;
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
    const { memory, rules } = this.refreshWorkspaceRules(sessionDir, session, botId, identity);

    const ep: CodexEngineProcess = {
      sessionId: session.sessionId,
      engineType: "codex",
      engineSessionId: session.codexSessionId,
      busy: false,
      lastActiveAt: Date.now(),
      workspaceDir: sessionDir,
      promptMemory: memory,
      rules,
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
    const outcome = yield* this.runTurn(session, text, botId, botExtraArgs, identity);
    if (outcome === "resume_failed") {
      // The thread is gone (its file was deleted): start a new one with a handover of the chat
      this.log.warn({ sessionId: session.sessionId, codexSessionId: session.codexSessionId }, "Codex thread not found, starting a new one");
      session.codexSessionId = undefined;
      if (session.memorySeen) delete session.memorySeen.codex;
      yield* this.runTurn(session, text, botId, botExtraArgs, identity);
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
        const primer = buildContextHandoverPrimer(session, "codex", ep.workspaceDir, undefined, text);
        if (primer) {
          fullPrompt = `${primer}\n\n${text}`;
        }
      }

      if (agentsMdContent) {
        fullPrompt = `<pocketagent-system>\n${agentsMdContent}\n</pocketagent-system>\n\n${fullPrompt}`;
        markMemorySeen(session, "codex", ep.promptMemory);
      }
    } else if (session.codexSessionId && session.lastEngine && session.lastEngine !== "codex") {
      const deltaTurns = getDeltaTurnsForEngine(session, "codex", text);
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

    const extraArgs = [...this.config.extraArgs];
    if (botExtraArgs) extraArgs.push(...botExtraArgs);

    const isForeignModel = (m?: string) => {
      if (!m) return false;
      const lower = m.toLowerCase();
      return lower.startsWith("gemini") || lower.startsWith("claude") || lower.includes("sonnet") || lower.includes("opus") || lower.includes("haiku") || lower.startsWith("grok");
    };

    const rawModel = session.engineModels?.codex ?? (!isForeignModel(session.model) ? session.model : undefined);
    const activeModel = rawModel ?? (!isForeignModel(this.config.model) ? this.config.model : undefined);
    const rawEffort = (session.engineEfforts?.codex ?? session.effort ?? this.config.effort)?.toLowerCase();
    const effort = rawEffort && CODEX_EFFORTS.has(rawEffort) ? rawEffort : undefined;

    const turn: CodexTurn = { session, ep, prompt: fullPrompt, extraArgs, model: activeModel, effort };
    try {
      const outcome = yield* this.serverTurn(turn);
      return outcome === "unsupported" ? yield* this.execTurn(turn) : outcome;
    } finally {
      this.recordContextSize(session);
      ep.busy = false;
      ep.lastActiveAt = Date.now();
      if (this.processes.get(session.sessionId) === ep) this.scheduleIdle(session.sessionId);
    }
  }

  /** Runs the turn on the conversation's `codex app-server`, which is started if it is not up. */
  private async *serverTurn(turn: CodexTurn): AsyncGenerator<EngineEvent, TurnOutcome | "unsupported"> {
    const { session, ep, model, effort } = turn;
    const { binary, codex } = this.config;
    if (!codex?.appServer || this.execOnly.has(binary)) return "unsupported";
    const extraArgs = appServerExtraArgs(turn.extraArgs);
    if (!extraArgs) return "unsupported";

    const args = buildAppServerArgs({
      extraArgs,
      sandbox: codex.sandbox,
      nativeMemory: this.config.nativeMemory,
      autoCompactTokens: this.config.contextLimitTokens,
      writableDirs: ep.promptMemory ? [ep.promptMemory.chat.dir, ep.promptMemory.bot.dir] : undefined,
    });
    const settings = JSON.stringify([binary, args, codex, model, effort, ep.rules, codexConfigFingerprint()]);

    let server = ep.server;
    if (server && (server.closed || server.settings !== settings || server.threadId !== session.codexSessionId)) {
      server.stop();
      server = ep.server = undefined;
    }

    const released = () => this.processes.get(session.sessionId) !== ep;
    const interrupted = () => this.interrupted.delete(session.sessionId);
    const fail = function* (message: string): Generator<EngineEvent> {
      yield { type: "error", message };
      yield { type: "result", result: message, isError: true };
    };
    const stop = () => {
      ep.server?.stop();
      ep.server = undefined;
    };

    if (!server) {
      this.log.info({ sessionId: session.sessionId, args, thread: session.codexSessionId }, "Starting Codex app-server");
      const proc = spawn(binary, args, {
        stdio: ["pipe", "pipe", "pipe"],
        cwd: ep.workspaceDir,
        env: { ...process.env, POCKETAGENT_SESSION_ID: session.sessionId },
      });
      handleProcessErrors(proc, this.log, session.sessionId);
      ep.process = proc;
      ep.stderr = collectStderr(proc);
      server = ep.server = new CodexAppServer(proc, settings);
      try {
        await server.initialize();
      } catch (err) {
        stop();
        if (interrupted()) {
          yield { type: "result", result: "(Interrupted)", isError: false };
          return "ok";
        }
        if (released()) {
          yield* fail("Codex was stopped");
          return "ok";
        }
        // An old CLI, or one that cannot start at all: `codex exec` works, or says what is wrong
        const stderr = ep.stderr();
        if (/unrecognized subcommand|unexpected argument/i.test(stderr)) this.execOnly.add(binary);
        this.log.warn({ sessionId: session.sessionId, err, stderr }, "Codex app-server did not start, using codex exec");
        return "unsupported";
      }
      const resumed = session.codexSessionId;
      try {
        await server.start({ id: resumed, cwd: ep.workspaceDir, approvalPolicy: codex.approvalPolicy, sandbox: codex.sandbox, model });
      } catch (err) {
        stop();
        if (interrupted()) {
          yield { type: "result", result: "(Interrupted)", isError: false };
          return "ok";
        }
        const message = err instanceof Error ? err.message : String(err);
        if (resumed && RESUME_FAILED_RE.test(message)) return "resume_failed";
        yield* fail(message);
        return "ok";
      }
      if (!resumed) {
        session.codexSessionId = server.threadId;
        ep.engineSessionId = server.threadId;
        yield { type: "session_started", sessionId: server.threadId! };
      }
    }

    const blocks = new TextBlocks();
    let preview = { item: "", text: "" };
    let lastError: string | undefined;
    let completed: Record<string, unknown> | undefined;
    let outputTokens = 0;
    try {
      if (!this.interrupted.has(session.sessionId)) {
        for await (const note of server.turn(turn.prompt, model, effort)) {
          // Stopped before Codex had begun
          if (note.method === "turn/started" && this.interrupted.has(session.sessionId)) server.interrupt();

          if (note.method === "turn/completed") {
            completed = note.params.turn as Record<string, unknown>;
          } else if (note.method === "error") {
            const message = turnErrorMessage(note.params.error);
            // A message cut off by it is written anew
            preview.text = "";
            if (note.params.willRetry) this.log.info({ sessionId: session.sessionId, message }, "Codex reconnecting");
            else lastError = message;
          } else if (note.method === "warning") {
            this.log.info({ sessionId: session.sessionId, message: note.params.message }, "Codex warning");
          } else if (note.method === "thread/tokenUsage/updated" && note.params.turnId === server.turnId) {
            // After a resume the usage of the turn before is reported once more
            const last = (note.params.tokenUsage as { last?: Record<string, unknown> } | undefined)?.last;
            outputTokens += Number(last?.outputTokens) || 0;
          }
          if (note.method === "item/agentMessage/delta") {
            const item = String(note.params.itemId);
            if (item !== preview.item) preview = { item, text: "" };
            preview.text += String(note.params.delta ?? "");
            yield { type: "preview", text: preview.text };
            continue;
          }
          const event = toExecEvent(note);
          for (const ev of event ? mapCodexEvent(event) : []) {
            // Codex reports each agent message whole
            if (ev.type === "text") {
              yield blocks.text(ev.text, true);
              continue;
            }
            blocks.close();
            yield ev;
          }
        }
      }
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
    recordTurnOutput(session, { output_tokens: outputTokens });

    // After a failure or a stop the next message starts a new process, so that nothing is left running or stuck
    if (interrupted() || completed?.status === "interrupted") {
      stop();
      yield { type: "result", result: "(Interrupted)", isError: false };
    } else if (completed?.status === "completed") {
      yield { type: "result", isError: false };
    } else {
      const reason = completed?.error ? turnErrorMessage(completed.error) : lastError;
      const message = completed || !server.closed
        ? reason ?? "Codex turn failed"
        : await describeExit("Codex", server.proc, ep.stderr?.() ?? "");
      stop();
      yield* fail(message);
    }
    return "ok";
  }

  /** Runs the turn in a `codex exec` process of its own. */
  private async *execTurn(turn: CodexTurn): AsyncGenerator<EngineEvent, TurnOutcome> {
    const { session, ep, model, effort } = turn;
    const extraArgs = [...turn.extraArgs];
    if (model) extraArgs.push("--model", model);
    if (effort) extraArgs.push("-c", `model_reasoning_effort=${effort}`);

    const spawnCmd = buildCodexSpawnArgs({
      binary: this.config.binary,
      prompt: turn.prompt,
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
    // "exit" rather than "close": a command Codex left running may hold the pipes open long after it is gone
    const closed = new Promise<number | null>((resolve) => {
      proc.once("error", (err) => {
        processError = err.message;
        // A process that never started emits no "exit"
        if (proc.pid === undefined) resolve(null);
      });
      proc.once("exit", resolve);
    });
    const stderr = collectStderr(proc);
    proc.stdin?.on("error", (err) => { processError ??= err.message; });
    proc.stdin?.end(spawnCmd.stdin);

    if (!proc.stdout) {
      const message = `Could not start Codex${processError ? `: ${processError}` : ""}`;
      yield { type: "error", message };
      yield { type: "result", result: message, isError: true };
      return "ok";
    }
    const reader = new LineReader(proc.stdout);
    proc.once("exit", () => setTimeout(() => reader.end(), 1000).unref());
    const lines = reader.lines();
    const resumed = Boolean(session.codexSessionId);
    let answered = false;
    let resumeError = false;
    const blocks = new TextBlocks();
    let result: Extract<EngineEvent, { type: "result" }> | undefined;
    let lastError: string | undefined;
    let retry: string | undefined;

    for await (const line of lines) {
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
          if (resumed && !answered && RESUME_FAILED_RE.test(ev.message)) {
            resumeError = true;
            continue;
          }
        }
        if (ev.type === "text" || ev.type === "tool_started") answered = true;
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
    if (resumed && !answered && !this.interrupted.has(session.sessionId)
      && (resumeError || (code !== 0 && RESUME_FAILED_RE.test(stderr())))) {
      return "resume_failed";
    }
    if (this.interrupted.delete(session.sessionId) && !result) {
      yield { type: "result", result: "(Interrupted)", isError: false };
    } else if (result?.isError) {
      yield result;
    } else if (!result || code !== 0 || processError || lastError) {
      const reason = code === 0 ? "without a terminal event" : `with ${proc.signalCode ?? "code " + code}`;
      const detail = retry ? ` after reconnect attempt ${retry}` : "";
      const tail = stderr();
      const message = lastError ?? processError ?? `Codex exited ${reason}${detail}${tail ? `: ${tail}` : ""}`;
      if (!lastError) yield { type: "error", message };
      yield { type: "result", result: message, isError: true };
    } else {
      yield result;
    }
    return "ok";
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

  async steer(sessionId: string, text: string): Promise<boolean> {
    // A message right after the first one finds the turn still starting
    const deadline = Date.now() + STEER_WAIT_MS;
    while (Date.now() < deadline) {
      const ep = this.processes.get(sessionId);
      if (!ep?.busy || this.interrupted.has(sessionId) || !this.supportsSteer) return false;
      if (ep.server?.turnId) {
        try {
          await ep.server.steer(text);
          return true;
        } catch (err) {
          this.log.info({ sessionId, error: err }, "Codex did not take a message during its turn");
          return false;
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return false;
  }

  sendControl(sessionId: string, request: Record<string, unknown>): boolean {
    if (request.subtype !== "interrupt") return false;
    const ep = this.processes.get(sessionId);
    const proc = ep?.process;
    if (!ep?.busy || !proc || proc.exitCode !== null || proc.signalCode !== null) return false;
    this.interrupted.add(sessionId);
    // `codex exec` is the turn itself; an app-server is asked to end it, and goes once it has
    if (ep.server) ep.server.interrupt();
    else if (!proc.kill("SIGINT")) return false;
    setTimeout(() => terminate(proc), 5000).unref();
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
    this.processes.delete(sessionId);
    if (ep.server) ep.server.stop();
    else if (ep.process) terminate(ep.process);
  }

  async shutdown(): Promise<void> {
    for (const [id, ep] of this.processes) {
      this.clearIdleTimer(id);
      if (ep.server) ep.server.stop();
      else if (ep.process) terminate(ep.process);
    }
    this.processes.clear();
  }

  private scheduleIdle(sessionId: string): void {
    this.clearIdleTimer(sessionId);
    const ep = this.processes.get(sessionId);
    if (!ep) return;
    ep.idleTimer = setTimeout(() => {
      if (this.processes.get(sessionId) === ep) this.release(sessionId);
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

    if (oldestId) this.release(oldestId);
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

function turnErrorMessage(error: unknown): string {
  const { message, additionalDetails } = (error ?? {}) as { message?: unknown; additionalDetails?: unknown };
  const text = typeof message === "string" && message ? message : "Codex turn failed";
  return typeof additionalDetails === "string" && additionalDetails && !text.includes(additionalDetails)
    ? `${text} (${additionalDetails})`
    : text;
}
