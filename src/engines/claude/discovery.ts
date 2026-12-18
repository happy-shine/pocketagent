import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { EngineCapabilities, ModelInfo, EffortInfo } from "../types.js";

let cachedCapabilities: EngineCapabilities | null = null;
// What the cached list was made from
let cachedFor = "";
let lastFetchedAt = 0;
const CACHE_TTL_MS = 15 * 60 * 1000; // 15 minutes

const DEFAULT_CLAUDE_EFFORTS: EffortInfo[] = [
  { id: "low", label: "Low" },
  { id: "medium", label: "Medium" },
  { id: "high", label: "High" },
  { id: "xhigh", label: "Extra High" },
  { id: "max", label: "Max" },
];

// Aliases: Claude Code maps each to the newest model of its family, so their labels name no version
const CORE_CLAUDE_MODELS: ModelInfo[] = [
  {
    id: "sonnet",
    label: "Claude Sonnet (latest)",
    description: "Balanced intelligence and speed",
    defaultEffort: "high",
    supportedEfforts: DEFAULT_CLAUDE_EFFORTS.map((e) => ({ ...e, isDefault: e.id === "high" })),
  },
  {
    id: "opus",
    label: "Claude Opus (latest)",
    description: "High intelligence and deep reasoning",
    defaultEffort: "medium",
    supportedEfforts: DEFAULT_CLAUDE_EFFORTS.map((e) => ({ ...e, isDefault: e.id === "medium" })),
  },
  {
    id: "fable",
    label: "Claude Fable (latest)",
    description: "Maximum capability for hardest tasks",
    defaultEffort: "high",
    supportedEfforts: DEFAULT_CLAUDE_EFFORTS.map((e) => ({ ...e, isDefault: e.id === "high" })),
  },
  {
    id: "haiku",
    label: "Claude Haiku (latest)",
    description: "Fast and lightweight",
    defaultEffort: "medium",
    supportedEfforts: DEFAULT_CLAUDE_EFFORTS.map((e) => ({ ...e, isDefault: e.id === "medium" })),
  },
];

/**
 * The listed model a model setting stands for: the one with that id, else the alias of its family, as Claude Code
 * takes variants of an alias ("opus[1m]", "opusplan") and full ids ("claude-opus-5") that the list does not have.
 */
function findModel(models: ModelInfo[], setting: string): ModelInfo | undefined {
  const wanted = setting.toLowerCase();
  const family = wanted.replace(/^claude-/, "");
  return (
    models.find((m) => m.id.toLowerCase() === wanted) ??
    models.find((m) => CORE_CLAUDE_MODELS.some((alias) => alias.id === m.id) && family.startsWith(m.id))
  );
}

function formatClaudeModelName(id: string, customLabel?: string, description?: string): string {
  let suffix = "";
  if (id.includes("[1m]") || id.includes("1m")) {
    suffix = " (1M)";
  }
  if (customLabel) {
    let base = customLabel.startsWith("Claude") ? customLabel : `Claude ${customLabel}`;
    if (description) {
      const verMatch = description.match(/(\d+\.\d+)/);
      if (verMatch && !base.includes(verMatch[1])) {
        base += ` ${verMatch[1]}`;
      }
    }
    if (suffix && !base.includes("(1M)")) {
      base += suffix;
    }
    return base;
  }
  let clean = id.replace(/^claude-/, "");
  if (clean.includes("[1m]") || clean.includes("1m")) {
    clean = clean.replace(/\[1m\]/g, "").replace(/-?1m$/, "");
  }
  clean = clean.replace(/(\d+)-(\d+)/g, "$1.$2");
  const parts = clean.split("-").map((part) => {
    if (/^\d+(\.\d+)*$/.test(part)) return part;
    return part.charAt(0).toUpperCase() + part.slice(1);
  });
  return `Claude ${parts.join(" ")}${suffix}`;
}

/**
 * `configured` is what config.yaml sets for engines.claude: the adapter passes these to every session that chose no
 * model or effort of its own, so they are the defaults to show, ahead of Claude Code's own.
 */
