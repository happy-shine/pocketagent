import { readFileSync, writeFileSync, mkdirSync, existsSync, realpathSync, renameSync, statSync, copyFileSync, chmodSync } from "node:fs";
import { createHash } from "node:crypto";
import { resolve, dirname, join } from "node:path";
import { homedir } from "node:os";
import { isScalar, isSeq, parseDocument, stringify as stringifyYaml, visit, type Document } from "yaml";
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

/**
 * YAML text as plain data. An unquoted Discord id is an integer too large for a JavaScript number and would come
 * out rounded (1234567890123456789 → 1234567890123456800), as a value or as a map key; such integers keep their
 * digits as a string.
 */
function parseYamlData(text: string): unknown {
  const doc = parseYamlDoc(text);
  if (doc.errors.length > 0) throw doc.errors[0];
  return doc.toJS();
}

/**
 * The YAML document of a config text. Integers too large for a number become strings for reading; for editing the
 * file in place they stay integers of full length, so that they are written back as they were, without quotes.
 */
function parseYamlDoc(text: string, forEditing = false): Document {
  const doc = parseDocument(text);
  visit(doc, {
    Scalar(_key, node) {
      if (typeof node.value === "number" && !Number.isSafeInteger(node.value) && typeof node.source === "string" && /^-?\d+$/.test(node.source)) {
        node.value = forEditing ? BigInt(node.source) : node.source;
      }
    },
  });
  return doc;
}

function isMapping(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function pathLabel(path: PropertyKey[]): string {
  return path.map((key, i) => (typeof key === "number" ? `[${key}]` : i === 0 ? String(key) : `.${String(key)}`)).join("");
}

/** Checks parsed config data, naming each problem by where it is ("bots[0].dmPolicy: ...") instead of dumping JSON. */
function validateConfig(raw: unknown): GatewayConfig {
  if (raw !== null && raw !== undefined && !isMapping(raw)) {
    throw new Error("The config must be a mapping of settings (key: value), not a list or a single value");
  }
  const result = configSchema.safeParse(raw);
  if (result.success) return result.data as GatewayConfig;
  const problems = result.error.issues.map((issue) => {
    const where = pathLabel(issue.path);
    return where ? `${where}: ${issue.message}` : issue.message;
  });
  throw new Error(`Invalid config:\n${problems.map((line) => `  - ${line}`).join("\n")}`);
}

// Environment variables config.yaml takes bot tokens from, so they can be kept out of the agents' environment
const tokenEnv = new Set<string>();
const TOKEN_KEYS = new Set(["token", "discordToken", "botToken"]);

export function tokenEnvNames(): ReadonlySet<string> {
  return tokenEnv;
}

function eachEnvRef(text: string, visitRef: (name: string) => void): void {
  for (const match of text.matchAll(/\$\{([^}]+)\}|PAENV__(.+?)__/g)) visitRef(match[1] ?? match[2]);
}

function recordTokenEnv(raw: unknown): void {
  const walk = (node: unknown, key?: string): void => {
    if (typeof node === "string") {
      if (key && TOKEN_KEYS.has(key)) eachEnvRef(node, (name) => tokenEnv.add(name));
    } else if (Array.isArray(node)) {
      node.forEach((item) => walk(item));
    } else if (isMapping(node)) {
      for (const [k, v] of Object.entries(node)) walk(v, k);
    }
  };
  walk(raw);
}

export function parseConfig(yamlStr: string): GatewayConfig {
  try {
    // With a word in each ${VAR}'s place: a file may be YAML only once its variables are filled in
    // (`allowFrom: [${OWNER_ID}]`), and its tokens' variables are to be known all the same
    recordTokenEnv(parseYamlData(yamlStr.replace(/\$\{([^}]+)\}/g, (_, name) => `PAENV__${name}__`)));
  } catch {
    // The same text fails below, with the error the caller gets
  }
  return validateConfig(parseYamlData(expandEnvVars(yamlStr)));
}

// Old spellings the schema folds into `engines`; they are not typos
const LEGACY_KEYS = new Set(["engine", "claude"]);

/**
 * Things in a config that load without an error but do not do what their author meant: keys the schema does not
 * know (a typo such as `followup` or `bot:` is otherwise dropped in silence and the default stays), ${VARS} that are
 * not set, and bots without a token.
 */
