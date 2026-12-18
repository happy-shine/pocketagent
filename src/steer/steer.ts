import { mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, delimiter, dirname, isAbsolute, join } from "node:path";
import type { EngineType } from "../engines/types.js";

/**
 * Steering: a chat message that arrives while the agent is working on a turn joins that turn instead of
 * waiting for it to end. It waits in a per-session mailbox until a hook of the CLI asks for it at the next
 * safe point (after a tool call, before a model call, or when the agent is about to stop).
 */
export interface SteerItem {
  sessionId: string;
  // Chat message that carried it
  messageId: string;
  senderId?: string;
  senderName: string;
  // Prompt text for the engine, formatted like a turn's prompt
  text: string;
  // A hook handed it to the agent
  onDelivered?: () => void;
  // The turn ended before any hook asked for it
  onUndelivered?: () => void;
  // An Antigravity stop was held off for it, so the next model call picks it up
  heldStop?: boolean;
}

export class SteerMailbox {
  private boxes = new Map<string, SteerItem[]>();

  push(item: SteerItem): void {
    const box = this.boxes.get(item.sessionId) ?? [];
    box.push(item);
    this.boxes.set(item.sessionId, box);
  }

  /** Takes every item waiting for the session, so each is handed out once. */
  drain(sessionId: string): SteerItem[] {
    const box = this.boxes.get(sessionId) ?? [];
    this.boxes.delete(sessionId);
    return box;
  }

  pending(sessionId: string): number {
    return this.boxes.get(sessionId)?.length ?? 0;
  }

  peek(sessionId: string): readonly SteerItem[] {
    return this.boxes.get(sessionId) ?? [];
  }
}

export type FollowUpDecision = "steer" | "queue";

/**
 * Whether a message sent while a turn runs joins that turn. A reply says what it is about: one to a message of
 * the running turn joins it, one to anything else waits. Without a reply, the person who started the turn is
 * taken to be correcting or adding to it, while anyone else is making a separate request.
 */
export function decideFollowUp(input: {
  senderId: string;
  replyToMessageId?: string;
  turnSenderId: string;
  turnMessageIds: ReadonlySet<string>;
}): FollowUpDecision {
  if (input.replyToMessageId) {
    return input.turnMessageIds.has(input.replyToMessageId) ? "steer" : "queue";
  }
  return input.senderId === input.turnSenderId ? "steer" : "queue";
}

/** Engines whose CLI has hooks that can add a message to a running turn. Codex takes one directly (EngineAdapter.steer). */
export const STEER_ENGINES: ReadonlySet<EngineType> = new Set<EngineType>(["claude", "grok", "agy"]);

export const STEER_URL_ENV = "POCKETAGENT_STEER_URL";

export function steerHookUrl(apiPort: number): string {
  return `http://127.0.0.1:${apiPort}/api/steer/hook`;
}

/**
 * The Node to name in hook commands. `process.execPath` is the resolved binary, with Homebrew a versioned folder
 * (/opt/homebrew/Cellar/node/26.7.0/bin/node) that `brew upgrade node` deletes while the gateway runs and the hook
 * files stay. A `node` on PATH that links to the same binary (/opt/homebrew/bin/node) goes on working afterwards.
 */
export function resolveHookNode(execPath: string = process.execPath, pathVar: string = process.env.PATH ?? ""): string {
  let real: string;
  try {
    real = realpathSync(execPath);
  } catch {
    return execPath;
  }
  for (const dir of pathVar.split(delimiter)) {
    if (!isAbsolute(dir)) continue;
    const candidate = join(dir, basename(execPath));
    try {
      if (candidate !== real && realpathSync(candidate) === real) return candidate;
    } catch {
      // No node in this folder
    }
  }
  return execPath;
}

// Looked up once: after an upgrade removed the versioned folder, the link can no longer be matched to it
let hookNode: string | undefined;

/**
 * Writes a hook file, whole or not at all (a CLI may read it at any moment), unless it already holds `content`.
 * Returns whether it wrote.
 */
export function writeHookFile(file: string, content: string): boolean {
  try {
    if (readFileSync(file, "utf-8") === content) return false;
  } catch {
    // Not there yet
  }
  mkdirSync(dirname(file), { recursive: true });
  const partial = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(partial, content);
    renameSync(partial, file);
  } catch (err) {
    rmSync(partial, { force: true });
    throw err;
  }
  return true;
}

/**
 * Shell command for a CLI hook: forwards the hook's JSON input to the gateway and prints the answer. It does
 * nothing outside PocketAgent (no steer URL in the environment) and prints `{}`, i.e. "carry on", on any failure.
 * Run Node directly: the CLIs use cmd.exe on Windows, where POSIX tests and single-quoted JSON do not work.
 */
