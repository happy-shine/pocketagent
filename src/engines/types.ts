import type { LineReader } from "./line-reader.js";
import type { ChildProcess } from "node:child_process";
import type { Session, EngineType } from "../sessions/types.js";
import type { MemorySnapshot } from "../memory/store.js";

export type { EngineType };

/** Another bot of this gateway on one platform. */
export interface PeerBot {
  name: string;
  channel: string;
  username: string;
  // Discord user id: a mention there is written <@id>
  userId?: string;
}

export interface BotIdentity {
  name: string;
  username: string;
  // Only bots on the platform of the chat: the others cannot be mentioned there
  peerBots?: PeerBot[];
}

export interface ModelInfo {
  id: string;
  label: string;
  description?: string;
  isDefault?: boolean;
  supportedEfforts?: EffortInfo[];
  defaultEffort?: string;
}

export interface EffortInfo {
  id: string;
  label: string;
  isDefault?: boolean;
}

export interface EngineCapabilities {
  models: ModelInfo[];
  efforts: EffortInfo[];
  supportsEffort: boolean;
  supportsCustomModel: boolean;
}

export interface EngineRuntimeConfig {
  type: EngineType;
  binary: string;
  model?: string;
  effort?: string;
  extraArgs: string[];
  maxProcesses: number;
  idleTimeoutMs: number;
  // Conversation size (tokens) to stay under by compacting or starting over; 0 or unset leaves it to the CLI
  contextLimitTokens?: number;
  workspaceDir: string;
  apiPort: number;
  agentsDir: string;
  customModels?: ModelInfo[];
  // Offer the background job skill to chat sessions
  backgroundJobs?: boolean;
  // Root of the shared long-term memory (src/memory); unset when it is turned off
  memoryDir?: string;
  // Leave the CLI's own memory feature on (it is turned off by default)
  nativeMemory?: boolean;
  codex?: {
    sandbox: "read-only" | "workspace-write" | "danger-full-access";
    approvalPolicy: "untrusted" | "on-request" | "never";
    // Keep one `codex app-server` per conversation instead of a `codex exec` per message
    appServer?: boolean;
  };
}

export type EngineEvent =
  | { type: "session_started"; sessionId: string }
  | { type: "thinking_started" }
  | { type: "tool_started"; name: string; detail?: string }
  // newBlock: this text starts a block separate from the turn's earlier text (absent for pieces of the same block)
  | { type: "text"; text: string; newBlock?: boolean }
  // The text block being written, whole so far; the block follows as a text event once it is complete
  | { type: "preview"; text: string }
  | { type: "result"; result?: string; isError?: boolean }
  | { type: "error"; message: string };

export interface EngineProcess {
  sessionId: string;
  engineType: EngineType;
  engineSessionId?: string;
  process?: ChildProcess;
  busy: boolean;
  lastActiveAt: number;
  idleTimer?: ReturnType<typeof setTimeout>;
  workspaceDir: string;
  // The shared memory as written into the workspace's instruction file when the process was set up
  promptMemory?: MemorySnapshot;
  // For CLIs that stay up between turns: their output, latest stderr and the settings they were started with
  output?: LineReader;
  stderr?: () => string;
  settings?: string;
  // Cost the process reported so far; it reports the total of all its turns
  costUsd?: number;
}

export interface EngineAdapter {
  readonly type: EngineType;
  /** Messages sent during a turn can join it: through the CLI's hooks (see steer/steer.ts) or steer(). */
  readonly supportsSteer?: boolean;
  /** Adds a message to the running turn, for a CLI that takes one at any time; false if the turn did not take it. */
  steer?(sessionId: string, text: string): Promise<boolean>;
  getCapabilities(forceRefresh?: boolean): Promise<EngineCapabilities>;
  acquire(session: Session, botId: string, botExtraArgs?: string[], identity?: BotIdentity): EngineProcess;
  sendMessage(
    session: Session,
    text: string,
    botId: string,
    botExtraArgs?: string[],
    identity?: BotIdentity,
  ): AsyncGenerator<EngineEvent>;
  forkAndAsk?(
    session: Session,
    question: string,
    botId: string,
    botExtraArgs?: string[],
  ): AsyncGenerator<EngineEvent>;
  sendControl(sessionId: string, request: Record<string, unknown>): boolean;
  sendControlAndWait?(
    sessionId: string,
    request: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<Record<string, unknown> | null>;
  /** Terminates and forgets the session's process so the next turn starts from scratch. */
  release(sessionId: string): void;
  shutdown(): Promise<void>;
  updateConfig(config: Partial<EngineRuntimeConfig>): void;
  getRunningCount(): number;
  getWorkspaceDir(sessionId: string): string | undefined;
  hasProcess(sessionId: string): boolean;
  isBusy(sessionId: string): boolean;
}
