import { z } from "zod";

export const EngineTypeSchema = z.enum(["claude", "codex", "agy", "grok"]);
export type EngineType = z.infer<typeof EngineTypeSchema>;

// Chat, user and channel ids. YAML reads an unquoted id as a number; it is still the same id.
function isTimezone(name: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: name });
    return true;
  } catch {
    return false;
  }
}

const idListSchema = z.array(z.union([z.string(), z.number().transform(String)]));

const customModelSchema = z.object({
  id: z.string(),
  label: z.string(),
  description: z.string().optional(),
});

const telegramGroupSchema = z.object({
  enabled: z.boolean().default(true),
  allowFrom: idListSchema.optional(),
  triggerWords: z.array(z.string()).optional(),
});

const telegramChannelSchema = z.object({
  botToken: z.string().min(1, "botToken is required"),
  dmPolicy: z.enum(["open", "pairing", "allowlist", "disabled"]).default("pairing"),
  groupPolicy: z.enum(["open", "pairing", "allowlist", "disabled"]).default("disabled"),
  allowFrom: idListSchema.default([]),
  groups: z.record(z.string(), telegramGroupSchema).default({}),
});

const discordGuildSchema = z.object({
  enabled: z.boolean().default(true),
  allowedChannels: idListSchema.optional(),
  allowFrom: idListSchema.optional(),
  triggerWords: z.array(z.string()).optional(),
});

const discordChannelSchema = z.object({
  botToken: z.string().min(1, "botToken is required"),
  dmPolicy: z.enum(["open", "pairing", "allowlist", "disabled"]).default("pairing"),
  guildPolicy: z.enum(["open", "pairing", "allowlist", "disabled"]).default("disabled"),
  allowFrom: idListSchema.default([]),
  guilds: z.record(z.string(), discordGuildSchema).default({}),
});

const gatewaySchema = z.object({
  port: z.number().int().positive().default(18790),
  // Host names besides localhost the dashboard may be opened under, e.g. behind a reverse proxy or Tailscale Serve
  allowedHosts: z.array(z.string()).default([]),
  proxy: z.string().url().optional(),
  dataDir: z.string().default("~/.pocketagent"),
  logLevel: z.enum(["debug", "info", "warn", "error"]).default("info"),
  logFormat: z.enum(["pretty", "json"]).default("pretty"),
});

const claudeEngineSchema = z.object({
  binary: z.string().default("claude"),
  model: z.string().optional(),
  effort: z.string().optional(),
  extraArgs: z.array(z.string()).default([]),
  customModels: z.array(customModelSchema).default([]),
});

const codexEngineSchema = z.object({
  binary: z.string().default("codex"),
  model: z.string().optional(),
  effort: z.string().optional(),
  sandbox: z.enum(["read-only", "workspace-write", "danger-full-access"]).default("danger-full-access"),
  // "untrusted" only exists for the app-server. A turn that has to run through `codex exec` fails with a message
  // saying so: exec's nearest policy would run every command unasked in an unrestricted sandbox
  approvalPolicy: z.enum(["untrusted", "on-request", "never"]).default("never"),
  // One Codex process per conversation, which keeps its connection between messages; false starts one per message
  appServer: z.boolean().default(true),
  extraArgs: z.array(z.string()).default([]),
  customModels: z.array(customModelSchema).default([]),
});

const agyEngineSchema = z.object({
  binary: z.string().default("agy"),
  model: z.string().optional(),
  effort: z.string().optional(),
  extraArgs: z.array(z.string()).default([]),
  customModels: z.array(customModelSchema).default([]),
});

const grokEngineSchema = z.object({
  binary: z.string().default("grok"),
  model: z.string().optional(),
  effort: z.string().optional(),
  extraArgs: z.array(z.string()).default([]),
  customModels: z.array(customModelSchema).default([]),
});

const enginesSchema = z.object({
  default: EngineTypeSchema.default("claude"),
  maxProcesses: z.number().int().positive().default(10),
  idleTimeoutMs: z.number().int().positive().default(600000),
  // Conversation size (tokens) each engine is kept under: Claude and Codex compact their own context near it,
  // Antigravity starts a new conversation past it. 0 leaves it to each CLI's own default.
  contextLimitTokens: z.number().int().nonnegative().default(150000),
  claude: claudeEngineSchema.default(claudeEngineSchema.parse({})),
  codex: codexEngineSchema.default(codexEngineSchema.parse({})),
  agy: agyEngineSchema.default(agyEngineSchema.parse({})),
  grok: grokEngineSchema.default(grokEngineSchema.parse({})),
});