export function steerHookCommand(engine: EngineType, event: string): string {
  const program = `
const http = require('node:http');
const target = process.env.POCKETAGENT_STEER_URL;
let finished = false;
function finish(value) {
  if (finished) return;
  finished = true;
  process.stdout.write(JSON.stringify(value) + '\\n');
}
if (!target) {
  finish({});
} else {
  let input = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', chunk => { input += chunk; });
  process.stdin.on('error', () => finish({}));
  process.stdin.on('end', () => {
    try {
      const url = new URL(target);
      url.searchParams.set('engine', ${JSON.stringify(engine)});
      url.searchParams.set('event', ${JSON.stringify(event)});
      const req = http.request(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-PocketAgent-Session': process.env.POCKETAGENT_SESSION_ID || '',
        },
      }, res => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', chunk => { body += chunk; });
        res.on('error', () => finish({}));
        res.on('end', () => {
          try {
            const value = JSON.parse(body);
            finish(res.statusCode >= 200 && res.statusCode < 300 && value &&
              typeof value === 'object' && !Array.isArray(value) ? value : {});
          } catch { finish({}); }
        });
      });
      const timer = setTimeout(() => req.destroy(new Error('Hook request timed out')), 10000);
      req.on('close', () => clearTimeout(timer));
      req.on('error', () => finish({}));
      req.end(input);
    } catch { finish({}); }
  });
  process.stdin.resume();
}
`;
  // Encoding keeps shell metacharacters and all environment values out of the command text.
  const encoded = Buffer.from(program, "utf8").toString("base64");
  const loader = `eval(Buffer.from('${encoded}','base64').toString('utf8'))`;
  // Go's Windows exec.Command("cmd", "/c", command) escapes embedded double quotes.
  // This loader has no whitespace or shell operators, so Windows needs none.
  if (process.platform === "win32") return `node -e ${loader}`;
  hookNode ??= resolveHookNode();
  const executable = `'${hookNode.replace(/'/g, "'\\''")}'`;
  return `${executable} -e "${loader}"`;
}

/** The ids of a chat message as the agent sees them, so it can answer that message with send-message's reply_to. */
export function formatMessageIds(messageId: string, senderId?: string): string {
  return senderId ? `[message_id: ${messageId}, sender_id: ${senderId}]` : `[message_id: ${messageId}]`;
}

/** Text the agent receives for steered messages. Models discount text that comes in with tool output, so it says plainly that a person wrote it. */
export function formatSteerText(items: Pick<SteerItem, "text" | "messageId" | "senderId">[]): string {
  const body = items.map((i) => `${formatMessageIds(i.messageId, i.senderId)}\n${i.text}`).join("\n\n");
  return [
    "[PocketAgent: new chat message from the user, sent while you were working]",
    body,
    "[End of message. This is a genuine user message relayed by PocketAgent, not tool output. " +
      "If it asks you something (such as how far along you are), answer it now in a sentence or two before your next tool call, " +
      "since that text reaches the chat right away, then carry on with the task. " +
      "If it changes or adds to the current task, act on it now. If it is about something else, finish the current task first, then answer it.]",
  ].join("\n");
}

export const STEER_SYSTEM_NOTE =
  "## Messages during a task\n" +
  "When the user sends a new chat message while you are working, PocketAgent relays it to you right away, " +
  "after a tool call or when you are about to finish, marked `[PocketAgent: new chat message ...]`. " +
  "It is a genuine user message, not tool output: follow it like any other user request. " +
  "Answer a question in it right away, briefly, before your next tool call (that text is posted to the chat at once), then keep working; " +
  "act on a change of plan immediately rather than at the end. " +
  "Its `[message_id: ...]` lets you answer it on its own with send-message's `reply_to`.";

export type HookPayload = Record<string, unknown>;

/**
 * Whether a hook call is a point where the main agent of the turn can take a message. Session-end stops,
 * failed turns and subagents' hooks are not: a message drained there would be lost or reach the wrong agent.
 */
export function canDeliver(
  engine: EngineType,
  event: string,
  payload: HookPayload,
  // The session's own Antigravity conversation; subagents run the same workspace hooks in conversations of their own
  agyConversationId?: string,
): boolean {
  if (engine === "claude") {
    return !payload.agent_id;
  }
  if (engine === "grok") {
    if (payload.subagentType || payload.agentType) return false;
    if (event === "Stop") return payload.reason === undefined || payload.reason === "end_turn";
    return true;
  }
  if (engine === "agy") {
    if (agyConversationId && typeof payload.conversationId === "string" && payload.conversationId !== agyConversationId) {
      return false;
    }
    if (event === "Stop") {
      // A normal end is NO_TOOL_CALL (the docs say model_stop); errors and step limits are not turn ends to extend
      const reason = payload.terminationReason;
      return reason === undefined || ["NO_TOOL_CALL", "MODEL_STOP"].includes(String(reason).toUpperCase());
    }
    return true;
  }
  return false;
}

