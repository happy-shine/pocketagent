import { readFileSync, writeFileSync, mkdirSync, existsSync, realpathSync, renameSync, statSync } from "node:fs";
import { resolve, dirname, join } from "node:path";
import { homedir } from "node:os";
import { parse as parseYaml, parseDocument, stringify as stringifyYaml } from "yaml";
import { configSchema } from "./schema.js";
import type { GatewayConfig, ResolvedBotConfig, BotConfig } from "./types.js";

const DEFAULT_CONFIG = `# PocketAgent Configuration
# Bridges Telegram & Discord to Claude Code, Codex, Antigravity (agy), and Grok

defaultEngine: "claude" # claude | codex | agy | grok (switchable dynamically via /engine)

bots:
  - name: "my-pocket-bot"
    channel: telegram # telegram | discord
    token: "\${TELEGRAM_BOT_TOKEN}" # From @BotFather
    # allowFrom:
    #   - "1465542100"
    # groups:
    #   "-1003981923249": true
`;

export function expandEnvVars(input: string): string {
  return input.replace(/\$\{([^}]+)\}/g, (_, name) => process.env[name] ?? "");
}

export function parseConfig(yamlStr: string): GatewayConfig {
  const expanded = expandEnvVars(yamlStr);
  const raw = parseYaml(expanded);
  return configSchema.parse(raw) as GatewayConfig;
}

/** Where the config is read from unless a path is given. It stays there even if gateway.dataDir points elsewhere. */
export function defaultConfigPath(): string {
  return resolve(process.env.POCKETAGENT_HOME ?? join(homedir(), ".pocketagent"), "config.yaml");
}

/**
 * Replaces the config file in one step, so a reader (the gateway's watcher, another `pa` command) never sees half of
 * it. A symlinked config stays a symlink. The file holds bot tokens: a new one is readable by its owner only.
 */
export function writeConfigFile(configPath: string, text: string): void {
  let target = configPath;
  let mode = 0o600;
  if (existsSync(configPath)) {
    target = realpathSync(configPath);
    mode = statSync(target).mode & 0o777;
  } else {
    mkdirSync(dirname(configPath), { recursive: true });
  }
  const tmp = `${target}.${process.pid}.tmp`;
  writeFileSync(tmp, text, { encoding: "utf-8", mode });
  renameSync(tmp, target);
}

export function loadConfig(configPath?: string): GatewayConfig {
  const resolvedPath = configPath ?? defaultConfigPath();

  if (!existsSync(resolvedPath)) {
    writeConfigFile(resolvedPath, DEFAULT_CONFIG);
    console.log(`Created default config at ${resolvedPath}`);
    console.log(`Edit it to add your bot token under bots[], then run: pocketagent start`);
  }

  const content = readFileSync(resolvedPath, "utf-8");
  return parseConfig(content);
}

export function resolveDataDir(config: GatewayConfig): string {
  const dir = config.gateway.dataDir.replace(/^~/, homedir());
  return resolve(dir);
}