const schedulerSchema = z.object({
  enabled: z.boolean().default(true),
  maxConcurrent: z.number().int().positive().default(2),
  defaultTimeoutMs: z.number().int().positive().default(30 * 60 * 1000),
  catchUpGraceMs: z.number().int().nonnegative().default(10 * 60 * 1000),
  minIntervalMs: z.number().int().positive().default(5 * 60 * 1000),
  maxJobsPerChat: z.number().int().positive().default(20),
  // IANA name; defaults to the system timezone. Checked here: a name the system does not know ("Asia/Beijing")
  // would only fail later, each time a task's time is shown
  timezone: z
    .string()
    .refine(isTimezone, { message: 'not a timezone name the system knows; use an IANA name such as "Asia/Shanghai"' })
    .optional(),
});

const jobsSchema = z.object({
  enabled: z.boolean().default(true),
  maxConcurrent: z.number().int().positive().default(4), // background jobs running at once, across all chats
  maxPerChat: z.number().int().positive().default(2), // running at once in one chat
  maxQueuedPerChat: z.number().int().nonnegative().default(3), // waiting for a slot in one chat
  maxPerTurn: z.number().int().positive().default(2), // jobs one agent turn may start
  defaultTimeoutMs: z.number().int().positive().default(6 * 60 * 60 * 1000),
  maxTimeoutMs: z.number().int().positive().default(24 * 60 * 60 * 1000),
  historyLimit: z.number().int().positive().default(200), // finished jobs kept, with their logs
  pollIntervalMs: z.number().int().positive().default(2000), // how often running jobs are checked
});

// Chat messages the agent sends itself through /api/send-message during a turn
const agentMessagesSchema = z.object({
  maxPerTurn: z.number().int().positive().default(12), // per session and turn; more is refused with HTTP 429
  minIntervalMs: z.number().int().nonnegative().default(800), // gap between two of them; faster calls wait
});

const memoryAutoSchema = z.object({
  enabled: z.boolean().default(true),
  engine: EngineTypeSchema.optional(), // defaults to the bot's engine
  model: z.string().optional(), // defaults to the bot's model when the engine is the bot's
  effort: z.string().optional(),
  idleSeconds: z.number().int().positive().default(120), // quiet time in a chat before its new turns are reviewed
  maxPendingTurns: z.number().int().positive().default(12), // review at once when this many turns are waiting
  timeoutMinutes: z.number().positive().default(5),
  consolidateHours: z.number().positive().default(24), // tidy a chat's memories at most this often
  consolidateMinMemories: z.number().int().positive().default(6), // and only once it has this many
});

// Memories whose metadata.aliases appear in a message are added to that turn in full
const memoryRecallSchema = z.object({
  enabled: z.boolean().default(true),
  maxPerTurn: z.number().int().positive().default(3),
  maxChars: z.number().int().positive().default(1500), // per memory
});

// Long-term memory shared by all engines (src/memory), kept under <dataDir>/memory
const memorySchema = z.object({
  enabled: z.boolean().default(true),
  // Leave the CLIs' own memory features (Claude Code auto memory, Codex memories, Grok memory) on. Off by default:
  // with the shared memory on, the agent would keep two diverging memories
  nativeEngineMemory: z.boolean().default(false),
  auto: memoryAutoSchema.default(memoryAutoSchema.parse({})),
  recall: memoryRecallSchema.default(memoryRecallSchema.parse({})),
});

const authSchema = z.object({
  defaultPolicy: z.enum(["open", "pairing", "allowlist", "disabled"]).default("pairing"),
});

const channelsSchema = z.object({
  telegram: telegramChannelSchema.optional(),
  discord: discordChannelSchema.optional(),
});

const botAuthSchema = z.object({
  dmPolicy: z.enum(["open", "pairing", "allowlist", "disabled"]).optional(),
  groupPolicy: z.enum(["open", "pairing", "allowlist", "disabled"]).optional(),
  guildPolicy: z.enum(["open", "pairing", "allowlist", "disabled"]).optional(),
  allowFrom: idListSchema.optional(),
  groups: z.record(z.string(), telegramGroupSchema).optional(),
  guilds: z.record(z.string(), discordGuildSchema).optional(),
});

