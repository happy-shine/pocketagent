import type { ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { LineReader } from "../line-reader.js";
import { terminate } from "../process-errors.js";
import { CODEX_MAX_PROJECT_DOC_BYTES, type CodexJsonEvent } from "./parser.js";
import { codexHome } from "./rollout.js";

/**
 * `codex app-server`: a Codex process that stays up between messages, spoken to in JSON-RPC over stdio.
 *
 * Codex talks to its service over a WebSocket. A process per message (`codex exec`) opens a new one every time, and
 * where WebSockets get cut it also goes through all its reconnects every time before it falls back to HTTPS, since it
 * remembers the fallback only while it runs. One process per conversation keeps the connection, and the fallback.
 */

type Json = Record<string, unknown>;

export interface CodexNotification {
  method: string;
  params: Json;
}

const STARTUP_TIMEOUT_MS = 60_000;
const STEER_TIMEOUT_MS = 10_000;

interface WaitingSteer {
  send: () => void;
  refuse: (reason: string) => void;
}

// Only act on a resume refusal for this exact thread, never an id suggested by error text.
export function isArchivedSession(message: string, id: string): boolean {
  const match = /\b(?:session|thread) ([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}) is archived\b/i.exec(message);
  return match?.[1] === id;
}

export class CodexArchiveError extends Error {}

export class CodexAppServer {
  /** The thread this process has loaded */
  threadId?: string;
  /** Model and effort of the user's Codex configuration, for a conversation that sets none */
  defaults: { model?: string; effort?: string } = {};
  closed = false;
  /** The running turn */
  turnId?: string;

  private nextId = 1;
  private pending = new Map<number, { resolve: (result: Json) => void; reject: (err: Error) => void }>();
  private queue: CodexNotification[] = [];
  private inTurn = false;
  private wake?: () => void;
  // A turn is starting or running. True from the start, since the process is started for a turn
  private turnDue = true;
  // Messages for a turn that is still starting, oldest first
  private waitingSteers: WaitingSteer[] = [];

  constructor(readonly proc: ChildProcess, readonly settings: string) {
    const output = new LineReader(proc.stdout!);
    // A command it left running may hold the pipe open
    proc.once("exit", () => setTimeout(() => output.end(), 1000).unref());
    proc.once("error", () => output.end());
    void this.read(output);
  }

  async start(thread: { id?: string; cwd: string; approvalPolicy: string; sandbox: string; model?: string }): Promise<void> {
    const { id, ...params } = thread;
    if (!id) {
      const started = await this.request("thread/start", params, STARTUP_TIMEOUT_MS);
      this.threadId = (started.thread as Json | undefined)?.id as string | undefined;
      if (!this.threadId) throw new Error("Codex started no thread");
      return;
    }
    // A resumed thread keeps the model it last used; `codex exec` takes the configured one
    const config = await this.request("config/read", { cwd: params.cwd }, STARTUP_TIMEOUT_MS).then(
      (r) => (r.config ?? {}) as Json,
      () => ({}) as Json,
    );
    if (typeof config.model === "string") this.defaults.model = config.model;
    if (typeof config.model_reasoning_effort === "string") this.defaults.effort = config.model_reasoning_effort;
    const resume = () => this.request("thread/resume", { threadId: id, ...params, excludeTurns: true }, STARTUP_TIMEOUT_MS);
    try {
      await resume();
    } catch (err) {
      if (!(err instanceof Error) || !isArchivedSession(err.message, id)) throw err;
      // No turn has been submitted yet. Keep the same process and any queued steers.
      try {
        await this.request("thread/unarchive", { threadId: id }, STARTUP_TIMEOUT_MS);
        await resume();
      } catch (cause) {
        // Even "thread not found" here must not silently discard the archived conversation.
        throw new CodexArchiveError(cause instanceof Error ? cause.message : String(cause), { cause });
      }
    }
    this.threadId = id;
  }

  async initialize(): Promise<void> {
    await this.request(
      "initialize",
      { clientInfo: { name: "pocketagent", title: "PocketAgent", version: "0.1.0" }, capabilities: null },
      STARTUP_TIMEOUT_MS,
    );
    this.write({ method: "initialized" });
  }

  /** Runs a turn and yields what Codex reports about this thread, up to and including `turn/completed`. */
  async *turn(prompt: string, model?: string, effort?: string): AsyncGenerator<CodexNotification> {
    this.queue = [];
    this.inTurn = true;
    this.turnDue = true;
    try {
      const started = await this.request("turn/start", {
        threadId: this.threadId,
        input: [{ type: "text", text: prompt, text_elements: [] }],
        model: model ?? this.defaults.model,
        effort: effort ?? this.defaults.effort,
      });
      this.turnId = (started.turn as Json | undefined)?.id as string | undefined;
      if (this.turnId) for (const waiting of this.waitingSteers.splice(0)) waiting.send();
      while (true) {
        const next = this.queue.shift();
        if (next) {
          yield next;
          if (next.method === "turn/completed") return;
        } else if (this.closed) {
          return;
        } else {
          await new Promise<void>((resolve) => (this.wake = resolve));
        }
      }
    } finally {
      this.inTurn = false;
      this.turnDue = false;
      this.turnId = undefined;
      this.queue = [];
      this.refuseSteers("The turn is over");
    }
  }

  /** Asks Codex to end the running turn; false when it has not started yet. */
  interrupt(): boolean {
    this.refuseSteers("The turn was stopped");
    if (!this.turnId) return false;
    this.request("turn/interrupt", { threadId: this.threadId, turnId: this.turnId }).catch(() => {});
    return true;
  }

  /**
   * Adds a message to the running turn. One that comes while the turn is still starting waits up to `waitMs` for
   * it, and such messages reach Codex in the order they came. Rejects when no turn takes it.
   */
  steer(text: string, waitMs = 0): Promise<void> {
    if (this.turnId) return this.sendSteer(text);
    if (this.closed || !this.turnDue || waitMs <= 0) return Promise.reject(new Error("No turn is running"));
    return new Promise<void>((resolve, reject) => {
      const waiting: WaitingSteer = {
        send: () => {
          clearTimeout(timer);
          this.sendSteer(text).then(resolve, reject);
        },
        refuse: (reason) => {
          clearTimeout(timer);
          reject(new Error(reason));
        },
      };
      // A message that gave up must not reach a turn later: by then it has a turn of its own
      const timer = setTimeout(() => {
        this.waitingSteers = this.waitingSteers.filter((w) => w !== waiting);
        reject(new Error("The turn did not start in time"));
      }, waitMs);
      this.waitingSteers.push(waiting);
    });
  }

  private async sendSteer(text: string): Promise<void> {
    await this.request(
      "turn/steer",
      { threadId: this.threadId, expectedTurnId: this.turnId, input: [{ type: "text", text, text_elements: [] }] },
      STEER_TIMEOUT_MS,
    );
  }

  private refuseSteers(reason: string): void {
    for (const waiting of this.waitingSteers.splice(0)) waiting.refuse(reason);
  }

  stop(): void {
    this.refuseSteers("Codex was stopped");
    this.proc.stdin?.end();
    terminate(this.proc);
  }

  private request(method: string, params: Json, timeoutMs?: number): Promise<Json> {
    if (this.closed) return Promise.reject(new Error("Codex is not running"));
    const id = this.nextId++;
    return new Promise<Json>((resolve, reject) => {
      const timer = timeoutMs
        ? setTimeout(() => this.settle(id)?.reject(new Error(`Codex did not answer ${method} in time`)), timeoutMs)
        : undefined;
      this.pending.set(id, {
        resolve: (result) => { clearTimeout(timer); resolve(result); },
        reject: (err) => { clearTimeout(timer); reject(err); },
      });
      this.write({ id, method, params });
    });
  }

  private settle(id: number) {
    const waiting = this.pending.get(id);
    this.pending.delete(id);
    return waiting;
  }

  private write(message: Json): void {
    this.proc.stdin?.write(JSON.stringify(message) + "\n");
  }

  private async read(output: LineReader): Promise<void> {
    for await (const line of output.lines()) {
      let message: Json;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      if (typeof message !== "object" || message === null) continue;
      const params = (message.params ?? {}) as Json;
      if (typeof message.method !== "string") {
        const waiting = this.settle(message.id as number);
        const error = message.error as Json | undefined;
        if (error) waiting?.reject(new Error(String(error.message ?? "Codex request failed")));
        else waiting?.resolve((message.result ?? {}) as Json);
      } else if (message.id !== undefined) {
        this.write({ id: message.id, ...answerServerRequest(message.method) });
      } else if (this.inTurn && params.threadId === this.threadId) {
        // Subagents report under threads of their own
        this.queue.push({ method: message.method, params });
        this.wake?.();
      }
    }
    this.closed = true;
    for (const { reject } of this.pending.values()) reject(new Error("Codex stopped"));
    this.pending.clear();
    this.refuseSteers("Codex stopped");
    this.wake?.();
  }
}

/** Nobody sits at this Codex to approve something or fill in a form, so it is declined, as `codex exec` does. */
function answerServerRequest(method: string): Json {
  if (method === "item/commandExecution/requestApproval" || method === "item/fileChange/requestApproval") {
    return { result: { decision: "decline" } };
  }
  if (method === "execCommandApproval" || method === "applyPatchApproval") return { result: { decision: "denied" } };
  if (method === "mcpServer/elicitation/request") return { result: { action: "decline", content: null, _meta: null } };
  return { error: { code: -32601, message: "Not available in PocketAgent" } };
}

/**
 * The options of a `codex exec` command line that `codex app-server` takes too, or undefined if there is one it does
 * not know, in which case the conversation stays on `codex exec`.
 */
export function appServerExtraArgs(extraArgs: string[]): string[] | undefined {
  const args: string[] = [];
  for (let i = 0; i < extraArgs.length; i++) {
    const arg = extraArgs[i];
    if (/^(-c|--config|--enable|--disable)$/.test(arg) && i + 1 < extraArgs.length) args.push(arg, extraArgs[++i]);
    else if (/^(--config|--enable|--disable)=|^--strict-config$/.test(arg)) args.push(arg);
    else return undefined;
  }
  return args;
}

export function buildAppServerArgs(options: {
  extraArgs: string[];
  sandbox: string;
  nativeMemory?: boolean;
  writableDirs?: string[];
  autoCompactTokens?: number;
}): string[] {
  const args = ["app-server", "-c", `project_doc_max_bytes=${CODEX_MAX_PROJECT_DOC_BYTES}`];
  if (options.autoCompactTokens) args.push("-c", `model_auto_compact_token_limit=${options.autoCompactTokens}`);
  if (!options.nativeMemory) args.push("--disable", "memories");
  if (options.sandbox === "workspace-write" && options.writableDirs?.length) {
    args.push("-c", `sandbox_workspace_write.writable_roots=${JSON.stringify(options.writableDirs)}`);
  }
  return [...args, ...options.extraArgs];
}

/** Changes when the user edits the Codex configuration or signs in again, which a running process does not notice. */
export function codexConfigFingerprint(home: string = codexHome()): string {
  let config = "";
  try {
    // Codex itself adds a [projects."<dir>"] table for every new directory
    config = readFileSync(join(home, "config.toml"), "utf-8").replace(/^\[projects\.[^\n]*\n(?:(?!\[)[^\n]*(?:\n|$))*/gm, "");
  } catch {}
  let auth = 0;
  try {
    auth = statSync(join(home, "auth.json")).mtimeMs;
  } catch {}
  return createHash("sha1").update(`${config}\n${auth}`).digest("hex");
}

const ITEM_TYPES: Record<string, string> = {
  agentMessage: "agent_message",
  reasoning: "reasoning",
  commandExecution: "command_execution",
  mcpToolCall: "mcp_tool_call",
  webSearch: "web_search",
  fileChange: "file_change",
  collabAgentToolCall: "collab_tool_call",
};

/** An item notification as the event `codex exec --json` prints for it. */
export function toExecEvent({ method, params }: CodexNotification): CodexJsonEvent | null {
  if (method !== "item/started" && method !== "item/completed") return null;
  const item = params.item as Json | undefined;
  const type = ITEM_TYPES[String(item?.type)];
  if (!item || !type) return null;
  const extra: Json = {};
  if (type === "file_change" && Array.isArray(item.changes)) {
    extra.path = item.changes.map((c: Json) => c?.path).filter(Boolean).join(", ");
  }
  if (type === "collab_tool_call") extra.name = item.prompt ?? item.tool;
  return { type: method.replace("/", "."), item: { ...item, ...extra, type } };
}
