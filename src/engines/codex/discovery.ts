import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { EngineCapabilities, ModelInfo, EffortInfo } from "../types.js";

const execFileAsync = promisify(execFile);

let cachedCapabilities: EngineCapabilities | null = null;
let lastFetchedAt = 0;
let cachedStamp = "";
let cacheTtlMs = 0;
// The lookup under way, shared by everyone who asks meanwhile
let pending: Promise<EngineCapabilities> | null = null;
const CACHE_TTL_MS = 15 * 60 * 1000; // 15 minutes
// The built-in list stands in after a failed lookup, which is tried again soon
const FAILURE_TTL_MS = 30 * 1000;
// The catalog Codex ships with is about 1 MB already, the default limit of execFile
const MODELS_MAX_BUFFER = 8 * 1024 * 1024;

function modelsCachePath(): string {
  const codexHome = process.env.CODEX_HOME || join(process.env.HOME || "", ".codex");
  return join(codexHome, "models_cache.json");
}

/**
 * Changes whenever Codex rewrites its model cache, as it does after a login or an update, so the list is read
 * again then instead of serving the old one for up to CACHE_TTL_MS.
 */
function modelsCacheStamp(): string {
  try {
    const st = statSync(modelsCachePath());
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return "";
  }
}

interface RawCodexModel {
  slug: string;
  display_name?: string;
  description?: string;
  default_reasoning_level?: string;
  supported_reasoning_levels?: Array<{
    effort: string;
    description?: string;
  }>;
  /** "list" for models the CLI's picker shows, "hide" for internal ones such as codex-auto-review */
  visibility?: string;
  /** Order in the CLI's picker, lowest first */
  priority?: number;
}

/** The models the Codex CLI itself offers, in its own order. */
export function listedCodexModels(raw: RawCodexModel[]): RawCodexModel[] {
  return raw
    .filter((m) => m && typeof m.slug === "string" && m.slug && m.visibility !== "hide")
    .map((m, i) => ({ m, i }))
    .sort((a, b) => (a.m.priority ?? Infinity) - (b.m.priority ?? Infinity) || a.i - b.i)
    .map(({ m }) => m);
}

const FALLBACK_EFFORTS = ["low", "medium", "high", "xhigh", "max", "ultra"];

/** Offered when the CLI's own list cannot be read; the first is the default model. */
const FALLBACK_CODEX_MODELS: Array<{ id: string; label: string; defaultEffort: string; efforts: string[] }> = [
  { id: "gpt-6-astra", label: "GPT-6-Astra", defaultEffort: "medium", efforts: FALLBACK_EFFORTS },
  { id: "gpt-5.6-sol", label: "GPT-5.6-Sol", defaultEffort: "low", efforts: FALLBACK_EFFORTS },
  { id: "gpt-5.6-terra", label: "GPT-5.6-Terra", defaultEffort: "medium", efforts: FALLBACK_EFFORTS },
  { id: "gpt-5.6-luna", label: "GPT-5.6-Luna", defaultEffort: "medium", efforts: FALLBACK_EFFORTS.slice(0, 5) },
  { id: "gpt-5.5", label: "GPT-5.5", defaultEffort: "medium", efforts: FALLBACK_EFFORTS.slice(0, 4) },
  { id: "gpt-5.3-codex-spark", label: "GPT-5.3-Codex-Spark", defaultEffort: "high", efforts: FALLBACK_EFFORTS.slice(0, 4) },
];

const EFFORT_LABEL_MAP: Record<string, string> = {
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
  max: "Max",
  ultra: "Ultra",
};

export async function discoverCodexCapabilities(
  binary: string = "codex",
  customModels: ModelInfo[] = [],
  forceRefresh: boolean = false,
): Promise<EngineCapabilities> {
  if (!forceRefresh && cachedCapabilities && Date.now() - lastFetchedAt < cacheTtlMs && modelsCacheStamp() === cachedStamp) {
    return cachedCapabilities;
  }
  pending ??= readCodexCapabilities(binary, customModels).finally(() => {
    pending = null;
  });
  return pending;
}

async function readCodexCapabilities(binary: string, customModels: ModelInfo[]): Promise<EngineCapabilities> {
  const now = Date.now();
  const stamp = modelsCacheStamp();
  let rawModels: RawCodexModel[] = [];

  // 1. Try running `codex debug models`
  try {
    const { stdout } = await execFileAsync(binary, ["debug", "models"], { timeout: 6000, maxBuffer: MODELS_MAX_BUFFER });
    const data = JSON.parse(stdout);
    if (Array.isArray(data.models)) {
      rawModels = data.models;
    }
  } catch {
    // 2. Try reading from ~/.codex/models_cache.json
    try {
      const cachePath = modelsCachePath();
      if (existsSync(cachePath)) {
        const fileData = JSON.parse(readFileSync(cachePath, "utf-8"));
        if (Array.isArray(fileData.models)) {
          rawModels = fileData.models;
        }
      }
    } catch {}
  }

  rawModels = listedCodexModels(rawModels);

  const models: ModelInfo[] = [];
  const effortSet = new Set<string>();

  if (rawModels.length > 0) {
    for (let i = 0; i < rawModels.length; i++) {
      const m = rawModels[i];
      if (m.slug) {
        const modelEfforts: EffortInfo[] = (m.supported_reasoning_levels ?? []).map((r) => ({
          id: r.effort,
          label: EFFORT_LABEL_MAP[r.effort.toLowerCase()] ?? r.effort,
          description: r.description,
          isDefault: r.effort.toLowerCase() === m.default_reasoning_level?.toLowerCase(),
        }));

        models.push({
          id: m.slug,
          label: m.display_name || m.slug,
          description: m.description,
          isDefault: i === 0,
          supportedEfforts: modelEfforts.length > 0 ? modelEfforts : undefined,
          defaultEffort: m.default_reasoning_level,
        });
      }
      for (const r of m.supported_reasoning_levels ?? []) {
        if (r.effort) effortSet.add(r.effort);
      }
    }
  } else {
    FALLBACK_CODEX_MODELS.forEach((m, i) => {
      models.push({
        id: m.id,
        label: m.label,
        isDefault: i === 0,
        defaultEffort: m.defaultEffort,
        supportedEfforts: m.efforts.map((e) => ({ id: e, label: EFFORT_LABEL_MAP[e] ?? e, isDefault: e === m.defaultEffort })),
      });
    });
    FALLBACK_EFFORTS.forEach((e) => effortSet.add(e));
  }

  // Include custom models configured in config.yaml
  for (const cm of customModels) {
    if (!models.some((m) => m.id === cm.id)) {
      models.unshift(cm);
    }
  }

  const efforts: EffortInfo[] = Array.from(effortSet).map((eff) => ({
    id: eff,
    label: EFFORT_LABEL_MAP[eff.toLowerCase()] ?? eff,
  }));

  cachedCapabilities = {
    models,
    efforts: efforts.length > 0 ? efforts : [
      { id: "low", label: "Low" },
      { id: "medium", label: "Medium" },
      { id: "high", label: "High" },
    ],
    supportsEffort: true,
    supportsCustomModel: true,
  };
  lastFetchedAt = now;
  cachedStamp = stamp;
  cacheTtlMs = rawModels.length > 0 ? CACHE_TTL_MS : FAILURE_TTL_MS;

  return cachedCapabilities;
}