export function configWarnings(yamlStr: string): string[] {
  const warnings: string[] = [];
  let source: unknown;
  let raw: unknown;
  let parsed: GatewayConfig;
  try {
    source = parseYamlData(yamlStr);
    raw = parseYamlData(expandEnvVars(yamlStr));
    parsed = validateConfig(raw);
  } catch {
    return warnings;
  }

  const unknown = (given: unknown, kept: unknown, path: PropertyKey[]): void => {
    if (Array.isArray(given) && Array.isArray(kept)) {
      given.forEach((item, i) => unknown(item, kept[i], [...path, i]));
    } else if (isMapping(given) && isMapping(kept)) {
      for (const [key, value] of Object.entries(given)) {
        if (path.length === 0 && LEGACY_KEYS.has(key)) continue;
        if (!(key in kept)) warnings.push(`Unknown setting "${pathLabel([...path, key])}" is ignored (check the spelling)`);
        else unknown(value, kept[key], [...path, key]);
      }
    }
  };
  unknown(raw, parsed, []);

  const unset = new Set<string>();
  const refs = (node: unknown): void => {
    if (typeof node === "string") eachEnvRef(node, (name) => process.env[name] === undefined && unset.add(name));
    else if (Array.isArray(node)) node.forEach(refs);
    else if (isMapping(node)) Object.values(node).forEach(refs);
  };
  refs(source);
  for (const name of unset) warnings.push(`Environment variable ${name} is not set; \${${name}} is read as empty`);

  for (const bot of parsed.bots ?? []) {
    if (!bot.token && !bot.discordToken) warnings.push(`Bot "${bot.name}" has no token and cannot connect`);
  }
  return warnings;
}

