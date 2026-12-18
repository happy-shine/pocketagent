import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { engineEnv } from "../env.js";
import { LineReader } from "../line-reader.js";
import { describeSpawnFailure, terminate, terminateAll } from "../process-errors.js";
import type { Logger } from "pino";
import type { Session } from "../../sessions/types.js";
import { buildContextHandoverPrimer, buildContextUpdate } from "../../sessions/handover.js";
import { buildSystemPromptParts, prioritizeSystemPromptParts } from "../prompt.js";
import type {
  BotIdentity,
  EngineAdapter,
  EngineCapabilities,
  EngineEvent,
  EngineProcess,
  EngineRuntimeConfig,
} from "../types.js";
import { discoverGrokCapabilities } from "./discovery.js";
import { buildGrokSpawnArgs, GrokEventMapper, grokPromptWithRules, grokRulesFitArgv, parseGrokJsonLine } from "./parser.js";
import { claudeStyleHooks, steerHookUrl, STEER_URL_ENV, writeHookFile } from "../../steer/steer.js";
import { markMemorySeen, sessionMemorySnapshot, takeMemoryUpdate } from "../../memory/prompt.js";

const GROK_EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
const MAX_STDERR_LENGTH = 4000;
// How long Grok gets to exit by itself once its turn has ended; it saves the session on its way out
const EXIT_GRACE_MS = 8000;
// Grok saying that a session is gone ("Session not found", "Session does not exist: <id>", "Failed to restore session
// from remote: 404 Not Found"). An unknown model, an API 404 or an MCP server's "command not found" is not that.
const SESSION_GONE_RE = /\b(session|conversation)\b.{0,80}(not found|does not exist|no such|\b404\b)|\b(no such|unknown)\b.{0,20}\b(session|conversation)\b/i;
const GONE_RE = /not found|does not exist|no such|\b404\b/i;

type TurnOutcome = "ok" | "resume_failed";

/** Whether Grok's own words say that the session it was asked to resume no longer exists. */
export function isGrokSessionGone(text: string, resumeSessionId: string): boolean {
  return text
    .split("\n")
    .some((line) => SESSION_GONE_RE.test(line) || (line.includes(resumeSessionId) && GONE_RE.test(line)));
}

function errorMessage(events: EngineEvent[]): string {
  const error = events.find((e) => e.type === "error");
  return error?.type === "error" ? error.message : "";
}