export async function discoverClaudeCapabilities(
  _binary: string = "claude",
  customModels: ModelInfo[] = [],
  forceRefresh: boolean = false,
  configured: { model?: string; effort?: string } = {},
): Promise<EngineCapabilities> {
  const now = Date.now();
  const source = JSON.stringify([customModels, configured.model, configured.effort]);
  if (!forceRefresh && cachedCapabilities && cachedFor === source && now - lastFetchedAt < CACHE_TTL_MS) {
    return cachedCapabilities;
  }

  const models: ModelInfo[] = CORE_CLAUDE_MODELS.map((m) => ({ ...m }));
  const seenIds = new Set<string>(models.map((m) => m.id));

  // Mark canonical model IDs that the core aliases already represent
  seenIds.add("claude-sonnet-5");
  seenIds.add("claude-opus-5");
  seenIds.add("claude-fable-5");
  seenIds.add("claude-fable");
  seenIds.add("claude-haiku-4-5-20251001");

  // Where Claude Code keeps its files: CLAUDE_CONFIG_DIR, which then also holds .claude.json, else the home directory
  const configDir = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
  let defaultModelId = "sonnet";

  // Check user settings for default model preference
  try {
    const settingsPath = join(configDir, "settings.json");
    if (existsSync(settingsPath)) {
      const settings = JSON.parse(readFileSync(settingsPath, "utf-8"));
      if (typeof settings.model === "string" && settings.model) {
        defaultModelId = settings.model;
      }
    }
  } catch {}

  // Read ~/.claude.json for account-cached and available models
  try {
    const claudeJsonPath = join(process.env.CLAUDE_CONFIG_DIR || homedir(), ".claude.json");
    if (existsSync(claudeJsonPath)) {
      const data = JSON.parse(readFileSync(claudeJsonPath, "utf-8"));

      // 1. additionalModelOptionsCache
      if (Array.isArray(data.additionalModelOptionsCache)) {
        for (const opt of data.additionalModelOptionsCache) {
          if (opt && typeof opt.value === "string" && !seenIds.has(opt.value)) {
            seenIds.add(opt.value);
            models.push({
              id: opt.value,
              label: formatClaudeModelName(opt.value, opt.label, opt.description),
              description: opt.description,
              defaultEffort: "high",
              supportedEfforts: DEFAULT_CLAUDE_EFFORTS.map((e) => ({ ...e, isDefault: e.id === "high" })),
            });
          }
        }
      }

      // 2. clientDataCacheSlots
      if (data.clientDataCacheSlots && typeof data.clientDataCacheSlots === "object") {
        for (const slot of Object.values(data.clientDataCacheSlots)) {
          if (!slot || typeof slot !== "object") continue;
          const s = slot as { model?: unknown; data?: { cedar_lagoon?: Record<string, unknown> } };
          if (typeof s.model === "string" && s.model.startsWith("claude-") && !seenIds.has(s.model)) {
            seenIds.add(s.model);
            const defEff = s.model.includes("opus") ? "medium" : "high";
            models.push({
              id: s.model,
              label: formatClaudeModelName(s.model),
              defaultEffort: defEff,
              supportedEfforts: DEFAULT_CLAUDE_EFFORTS.map((e) => ({ ...e, isDefault: e.id === defEff })),
            });
          }
          if (s.data?.cedar_lagoon && typeof s.data.cedar_lagoon === "object") {
            for (const [k, v] of Object.entries(s.data.cedar_lagoon)) {
              if (v && k.startsWith("claude-") && !seenIds.has(k)) {
                seenIds.add(k);
                const defEff = k.includes("opus") ? "medium" : "high";
                models.push({
                  id: k,
                  label: formatClaudeModelName(k),
                  defaultEffort: defEff,
                  supportedEfforts: DEFAULT_CLAUDE_EFFORTS.map((e) => ({ ...e, isDefault: e.id === defEff })),
                });
              }
            }
          }
        }
      }

      // If orgModelDefaultCache has a default and settings didn't override it
      if (defaultModelId === "sonnet" && typeof data.orgModelDefaultCache === "string" && data.orgModelDefaultCache) {
        defaultModelId = data.orgModelDefaultCache;
      }
    }
  } catch {}

  // Include custom models configured in config.yaml
  for (const cm of customModels) {
    if (!models.some((m) => m.id === cm.id)) {
      models.unshift({ ...cm });
    }
  }

  // Set default model indicator: the model a session without one runs on
  let defaultModel = findModel(models, configured.model ?? defaultModelId);
  if (!defaultModel && configured.model) {
    // A model of no listed family (another provider's name for one, say): it is what runs, so it is listed
    const known = configured.model.startsWith("claude-");
    defaultModel = { id: configured.model, label: known ? formatClaudeModelName(configured.model) : configured.model };
    models.push(defaultModel);
  }
  defaultModel ??= models.find((m) => m.id === "sonnet");
  for (const m of models) {
    if (m === defaultModel) m.isDefault = true;
    else delete m.isDefault;
  }

  // The configured effort is passed with every model
  const effort = DEFAULT_CLAUDE_EFFORTS.find((e) => e.id === configured.effort?.toLowerCase())?.id;
  if (effort) {
    for (const m of models) {
      if (m.supportedEfforts && !m.supportedEfforts.some((e) => e.id === effort)) continue;
      m.defaultEffort = effort;
      m.supportedEfforts = m.supportedEfforts?.map((e) => ({ ...e, isDefault: e.id === effort }));
    }
  }

  cachedCapabilities = {
    models,
    efforts: DEFAULT_CLAUDE_EFFORTS,
    supportsEffort: true,
    supportsCustomModel: true,
  };
  cachedFor = source;
  lastFetchedAt = now;

  return cachedCapabilities;
}