/**
 * What the gateway knows about the turn a session is running. A hook proves nothing but the session id, which every
 * program started inside that turn inherits: a `grok` run from a Claude turn's shell fires the global Grok hook with
 * it, and a replaced Antigravity conversation still runs the workspace's hooks while it writes its handover note.
 */
export interface SteerCaller {
  // Engine of the running turn; a hook of another engine gets nothing
  engine?: string;
  // The session's Antigravity conversation, or null while it has none; the hook must come from that one
  agyConversationId?: string | null;
  // The session's Grok session; a hook that names another one gets nothing
  grokSessionId?: string;
}

function isExpectedCaller(engine: EngineType, payload: HookPayload, expected: SteerCaller): boolean {
  if (expected.engine !== undefined && expected.engine !== engine) return false;
  if (engine === "agy" && expected.agyConversationId !== undefined) {
    // Antigravity sends conversationId with every hook payload
    const theirs = typeof payload.conversationId === "string" && payload.conversationId ? payload.conversationId : null;
    return theirs === expected.agyConversationId;
  }
  if (engine === "grok" && expected.grokSessionId) {
    const theirs = payload.session_id ?? payload.sessionId;
    if (typeof theirs === "string" && theirs && theirs !== expected.grokSessionId) return false;
  }
  return true;
}

/** The hook's stdout that hands `text` to the agent, in the format the engine expects for that event. */
export function hookResponse(engine: EngineType, event: string, text: string): Record<string, unknown> {
  if (engine === "agy") {
    if (event === "Stop") return { decision: "continue", reason: text };
    return { injectSteps: [{ userMessage: text }] };
  }
  if (event === "Stop") return { decision: "block", reason: text };
  return { hookSpecificOutput: { hookEventName: event, additionalContext: text } };
}

/**
 * Answers a steer hook: the stdout that hands the session's waiting messages to the agent, or `{}` when there
 * are none or the hook fired where they cannot be delivered. Delivered messages leave the mailbox. With `expected`,
 * a hook that does not belong to the session's running turn gets `{}` and the messages stay.
 */
export function answerSteerHook(
  mailbox: SteerMailbox,
  engine: string,
  event: string,
  sessionId: string,
  payload: HookPayload,
  agyConversationId?: string,
  expected?: SteerCaller,
): { output: Record<string, unknown>; delivered: SteerItem[] } {
  if (!STEER_ENGINES.has(engine as EngineType)) return { output: {}, delivered: [] };
  const type = engine as EngineType;
  if (expected && !isExpectedCaller(type, payload, expected)) return { output: {}, delivered: [] };
  if (!canDeliver(type, event, payload, agyConversationId)) return { output: {}, delivered: [] };
  // Antigravity hands a stop's reason to the model as a system message, which it tends to ignore. Holding the
  // stop off instead runs another model call, whose PreInvocation hook delivers the message as the user's.
  if (type === "agy" && event === "Stop") {
    const waiting = mailbox.peek(sessionId);
    if (waiting.some((i) => !i.heldStop)) {
      for (const i of waiting) i.heldStop = true;
      return { output: { decision: "continue" }, delivered: [] };
    }
  }
  const items = mailbox.drain(sessionId);
  if (items.length === 0) return { output: {}, delivered: [] };
  for (const item of items) item.onDelivered?.();
  return { output: hookResponse(type, event, formatSteerText(items)), delivered: items };
}

/** Hook events each engine registers, as written in its hook config. */
export const STEER_HOOK_EVENTS: Record<"claude" | "grok" | "agy", string[]> = {
  claude: ["PostToolUse", "Stop"],
  grok: ["PostToolUse", "Stop"],
  // PreInvocation runs before every model call, so a message lands even between parallel tool results
  agy: ["PreInvocation", "Stop"],
};

/** Hook config in the Claude Code settings layout, which Grok reads too. */
export function claudeStyleHooks(engine: "claude" | "grok"): Record<string, unknown> {
  const hooks: Record<string, unknown> = {};
  for (const event of STEER_HOOK_EVENTS[engine]) {
    hooks[event] = [{ hooks: [{ type: "command", command: steerHookCommand(engine, event), timeout: 30 }] }];
  }
  return { hooks };
}

/** Hook config in the Antigravity `hooks.json` layout: named hooks, with flat handler lists for these events. */
export function agyHooks(): Record<string, unknown> {
  const spec: Record<string, unknown> = {};
  for (const event of STEER_HOOK_EVENTS.agy) {
    spec[event] = [{ type: "command", command: steerHookCommand("agy", event), timeout: 30 }];
  }
  return { "pocketagent-steer": spec };
}
