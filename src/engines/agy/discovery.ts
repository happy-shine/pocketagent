import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { EngineCapabilities, ModelInfo, EffortInfo } from "../types.js";

const execFileAsync = promisify(execFile);

let cachedCapabilities: EngineCapabilities | null = null;
let lastFetchedAt = 0;
const CACHE_TTL_MS = 15 * 60 * 1000; // 15 minutes

const DEFAULT_AGY_EFFORTS: EffortInfo[] = [
  { id: "low", label: "Low" },
  { id: "medium", label: "Medium" },
  { id: "high", label: "High" },
];

const TIER_LABELS: Record<string, string> = {
  none: "None", minimal: "Minimal", low: "Low", medium: "Medium", high: "High", xhigh: "XHigh", max: "Max",
};

/**
 * The reasoning tier a model id carries, as in gemini-4-argon-medium or gemini-4-hydrogen-xhigh. Such a model
 * is that tier: Antigravity exits with code 1 when --effort is passed along with it.
 */
export function agyModelTier(id: string | undefined): string | undefined {
  const parts = (id ?? "").toLowerCase().split("-").slice(1);
  return parts.reverse().find((part) => part in TIER_LABELS);
}

/** What a model listed by Antigravity can be set to: its own tier only, or any effort when its id names none. */
function agyModel(id: string, label: string): ModelInfo {
  const tier = agyModelTier(id);
  return tier
    ? { id, label, defaultEffort: tier, supportedEfforts: [{ id: tier, label: TIER_LABELS[tier] }] }
    : { id, label, defaultEffort: "medium", supportedEfforts: DEFAULT_AGY_EFFORTS };
}

export async function discoverAgyCapabilities(
  binary: string = "agy",
  customModels: ModelInfo[] = [],
  forceRefresh: boolean = false,
): Promise<EngineCapabilities> {
  const now = Date.now();
  if (!forceRefresh && cachedCapabilities && now - lastFetchedAt < CACHE_TTL_MS) {
    return cachedCapabilities;
  }

  const models: ModelInfo[] = [];

  try {
    const { stdout } = await execFileAsync(binary, ["models"], { timeout: 8000 });
    const lines = stdout.split(/[\r\n]+/);
    for (const rawLine of lines) {
      const line = rawLine.replace(/^[^\w]+/, "").trim();
      if (!line || line.startsWith("Fetching") || line.startsWith("Listing")) continue;

      // Format is typically: model-id\tModel Label or model-id  Model Label
      const parts = line.split(/\t+/);
      if (parts.length >= 2) {
        const id = parts[0].trim();
        const label = parts[1].trim();
        if (id && label) models.push(agyModel(id, label));
      } else {
        const match = line.match(/^([a-zA-Z0-9._-]+)\s{2,}(.+)$/);
        if (match) {
          const id = match[1].trim();
          const label = match[2].trim();
          models.push(agyModel(id, label));
        }
      }
    }
  } catch (err) {
    // If CLI models command fails, fall back to known models
    if (models.length === 0) {
      models.push(
        agyModel("gemini-4-argon-high", "Gemini 4 Argon (High)"),
        agyModel("gemini-4-argon-medium", "Gemini 4 Argon (Medium)"),
        agyModel("gemini-4-argon-low", "Gemini 4 Argon (Low)"),
        agyModel("gemini-3.8-flash-high", "Gemini 3.8 Flash (High)"),
        agyModel("gemini-3.8-flash-medium", "Gemini 3.8 Flash (Medium)"),
        { ...agyModel("claude-sonnet-4-6", "Claude Sonnet 4.6"), defaultEffort: "high" },
        { ...agyModel("claude-opus-4-6-thinking", "Claude Opus 4.6 (Thinking)"), defaultEffort: "high" },
      );
    }
  }

  // Merge customModels from config (giving priority or deduplicating)
  for (const cm of customModels) {
    if (!models.some((m) => m.id === cm.id)) {
      models.unshift(cm);
    }
  }

  cachedCapabilities = {
    models,
    efforts: DEFAULT_AGY_EFFORTS,
    supportsEffort: true,
    supportsCustomModel: true,
  };
  lastFetchedAt = now;
  return cachedCapabilities;
}