/** Identifies the content of the config file, so a save can tell whether the file changed since it was read. */
export function configVersion(yamlStr: string): string {
  return createHash("sha256").update(yamlStr).digest("hex").slice(0, 16);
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
    // Without `channel`, a token of three dot-separated parts is Discord's; Telegram's is "<digits>:<secret>"
    const looksDiscord = bot.token !== undefined && /^[\w-]{18,}\.[\w-]{4,}\.[\w-]{20,}$/.test(bot.token);
    const channel: "telegram" | "discord" =
      bot.channel ?? ((bot.discordToken && !bot.token) || looksDiscord ? "discord" : "telegram");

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
    // The id names folders and shows up in logs and prompts: only ever the public part of a token, never a token
    const tgId = tgToken ? /^(\d+):/.exec(tgToken)?.[1] : undefined;
    if (tgId) {
      botId = tgId;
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
    // Unquoted ids already in the file must come out of this with all their digits
    const doc = parseYamlDoc(raw, true);
    if (doc.errors.length > 0) return false;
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
      writeConfigFile(configPath, doc.toString(YAML_TEXT));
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
    collect(parseYamlData(currentYaml));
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

function sameData(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((item, i) => sameData(item, b[i]));
  if (isMapping(a) && isMapping(b)) {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    for (const key of keys) if (!sameData(a[key], b[key])) return false;
    return true;
  }
  return false;
}

/** The names of a list's records, if each has one of its own (the bots have). */
function recordNames(list: unknown[]): string[] | undefined {
  const names = list.map((item) => (isMapping(item) && typeof item.name === "string" ? item.name : undefined));
  return names.every((name) => name !== undefined) && new Set(names).size === names.length ? (names as string[]) : undefined;
}

/**
 * Writes into the YAML document only what differs between two configs, so the rest of the file stays as written.
 * `before` is the file as read with its ${VAR}s filled in, which is the form `after` has too; `refs` puts the
 * reference back where a value has to be written out anew.
 */
function applyChanges(doc: Document, path: Array<string | number>, before: unknown, after: unknown, refs: (value: unknown) => unknown): void {
  if (sameData(before, after)) return;
  if (isMapping(before) && isMapping(after)) {
    for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
      applyChanges(doc, [...path, key], before[key], after[key], refs);
    }
    return;
  }
  const records = (list: unknown[]) => list.every(isMapping);
  if (Array.isArray(before) && Array.isArray(after) && records(before) && records(after)) {
    const was = recordNames(before);
    const now = recordNames(after);
    const seq = doc.getIn(path, true);
    // Records added, removed or put in another order: each one that stays keeps its own lines (its comments, its
    // ${TOKEN}), found by its name. Going by position would write one bot's settings over another's.
    const moved = was && now && isSeq(seq) && seq.items.length === before.length &&
      (before.length !== after.length || (was.some((name, i) => name !== now[i]) && was.every((name) => now.includes(name))));
    if (moved) {
      const nodes = new Map(was.map((name, i) => [name, seq.items[i]]));
      was.forEach((name, i) => {
        if (now.includes(name)) applyChanges(doc, [...path, i], before[i], after[now.indexOf(name)], refs);
      });
      seq.items = now.map((name, i) => nodes.get(name) ?? doc.createNode(refs(after[i])));
      return;
    }
    // The same records in the same places, one perhaps renamed
    if (before.length === after.length) {
      after.forEach((item, i) => applyChanges(doc, [...path, i], before[i], item, refs));
      return;
    }
  }
  if (after === undefined) {
    if (doc.hasIn(path)) doc.deleteIn(path);
    return;
  }
  // A plain value is changed in its place, which keeps the comment written after it
  const node = doc.getIn(path, true);
  if (isScalar(node) && (after === null || typeof after !== "object")) {
    node.value = after;
    return;
  }
  doc.setIn(path, doc.createNode(refs(after)));
}

/**
 * A config without `engines.default` where the top-level `defaultEngine` decides: reading fills the former in from
 * the latter, so a config object whose default engine was just changed still carries the old copy.
 */
function withoutDerived(config: GatewayConfig): unknown {
  // The default engine can be written in three places that the schema folds into one; what counts is the outcome
  const engine = config.defaultEngine ?? config.engine ?? config.engines?.default;
  return { ...config, defaultEngine: undefined, engine: undefined, engines: { ...config.engines, default: engine } };
}

/**
 * The dashboard sends the default engine under both of its names. Where the file has only one and the engine did
 * not change, the other is not added to it.
 */
function withoutRepeatedDefault(base: GatewayConfig, next: GatewayConfig): GatewayConfig {
  if (base.defaultEngine !== undefined || next.defaultEngine === undefined) return next;
  if (next.defaultEngine !== (base.engine ?? base.engines?.default)) return next;
  return { ...next, defaultEngine: undefined };
}

// As the file was written: lists in brackets are not padded, and long lines are not folded
const YAML_TEXT = { flowCollectionPadding: false, lineWidth: 0 } as const;

/**
 * The file's text with a config object's changes applied to it. Comments, key order, ${VAR} references and settings
 * left at their defaults stay as they are; undefined when the file cannot be edited in place (it does not parse, or
 * the result would not read back as the config that was asked for).
 */
function editConfigText(currentText: string, next: GatewayConfig): string | undefined {
  try {
    const base = validateConfig(parseYamlData(expandEnvVars(currentText)));
    const doc = parseYamlDoc(currentText, true);
    if (doc.errors.length > 0) return undefined;
    applyChanges(doc, [], base, withoutRepeatedDefault(base, next), (value) => restoreEnvRefs(value, currentText));
    const text = doc.toString(YAML_TEXT);
    return sameData(withoutDerived(validateConfig(parseYamlData(expandEnvVars(text)))), withoutDerived(next)) ? text : undefined;
  } catch {
    return undefined;
  }
}

function countBots(yamlStr: string): number {
  try {
    return resolveBots(parseConfig(yamlStr)).length;
  } catch {
    return 0;
  }
}

export interface SaveConfigOptions {
  // configVersion() of the file the edit started from; a file that changed since is not overwritten
  baseVersion?: string;
  // Allow a save that leaves no bot where there was at least one
  allowNoBots?: boolean;
}

export interface SaveConfigResult {
  ok: boolean;
  config: GatewayConfig;
  yaml: string;
  error?: string;
  // The file changed since baseVersion
  conflict?: boolean;
  code?: "no_bots";
}

export function saveConfig(configPath: string, input: GatewayConfig | string, opts: SaveConfigOptions = {}): SaveConfigResult {
  const failed = (error: string, extra: Partial<SaveConfigResult> = {}): SaveConfigResult => ({
    ok: false,
    config: {} as any,
    yaml: typeof input === "string" ? input : "",
    error,
    ...extra,
  });
  try {
    const current = existsSync(configPath) ? readFileSync(configPath, "utf-8") : "";
    if (opts.baseVersion !== undefined && opts.baseVersion !== configVersion(current)) {
      return failed("config.yaml was changed by something else since this copy was loaded. Review the current config and save again.", { conflict: true });
    }

    let validated: GatewayConfig;
    let yamlStr: string;
    if (typeof input === "string") {
      yamlStr = input;
      validated = parseConfig(yamlStr);
    } else {
      validated = validateConfig(input);
      yamlStr = editConfigText(current, validated) ?? stringifyYaml(restoreEnvRefs(input, current), { indent: 2 });
    }

    const bots = resolveBots(validated); // also refuses what only shows up there, such as two bots sharing a token
    const botsBefore = countBots(current);
    if (bots.length === 0 && botsBefore > 0 && !opts.allowNoBots) {
      return failed(`This would remove every bot (${botsBefore} configured now). Nothing was saved.`, { code: "no_bots" });
    }

    if (current.trim() && current !== yamlStr) backupConfigFile(configPath);
    writeConfigFile(configPath, yamlStr);
    return { ok: true, config: validated, yaml: yamlStr };
  } catch (err) {
    return failed(err instanceof Error ? err.message : String(err));
  }
}

/** Keeps the previous config next to the file as config.yaml.bak: a save from the dashboard replaces the file. */
function backupConfigFile(configPath: string): void {
  try {
    const target = realpathSync(configPath);
    copyFileSync(target, `${target}.bak`);
    chmodSync(`${target}.bak`, 0o600);
  } catch {
    // The save matters more than its backup
  }
}
