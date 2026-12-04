import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import type { Logger } from "pino";
import type { Session } from "../../sessions/types.js";
import type { BotIdentity, EngineCapabilities, EngineEvent, EngineRuntimeConfig } from "../types.js";
import { ClaudeEngineAdapter } from "../claude/adapter.js";
import { discoverMinimaxCapabilities } from "./discovery.js";
import {
  MINIMAX_DEFAULT_API_KEY_FILE,
  MINIMAX_DEFAULT_BASE_URL,
  MINIMAX_DEFAULT_MODEL,
} from "../../config/schema.js";

type MinimaxSettings = NonNullable<EngineRuntimeConfig["minimax"]>;

/** MiniMax's own models (or ones listed in customModels); anything else belongs to another engine. */
export function isMinimaxModel(model: string | undefined, customModels: { id: string }[] = []): model is string {
  if (!model) return false;
  return model.toLowerCase().startsWith("minimax") || customModels.some((m) => m.id === model);
}

/**
 * The API key: engines.minimax.apiKey when set, else the contents of apiKeyFile. The error names the file,
 * never a key.
 */
export function resolveMinimaxApiKey(settings: { apiKey?: string; apiKeyFile?: string }): string {
  const inline = settings.apiKey?.trim();
  if (inline) return inline;
  const file = (settings.apiKeyFile || MINIMAX_DEFAULT_API_KEY_FILE).replace(/^~(?=$|\/)/, homedir());
  let key = "";
  try {
    key = readFileSync(file, "utf-8").trim();
  } catch {
    throw new Error(`MiniMax API key not found: set engines.minimax.apiKey or put the key in ${file}`);
  }
  if (!key) throw new Error(`MiniMax API key file is empty: ${file}`);
  return key;
}

// Variables that would send Claude Code to Anthropic (or another provider) instead of MiniMax
const isConflictingVar = (name: string) =>
  name.startsWith("ANTHROPIC_") ||
  name.startsWith("CLAUDE_CODE_OAUTH_") ||
  name.startsWith("CLAUDE_CODE_USE_") ||
  name === "CLAUDE_CODE_SUBAGENT_MODEL";

/**
 * Environment for Claude Code against MiniMax: the inherited one without other providers' credentials and
 * endpoints, plus MiniMax's URL, key and model. The key only ever travels here, never in the arguments.
 */
export function buildMinimaxEnv(
  baseEnv: NodeJS.ProcessEnv,
  opts: { baseUrl: string; apiKey: string; model: string },
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(baseEnv)) {
    if (!isConflictingVar(name)) env[name] = value;
  }
  return {
    ...env,
    ANTHROPIC_BASE_URL: opts.baseUrl,
    ANTHROPIC_AUTH_TOKEN: opts.apiKey,
    // Claude Code's model aliases and background calls would otherwise ask for Anthropic models
    ANTHROPIC_MODEL: opts.model,
    ANTHROPIC_SMALL_FAST_MODEL: opts.model,
    ANTHROPIC_DEFAULT_SONNET_MODEL: opts.model,
    ANTHROPIC_DEFAULT_OPUS_MODEL: opts.model,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: opts.model,
    ANTHROPIC_DEFAULT_FABLE_MODEL: opts.model,
    API_TIMEOUT_MS: "3000000",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  };
}

/** Claude Code run against MiniMax's Anthropic-compatible API, with a conversation of its own. */
export class MinimaxEngineAdapter extends ClaudeEngineAdapter {
  override readonly type = "minimax" as const;

  constructor(config: EngineRuntimeConfig, log: Logger) {
    super(config, log, "minimax-engine-adapter");
  }

  override async getCapabilities(_forceRefresh?: boolean): Promise<EngineCapabilities> {
    const def = isMinimaxModel(this.config.model, this.config.customModels) ? this.config.model : undefined;
    return discoverMinimaxCapabilities(this.config.customModels, def);
  }

  protected override getEngineSessionId(session: Session): string | undefined {
    return session.minimaxSessionId;
  }

  protected override setEngineSessionId(session: Session, id: string): void {
    session.minimaxSessionId = id;
  }

  protected override resolveModel(session: Session): string {
    const custom = this.config.customModels;
    const picked = [session.engineModels?.minimax, session.model, this.config.model].find((m) => isMinimaxModel(m, custom));
    return picked ?? MINIMAX_DEFAULT_MODEL;
  }

  protected override resolveEffort(session: Session): string | undefined {
    return session.engineEfforts?.minimax ?? session.effort ?? this.config.effort;
  }

  protected override spawnEnv(model: string | undefined): NodeJS.ProcessEnv {
    const settings = this.settings();
    return buildMinimaxEnv(process.env, {
      baseUrl: settings.baseUrl || MINIMAX_DEFAULT_BASE_URL,
      apiKey: resolveMinimaxApiKey(settings),
      model: model ?? MINIMAX_DEFAULT_MODEL,
    });
  }

  override async *sendMessage(
    session: Session,
    text: string,
    botId: string,
    botExtraArgs?: string[],
    identity?: BotIdentity,
  ): AsyncGenerator<EngineEvent> {
    // A missing key is reported as a chat error instead of failing to start the process
    if (!this.hasProcess(session.sessionId)) {
      try {
        resolveMinimaxApiKey(this.settings());
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.log.error({ sessionId: session.sessionId, error: message }, "Cannot start MiniMax engine");
        yield { type: "error", message };
        return;
      }
    }
    yield* super.sendMessage(session, text, botId, botExtraArgs, identity);
  }

  private settings(): MinimaxSettings {
    return this.config.minimax ?? { baseUrl: MINIMAX_DEFAULT_BASE_URL, apiKeyFile: MINIMAX_DEFAULT_API_KEY_FILE };
  }
}
