import type { Logger } from "pino";
import type { Session, EngineType } from "../sessions/types.js";
import { ClaudeEngineAdapter, CLAUDE_MIN_AUTO_COMPACT_WINDOW } from "./claude/adapter.js";
import { AgyEngineAdapter } from "./agy/adapter.js";
import { CodexEngineAdapter } from "./codex/adapter.js";
import { GrokEngineAdapter } from "./grok/adapter.js";
import type {
  BotIdentity,
  EngineAdapter,
  EngineCapabilities,
  EngineEvent,
  EngineRuntimeConfig,
} from "./types.js";
import type { GatewayConfig } from "../config/types.js";

export class EngineManager {
  private adapters = new Map<EngineType, EngineAdapter>();
  private log: Logger;
  private memoryRoot: string;
  private memoryEnabled = false;
  private contextLimitTokens = 0;
  private closed = false;
  // What no config change touches
  private fixed: Pick<EngineRuntimeConfig, "workspaceDir" | "agentsDir" | "apiPort">;
  // What each engine's model list was read with. The lists are cached for a while, and one read before the config
  // changed (another binary, a custom model added) must not outlive that change.
  private capabilitySources = new Map<EngineType, string>();
  private staleCapabilities = new Set<EngineType>();

  constructor(config: GatewayConfig, log: Logger, apiPort: number, dataDir: string) {
    this.log = log.child({ module: "engine-manager" });
    this.noteCapabilitySources(config);
    this.contextLimitTokens = config.engines.contextLimitTokens;
    this.memoryRoot = `${dataDir}/memory`;
    this.fixed = { workspaceDir: `${dataDir}/workspaces`, agentsDir: `${dataDir}/agents`, apiPort };

    this.adapters.set("claude", new ClaudeEngineAdapter(this.runtimeConfig(config, "claude"), this.log));
    this.adapters.set("agy", new AgyEngineAdapter(this.runtimeConfig(config, "agy"), this.log));
    this.adapters.set("codex", new CodexEngineAdapter(this.runtimeConfig(config, "codex"), this.log));
    this.adapters.set("grok", new GrokEngineAdapter(this.runtimeConfig(config, "grok"), this.log));
  }

  /** An engine's settings as its adapter takes them, when it is made and whenever the config changes. */
  private runtimeConfig(config: GatewayConfig, type: EngineType): EngineRuntimeConfig {
    const engine = config.engines[type];
    return {
      type,
      binary: engine.binary,
      model: engine.model,
      effort: engine.effort,
      extraArgs: engine.extraArgs,
      customModels: engine.customModels,
      maxProcesses: config.engines.maxProcesses,
      idleTimeoutMs: config.engines.idleTimeoutMs,
      contextLimitTokens: config.engines.contextLimitTokens,
      backgroundJobs: config.jobs.enabled,
      ...this.fixed,
      ...this.memorySettings(config),
      ...(type === "codex"
        ? {
            codex: {
              sandbox: config.engines.codex.sandbox,
              approvalPolicy: config.engines.codex.approvalPolicy,
              appServer: config.engines.codex.appServer,
            },
          }
        : {}),
    };
  }

  /**
   * Conversation size (tokens) at which the engine compacts or starts over, as its adapter applies
   * engines.contextLimitTokens; undefined when nothing is applied (the limit is 0, or the engine is Grok).
   */
  getContextLimit(engine: EngineType): number | undefined {
    const limit = this.contextLimitTokens;
    if (!limit || engine === "grok") return undefined;
    return engine === "claude" ? Math.max(limit, CLAUDE_MIN_AUTO_COMPACT_WINDOW) : limit;
  }

  /** Where the shared memory lives, or undefined when it is turned off. */
  getMemoryDir(): string | undefined {
    return this.memoryEnabled ? this.memoryRoot : undefined;
  }

  private memorySettings(config: GatewayConfig): { memoryDir?: string; nativeMemory: boolean } {
    this.memoryEnabled = config.memory?.enabled ?? true;
    return {
      memoryDir: this.memoryEnabled ? this.memoryRoot : undefined,
      nativeMemory: config.memory?.nativeEngineMemory ?? false,
    };
  }