const botSchema = z.object({
  name: z.string().min(1, "bot name is required"),
  channel: z.enum(["telegram", "discord"]).optional(),
  token: z.string().optional(), // Telegram or Discord Bot Token
  discordToken: z.string().optional(), // For backward compatibility
  engine: EngineTypeSchema.optional(), // Default engine for this bot
  model: z.string().optional(),
  effort: z.string().optional(),
  extraArgs: z.array(z.string()).optional(),
  dmPolicy: z.enum(["open", "pairing", "allowlist", "disabled"]).optional(),
  groupPolicy: z.enum(["open", "pairing", "allowlist", "disabled"]).optional(),
  guildPolicy: z.enum(["open", "pairing", "allowlist", "disabled"]).optional(),
  allowFrom: idListSchema.optional(),
  groups: z.record(z.string(), z.union([z.boolean(), telegramGroupSchema])).optional(),
  guilds: z.record(z.string(), z.union([z.boolean(), discordGuildSchema])).optional(),
  auth: botAuthSchema.optional(),
  soul: z.string().optional(),
  skills: z.union([z.boolean(), z.array(z.string())]).optional(),
  triggerWords: z.array(z.string()).optional(),
  // Messages sent while a turn runs: "steer" lets them join it where the engine supports that, "queue" runs them after
  followUp: z.enum(["steer", "queue"]).optional(),
  // What the agent writes before a tool call: "message" posts it right away as its own message, "final" keeps it
  // for the final reply as before
  interimText: z.enum(["message", "final"]).optional(),
  // Small line under each reply with the size of the engine's context and how full it is; on by default
  contextFooter: z.boolean().optional(),
  // Show replies while they are being written
  streamText: z.boolean().optional(),
  // Telegram: send replies with tables, foldable parts or great length as rich messages
  richMessages: z.boolean().optional(),
  // Name sessions after their first exchange
  autoTitle: z.boolean().optional(),
});

export const configSchema = z.preprocess((input) => {
  const raw = (input ?? {}) as Record<string, unknown>;
  const engines = { ...((raw.engines as Record<string, unknown> | undefined) ?? {}) };

  // Support top-level `defaultEngine` or `engine`
  const topEngine = (raw.defaultEngine ?? raw.engine) as string | undefined;
  if (topEngine && ["claude", "codex", "agy", "grok"].includes(topEngine)) {
    engines.default ??= topEngine;
  }

  // Compatibility with single `engine` or `claude` block
  const oldEngine = typeof raw.engine === "object" ? (raw.engine as Record<string, unknown>) : undefined;
  const oldClaude = raw.claude as Record<string, unknown> | undefined;

  if (oldEngine?.type && typeof oldEngine.type === "string") {
    engines.default ??= oldEngine.type;
  }
  if (oldEngine?.maxProcesses) engines.maxProcesses ??= oldEngine.maxProcesses;
  if (oldEngine?.idleTimeoutMs) engines.idleTimeoutMs ??= oldEngine.idleTimeoutMs;
  if (oldEngine?.codex) engines.codex ??= oldEngine.codex;
  if (oldEngine?.claude) engines.claude ??= oldEngine.claude;
  if (oldEngine?.agy) engines.agy ??= oldEngine.agy;
  if (oldEngine?.grok) engines.grok ??= oldEngine.grok;

  if (oldClaude) {
    engines.maxProcesses ??= oldClaude.maxProcesses;
    engines.idleTimeoutMs ??= oldClaude.idleTimeoutMs;
    const claudeObj = { ...((engines.claude as Record<string, unknown> | undefined) ?? {}) };
    if (oldClaude.binary !== undefined) claudeObj.binary ??= oldClaude.binary;
    if (oldClaude.model !== undefined) claudeObj.model ??= oldClaude.model;
    if (oldClaude.extraArgs !== undefined) claudeObj.extraArgs ??= oldClaude.extraArgs;
    engines.claude = claudeObj;
  }

  // The old `engine: { type, ... }` block has been folded into `engines` above; what is left must be an engine name
  const { engine: _oldEngineBlock, ...rest } = raw;
  return { ...(oldEngine ? rest : raw), engines };
}, z.object({
  defaultEngine: EngineTypeSchema.optional(),
  engine: EngineTypeSchema.optional(),
  gateway: gatewaySchema.default(gatewaySchema.parse({})),
  engines: enginesSchema.default(enginesSchema.parse({})),
  auth: authSchema.default(authSchema.parse({})),
  scheduler: schedulerSchema.default(schedulerSchema.parse({})),
  jobs: jobsSchema.default(jobsSchema.parse({})),
  agentMessages: agentMessagesSchema.default(agentMessagesSchema.parse({})),
  memory: memorySchema.default(memorySchema.parse({})),
  channels: channelsSchema.optional(),
  bots: z.array(botSchema).optional(),
}));

export type AppConfig = z.infer<typeof configSchema>;
export type BotConfig = z.infer<typeof botSchema>;
export type TelegramChannelConfig = z.infer<typeof telegramChannelSchema>;
export type DiscordChannelConfig = z.infer<typeof discordChannelSchema>;
export type EnginesConfig = z.infer<typeof enginesSchema>;
export type CustomModel = z.infer<typeof customModelSchema>;
export type MemoryConfig = z.infer<typeof memorySchema>;