export function resolveBots(config: GatewayConfig): ResolvedBotConfig[] {
  const defaultPolicy = config.auth.defaultPolicy;
  const defaultEngine = config.defaultEngine ?? config.engine ?? config.engines.default ?? "claude";

  let rawBots: BotConfig[];

  if (config.bots && config.bots.length > 0) {
    rawBots = config.bots;
  } else if (config.channels?.telegram) {
    const tg = config.channels.telegram;
    rawBots = [
      {
        name: "telegram",
        channel: "telegram",
        token: tg.botToken,
        dmPolicy: tg.dmPolicy,
        groupPolicy: tg.groupPolicy,
        allowFrom: tg.allowFrom,
        groups: tg.groups,
      },
    ];
  } else {
    return [];
  }

  const seenTokens = new Set<string>();
  for (const bot of rawBots) {
    const token = bot.token ?? bot.discordToken;
    if (token) {
      if (seenTokens.has(token)) {
        throw new Error(`Duplicate bot token found for bot "${bot.name}"`);
      }
      seenTokens.add(token);
    }
  }

  return rawBots.map((bot) => {
    const channel: "telegram" | "discord" =
      bot.channel ?? (bot.discordToken && !bot.token ? "discord" : "telegram");

    let tgToken: string | undefined = undefined;
    let dcToken: string | undefined = undefined;

    if (channel === "discord") {
      dcToken = bot.token ?? bot.discordToken;
    } else {
      tgToken = bot.token;
      dcToken = bot.discordToken;
    }

    const engine = bot.engine ?? defaultEngine;
    let botId = bot.name;
    if (tgToken) {
      botId = tgToken.split(":")[0];
    } else if (dcToken) {
      try {
        const decoded = Buffer.from(dcToken.split(".")[0], "base64").toString("utf-8");
        if (/^\d+$/.test(decoded)) {
          botId = decoded;
        }
      } catch {}
    }

    const dmPolicy = (bot.dmPolicy ?? bot.auth?.dmPolicy ?? defaultPolicy) as "open" | "pairing" | "allowlist" | "disabled";
    // A Discord channel is checked like a group, so guildPolicy has to count there too
    const guildPolicyAsGroup = channel === "discord" ? bot.guildPolicy ?? bot.auth?.guildPolicy : undefined;
    const groupPolicy = (bot.groupPolicy ?? bot.auth?.groupPolicy ?? guildPolicyAsGroup ?? defaultPolicy) as "open" | "pairing" | "allowlist" | "disabled";
    const guildPolicy = (bot.guildPolicy ?? bot.auth?.guildPolicy ?? defaultPolicy) as "open" | "pairing" | "allowlist" | "disabled";

    const allowFrom = bot.allowFrom ?? bot.auth?.allowFrom ?? [];

    const rawGroups = (bot.groups ?? bot.auth?.groups ?? {}) as Record<
      string,
      boolean | { enabled?: boolean; allowFrom?: string[]; triggerWords?: string[] } | undefined
    >;
    const groups: Record<string, { enabled: boolean; allowFrom?: string[]; triggerWords?: string[] }> = {};
    for (const [gid, gval] of Object.entries(rawGroups)) {
      if (typeof gval === "boolean") {
        groups[gid] = { enabled: gval };
      } else if (gval && typeof gval === "object") {
        groups[gid] = {
          enabled: gval.enabled ?? true,
          allowFrom: gval.allowFrom,
          triggerWords: gval.triggerWords,
        };
      }
    }

    const rawGuilds = (bot.guilds ?? bot.auth?.guilds ?? {}) as Record<
      string,
      boolean | { enabled?: boolean; allowedChannels?: string[]; allowFrom?: string[]; triggerWords?: string[] } | undefined
    >;
    const guilds: Record<
      string,
      { enabled: boolean; allowedChannels?: string[]; allowFrom?: string[]; triggerWords?: string[] }
    > = {};
    for (const [gid, gval] of Object.entries(rawGuilds)) {
      if (typeof gval === "boolean") {
        guilds[gid] = { enabled: gval };
      } else if (gval && typeof gval === "object") {
        guilds[gid] = {
          enabled: gval.enabled ?? true,
          allowedChannels: gval.allowedChannels,
          allowFrom: gval.allowFrom,
          triggerWords: gval.triggerWords,
        };
      }
    }

    const defaultModel = config.engines[engine]?.model;
    const defaultEffort = config.engines[engine]?.effort;

    return {
      name: bot.name,
      channel,
      token: tgToken,
      discordToken: dcToken,
      botId,
      engine,
      model: bot.model ?? defaultModel,
      effort: bot.effort ?? defaultEffort,
      // Only the bot's own: each engine's adapter adds its engines.<name>.extraArgs itself
      extraArgs: bot.extraArgs ?? [],
      dmPolicy,
      groupPolicy,
      guildPolicy,
      allowFrom,
      triggerWords: bot.triggerWords,
      groups,
      guilds,
      soul: bot.soul,
      skills: bot.skills,
      followUp: bot.followUp ?? "steer",
      interimText: bot.interimText ?? "message",
      contextFooter: bot.contextFooter ?? true,
      streamText: bot.streamText ?? true,
      richMessages: bot.richMessages ?? true,
      autoTitle: bot.autoTitle ?? true,
    };
  });
}