/** Whether `done` settles within `ms`. */
function settlesWithin(done: Promise<unknown>, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), ms);
    void done.then(() => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

export class GrokEngineAdapter implements EngineAdapter {
  readonly type = "grok" as const;
  readonly supportsSteer = true;

  private processes = new Map<string, EngineProcess>();
  // Every Grok process that has not exited yet, also one a /stop or a release is still ending
  private running = new Set<ChildProcess>();
  private interrupted = new Set<string>();
  private config: EngineRuntimeConfig;
  private log: Logger;
  private exitGraceMs: number;

  constructor(config: EngineRuntimeConfig, log: Logger, exitGraceMs: number = EXIT_GRACE_MS) {
    this.config = config;
    this.log = log.child({ module: "grok-engine-adapter" });
    this.exitGraceMs = exitGraceMs;
  }

  /**
   * Grok reads project hooks only at a trusted git repository root, which session workspaces are not, so the
   * steer hooks are global. They do nothing in grok processes PocketAgent did not start (no steer URL set).
   * Checked before every turn, not once at start-up: a machine that never runs Grok gets no ~/.grok/hooks, and a
   * file that was deleted, or that names a Node which is gone, is put right.
   */
  private installSteerHooks(): void {
    // An empty GROK_HOME is no GROK_HOME, as for Grok itself
    const file = join(process.env.GROK_HOME || join(homedir(), ".grok"), "hooks", "pocketagent-steer.json");
    try {
      if (writeHookFile(file, JSON.stringify(claudeStyleHooks("grok"), null, 2) + "\n")) {
        this.log.info({ file }, "Installed Grok steer hooks");
      }
    } catch (err) {
      this.log.warn({ error: err instanceof Error ? err.message : String(err), file }, "Could not install Grok steer hooks");
    }
  }

  async getCapabilities(forceRefresh?: boolean): Promise<EngineCapabilities> {
    return discoverGrokCapabilities(this.config.binary, this.config.customModels, forceRefresh);
  }

  acquire(session: Session, botId: string, _botExtraArgs?: string[], _identity?: BotIdentity): EngineProcess {
    const existing = this.processes.get(session.sessionId);
    if (existing) {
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

    const ep: EngineProcess = {
      sessionId: session.sessionId,
      engineType: "grok",
      engineSessionId: session.grokSessionId,
      busy: false,
      lastActiveAt: Date.now(),
      workspaceDir: sessionDir,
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
    this.installSteerHooks();

    try {
      const outcome = yield* this.runTurn(session, ep, text, botId, botExtraArgs, identity);
      if (outcome === "resume_failed") {
        // Grok session vanished (e.g. ~/.grok/sessions was cleared): start fresh with a context handover
        const lost = session.grokSessionId;
        this.log.warn({ sessionId: session.sessionId, grokSessionId: lost }, "Grok session not found, starting a new one");
        session.grokSessionId = undefined;
        ep.engineSessionId = undefined;
        try {
          yield* this.runTurn(session, ep, text, botId, botExtraArgs, identity);
        } finally {
          // No new session came of it either: whatever was wrong, the old one may still be there next time
          if (!session.grokSessionId) {
            session.grokSessionId = lost;
            ep.engineSessionId = lost;
          }
        }
      }
    } finally {
      this.interrupted.delete(session.sessionId);
      ep.process = undefined;
      ep.busy = false;
      ep.lastActiveAt = Date.now();
      this.scheduleIdle(session.sessionId);
    }
  }

  private async *runTurn(
    session: Session,
    ep: EngineProcess,
    text: string,
    botId: string,
    botExtraArgs?: string[],
    identity?: BotIdentity,
  ): AsyncGenerator<EngineEvent, TurnOutcome> {
    const resumeSessionId = session.grokSessionId;
    const newSessionId = resumeSessionId ? undefined : randomUUID();

    // Context Handover check
    let fullPrompt = text;
    let rules: string | undefined;
    const prevMemorySeen = session.memorySeen?.grok;
    const restoreMemorySeen = () => {
      if (!session.memorySeen) return;
      if (prevMemorySeen === undefined) delete session.memorySeen.grok;
      else session.memorySeen.grok = prevMemorySeen;
    };
    // The dashboard can delete a session's workspace while the session is still held here
    mkdirSync(ep.workspaceDir, { recursive: true });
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
    const prioritizedRules = systemParts.length > 0 ? prioritizeSystemPromptParts(systemParts).join("\n\n---\n\n") : undefined;
    if (prioritizedRules) {
      // Keep AGENTS.md in the workspace up to date too (used when the directory is trusted or read by tools/subagents)
      writeFileSync(join(ep.workspaceDir, "AGENTS.md"), prioritizedRules);
    }

    if (!resumeSessionId) {
      // Grok only auto-loads AGENTS.md (and .grok/rules) in trusted folders, so the system prompt goes in via --rules
      rules = prioritizedRules;
      markMemorySeen(session, "grok", memory);

      if (session.turns && session.turns.length > 0) {
        const primer = buildContextHandoverPrimer(session, "grok", ep.workspaceDir, undefined, text);
        if (primer) {
          fullPrompt = `${primer}\n\n${text}`;
        }
      }
    } else if (session.lastEngine && session.lastEngine !== "grok") {
      const update = buildContextUpdate(session, "grok", text);
      if (update) fullPrompt = `${update}\n\n${text}`;
    }
    const memoryUpdate = takeMemoryUpdate(this.config.memoryDir, botId, session, "grok");
    if (memoryUpdate) {
      fullPrompt = `${memoryUpdate}\n\n${fullPrompt}`;
    }
    // --rules is the only way Grok takes a system prompt, and it has no file form. One too large for the command
    // line would keep the process from starting, so it leads the first prompt instead.
    if (rules && !grokRulesFitArgv(rules)) {
      fullPrompt = grokPromptWithRules(rules, fullPrompt);
      rules = undefined;
    }

    const isForeignModel = (m?: string) => {
      if (!m) return false;
      const lower = m.toLowerCase();
      return lower.startsWith("gpt") || lower.startsWith("o1") || lower.startsWith("o3") || lower.startsWith("gemini")
        || lower.startsWith("claude") || ["sonnet", "opus", "haiku", "fable"].some((n) => lower.includes(n));
    };

    const rawModel = session.engineModels?.grok ?? (!isForeignModel(session.model) ? session.model : undefined);
    const activeModel = rawModel ?? (!isForeignModel(this.config.model) ? this.config.model : undefined);

    // An explicit Grok effort passes through (allows model-specific ids); inherited ones must be valid for Grok
    const inheritedEffort = (session.effort ?? this.config.effort)?.toLowerCase();
    const activeEffort = session.engineEfforts?.grok
      ?? (inheritedEffort && GROK_EFFORTS.includes(inheritedEffort) ? inheritedEffort : undefined);

    // Pass the prompt through a file to stay clear of per-argument length limits
    const promptFile = join(tmpdir(), `pocketagent-grok-${randomUUID()}.md`);
    // It holds the chat's messages, and the temp folder may be shared with other users
    writeFileSync(promptFile, fullPrompt, { mode: 0o600 });

    const spawnCmd = buildGrokSpawnArgs({
      binary: this.config.binary,
      promptFile,
      resumeSessionId,
      newSessionId,
      rules,
      model: activeModel,
      effort: activeEffort,
      nativeMemory: this.config.nativeMemory,
      extraArgs: [...this.config.extraArgs, ...(botExtraArgs ?? [])],
    });

    this.log.info(
      { sessionId: session.sessionId, resume: resumeSessionId, newSessionId, model: activeModel, effort: activeEffort },
      "Spawning Grok turn process",
    );
    const proc = spawn(spawnCmd.cmd, spawnCmd.args, {
      stdio: ["ignore", "pipe", "pipe"],
      cwd: ep.workspaceDir,
      env: engineEnv({ POCKETAGENT_SESSION_ID: session.sessionId, [STEER_URL_ENV]: steerHookUrl(this.config.apiPort) }),
    });
    ep.process = proc;
    if (proc.pid !== undefined) {
      this.running.add(proc);
      proc.once("exit", () => this.running.delete(proc));
    }

    let stderr = "";
    proc.stderr?.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-MAX_STDERR_LENGTH);
    });
    // "exit" rather than "close": a command Grok left running may hold the pipes open long after it is gone
    const exited = new Promise<{ code: number | null; spawnError?: Error }>((resolve) => {
      proc.on("error", (err) => resolve({ code: null, spawnError: err }));
      proc.once("exit", (code) => resolve({ code }));
    });

    const mapper = new GrokEventMapper();
    // Grok got as far as running the session: any event that is not an error
    let sawProgress = false;
    let sawResult = false;
    // An error event that no "end" has followed yet. Grok reports a /stop as one, and carries on after some, so
    // only the end of its output tells whether the error failed the turn.
    let heldError: EngineEvent[] | undefined;
    // Grok wrote or did something after that error, which is what "carried on" means: an "end" right behind the
    // error (a rejected key, say) is the turn failing, not getting over it
    let workedOnAfterError = false;
    let failedAtEnd = false;

    try {
      if (!proc.stdout) {
        const { spawnError } = await exited;
        if (!resumeSessionId) restoreMemorySeen();
        const message = describeSpawnFailure("Grok", proc, spawnError) ?? `Could not start Grok${spawnError ? `: ${spawnError.message}` : ""}`;
        yield { type: "error", message };
        yield { type: "result", result: message, isError: true };
        return "ok";
      }
      const reader = new LineReader(proc.stdout);
      proc.once("exit", () => setTimeout(() => reader.end(), 1000).unref());
      const lines = reader.lines();
      for await (const line of lines) {
        const jsonEvent = parseGrokJsonLine(line);
        if (!jsonEvent) continue;
        const mapped = mapper.map(jsonEvent);
        if (jsonEvent.type === "error") {
          heldError = mapped;
          workedOnAfterError = false;
          continue;
        }
        sawProgress = true;

        // The pre-assigned session exists (and is resumable) once Grok starts streaming
        if (newSessionId && !session.grokSessionId) {
          session.grokSessionId = newSessionId;
          ep.engineSessionId = newSessionId;
          yield { type: "session_started", sessionId: newSessionId };
        }

        for (const ev of mapped) {
          if (ev.type === "session_started") {
            if (ev.sessionId === session.grokSessionId) continue;
            session.grokSessionId = ev.sessionId;
            ep.engineSessionId = ev.sessionId;
          }
          if (ev.type === "result") {
            // A /stop got there first; the turn is reported as interrupted below
            if (this.interrupted.has(session.sessionId)) continue;
            sawResult = true;
            if (heldError && !workedOnAfterError) {
              failedAtEnd = true;
              yield* heldError;
              break;
            }
          } else if (ev.type !== "session_started") {
            workedOnAfterError = true;
          }
          yield ev;
        }
        if (sawResult) break;
      }

      if (sawResult) {
        if (heldError && !failedAtEnd) {
          this.log.info({ sessionId: session.sessionId, error: errorMessage(heldError) }, "Grok carried on after an error");
        }
        // The next turn resumes the session this process is still saving, so wait for it to go, but not for ever
        if (!(await settlesWithin(exited, this.exitGraceMs))) {
          this.log.warn({ sessionId: session.sessionId }, "Grok did not exit after its turn ended, ending it");
          await terminateAll([proc]);
        }
        return "ok";
      }

      const { code, spawnError } = await exited;

      if (this.interrupted.has(session.sessionId)) {
        yield { type: "result", result: "(Interrupted)", isError: false };
        return "ok";
      }

      const errText = stderr.trim();
      if (
        resumeSessionId && !sawProgress && (code !== 0 || heldError) &&
        isGrokSessionGone(`${errText}\n${heldError ? errorMessage(heldError) : ""}`, resumeSessionId)
      ) {
        restoreMemorySeen();
        return "resume_failed";
      }

      if (heldError || spawnError || code !== 0) {
        if (!resumeSessionId && !session.grokSessionId) restoreMemorySeen();
        if (heldError) {
          yield* heldError;
          return "ok";
        }
        const detail = spawnError ? spawnError.message : errText.split("\n").slice(-3).join("\n");
        const message = describeSpawnFailure("Grok", proc, spawnError)
          ?? `Grok exited${code !== null ? ` with code ${code}` : ""}${detail ? `: ${detail}` : ""}`;
        yield { type: "error", message };
        yield { type: "result", result: message, isError: true };
      } else {
        yield { type: "result", isError: false };
      }
      return "ok";
    } finally {
      terminate(proc);
      rmSync(promptFile, { force: true });
    }
  }

  sendControl(sessionId: string, request: Record<string, unknown>): boolean {
    if (request.subtype !== "interrupt") return false;
    const ep = this.processes.get(sessionId);
    if (!ep?.busy || !ep.process || ep.process.exitCode !== null || ep.process.signalCode !== null) {
      return false;
    }
    const proc = ep.process;
    this.interrupted.add(sessionId);
    if (!proc.kill("SIGINT")) return false;
    // A Grok that does not react to the interrupt must not keep the turn running
    setTimeout(() => terminate(proc), 5000).unref();
    return true;
  }

  hasProcess(sessionId: string): boolean {
    const ep = this.processes.get(sessionId);
    return Boolean(ep?.process && ep.process.exitCode === null && ep.process.signalCode === null);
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

  /** Returns once every Grok process is gone: the caller exits next, and a kill left to a timer would never come. */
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
      this.clearIdleTimer(oldestId);
      this.processes.delete(oldestId);
    }
  }
}