  getAdapter(type: EngineType): EngineAdapter {
    const adapter = this.adapters.get(type);
    if (!adapter) {
      throw new Error(`Unsupported engine type: ${type}`);
    }
    return adapter;
  }

  async getCapabilities(type: EngineType, forceRefresh?: boolean): Promise<EngineCapabilities> {
    const stale = this.staleCapabilities.delete(type);
    return this.getAdapter(type).getCapabilities(forceRefresh || stale);
  }

  private noteCapabilitySources(config: GatewayConfig): void {
    for (const type of ["claude", "codex", "agy", "grok"] as const) {
      const source = JSON.stringify([config.engines[type].binary, config.engines[type].customModels]);
      const before = this.capabilitySources.get(type);
      if (before !== undefined && before !== source) this.staleCapabilities.add(type);
      this.capabilitySources.set(type, source);
    }
  }

  async *sendMessage(
    session: Session,
    text: string,
    botId: string,
    botExtraArgs?: string[],
    identity?: BotIdentity,
  ): AsyncGenerator<EngineEvent> {
    // A message queued behind a turn that the stop just ended must not start an engine nobody is left to watch
    if (this.closed) {
      yield { type: "error", message: "The gateway is stopping" };
      yield { type: "result", isError: true };
      return;
    }
    const adapter = this.getAdapter(session.activeEngine);
    yield* adapter.sendMessage(session, text, botId, botExtraArgs, identity);
  }

  sendControl(sessionId: string, activeEngine: EngineType, request: Record<string, unknown>): boolean {
    const adapter = this.adapters.get(activeEngine);
    return adapter ? adapter.sendControl(sessionId, request) : false;
  }

  release(sessionId: string, activeEngine: EngineType): void {
    this.adapters.get(activeEngine)?.release(sessionId);
  }

  /**
   * Ends what every engine still runs for a session, for when the session goes away: after a switch of engine, the
   * one used before keeps its idle process in the session's workspace.
   */
  releaseAll(sessionId: string): void {
    for (const adapter of this.adapters.values()) adapter.release(sessionId);
  }

  isBusy(sessionId: string, activeEngine: EngineType): boolean {
    const adapter = this.adapters.get(activeEngine);
    return Boolean(adapter && adapter.isBusy(sessionId));
  }

  supportsSteer(activeEngine: EngineType): boolean {
    return Boolean(this.adapters.get(activeEngine)?.supportsSteer);
  }

  /** Hands a message to the running turn; undefined for engines whose hooks fetch it from the steer mailbox. */
  steer(sessionId: string, activeEngine: EngineType, text: string): Promise<boolean> | undefined {
    return this.adapters.get(activeEngine)?.steer?.(sessionId, text);
  }

  getWorkspaceDir(sessionId: string, activeEngine: EngineType): string | undefined {
    const adapter = this.adapters.get(activeEngine);
    return adapter?.getWorkspaceDir(sessionId);
  }

  updateConfig(config: GatewayConfig): void {
    this.noteCapabilitySources(config);
    this.contextLimitTokens = config.engines.contextLimitTokens;
    for (const [type, adapter] of this.adapters) adapter.updateConfig(this.runtimeConfig(config, type));
  }

  async getAllCapabilities(forceRefresh?: boolean): Promise<Record<string, EngineCapabilities>> {
    const result: Record<string, EngineCapabilities> = {};
    for (const type of this.adapters.keys()) {
      try {
        result[type] = await this.getCapabilities(type, forceRefresh);
      } catch {
        result[type] = { models: [], efforts: [], supportsEffort: false, supportsCustomModel: false };
      }
    }
    return result;
  }

  /** True once the gateway is stopping: no engine is started any more, and what a killed turn says is not news. */
  isClosed(): boolean {
    return this.closed;
  }

  /**
   * Ends every engine process. All engines at once: the caller has a few seconds for the whole stop, and each
   * engine may use most of that waiting for a process that ignores the first signal.
   */
  async shutdown(): Promise<void> {
    this.closed = true;
    await Promise.all([...this.adapters.values()].map((adapter) => adapter.shutdown()));
  }
}