export function syncPairingToConfig(
  configPath: string,
  botName: string,
  senderId: string,
  chatId?: string,
): boolean {
  if (!existsSync(configPath)) return false;
  try {
    const raw = readFileSync(configPath, "utf-8");
    const doc = parseDocument(raw);
    const bots = doc.get("bots");
    if (!bots || typeof (bots as any).items === "undefined") return false;

    let modified = false;
    for (const b of (bots as any).items) {
      if (b?.get?.("name") === botName) {
        // Update allowFrom
        const allowNode = b.get("allowFrom");
        if (!allowNode) {
          b.set("allowFrom", doc.createNode([String(senderId)]));
          modified = true;
        } else {
          const items: string[] = allowNode.toJSON?.() ?? [];
          if (!items.map(String).includes(String(senderId))) {
            allowNode.add(doc.createNode(String(senderId)));
            modified = true;
          }
        }

        // Update groups if channel / group
        if (chatId && chatId !== senderId) {
          const groupsNode = b.get("groups");
          if (!groupsNode) {
            b.set("groups", doc.createNode({ [String(chatId)]: true }));
            modified = true;
          } else {
            const groupMap = groupsNode.toJSON?.() ?? {};
            if (!groupMap[String(chatId)]) {
              groupsNode.set(doc.createNode(String(chatId)), true);
              modified = true;
            }
          }
        }
        break;
      }
    }

    if (modified) {
      writeConfigFile(configPath, doc.toString());
      return true;
    }
  } catch {
    // Non-fatal if config rewrite fails
  }
  return false;
}

/**
 * The config the dashboard sends back has ${VAR} references already expanded. Puts the references from the current
 * file back wherever a value is unchanged, so secrets kept in the environment do not end up in config.yaml.
 */
function restoreEnvRefs(value: unknown, currentYaml: string): unknown {
  const refs = new Map<string, string>();
  const collect = (node: unknown): void => {
    if (typeof node === "string") {
      const expanded = expandEnvVars(node);
      if (expanded !== node && expanded) refs.set(expanded, node);
    } else if (node && typeof node === "object") {
      Object.values(node).forEach(collect);
    }
  };
  try {
    collect(parseYaml(currentYaml));
  } catch {}
  if (refs.size === 0) return value;
  const restore = (node: unknown): unknown => {
    if (typeof node === "string") return refs.get(node) ?? node;
    if (Array.isArray(node)) return node.map(restore);
    if (node && typeof node === "object") return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, restore(v)]));
    return node;
  };
  return restore(value);
}

export function saveConfig(
  configPath: string,
  input: GatewayConfig | string,
): { ok: boolean; config: GatewayConfig; yaml: string; error?: string } {
  try {
    let rawObj: any;
    let yamlStr: string;

    if (typeof input === "string") {
      yamlStr = input;
      const expanded = expandEnvVars(yamlStr);
      rawObj = parseYaml(expanded);
    } else {
      rawObj = input;
      const current = existsSync(configPath) ? readFileSync(configPath, "utf-8") : "";
      yamlStr = stringifyYaml(restoreEnvRefs(rawObj, current), { indent: 2 });
    }

    const validated = configSchema.parse(rawObj) as GatewayConfig;
    resolveBots(validated); // also refuses what only shows up there, such as two bots sharing a token
    writeConfigFile(configPath, yamlStr);
    return { ok: true, config: validated, yaml: yamlStr };
  } catch (err) {
    return {
      ok: false,
      config: {} as any,
      yaml: typeof input === "string" ? input : "",
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
