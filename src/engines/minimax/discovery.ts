import type { EngineCapabilities, EffortInfo, ModelInfo } from "../types.js";
import { MINIMAX_DEFAULT_MODEL } from "../../config/schema.js";

// Claude Code's own effort levels: the engine runs Claude Code, which takes --effort the same way
const MINIMAX_EFFORTS: EffortInfo[] = [
  { id: "low", label: "Low" },
  { id: "medium", label: "Medium" },
  { id: "high", label: "High" },
  { id: "xhigh", label: "Extra High" },
  { id: "max", label: "Max" },
];

const withEfforts = (m: ModelInfo): ModelInfo => ({
  ...m,
  defaultEffort: "high",
  supportedEfforts: MINIMAX_EFFORTS.map((e) => ({ ...e, isDefault: e.id === "high" })),
});

// Models MiniMax's Anthropic-compatible API answers (checked 2026-12-03, the day M4 launched; M2 and M2.1 are gone)
const CORE_MINIMAX_MODELS: ModelInfo[] = [
  { id: "MiniMax-M4", label: "MiniMax M4", description: "MiniMax M4 · Flagship model, 1M context" },
  { id: "MiniMax-M3.1-Flash", label: "MiniMax M3.1 Flash", description: "MiniMax M3.1 Flash · Fast and lightweight" },
  { id: "MiniMax-M3", label: "MiniMax M3", description: "MiniMax M3 · Previous flagship" },
  { id: "MiniMax-M2.7", label: "MiniMax M2.7", description: "MiniMax M2.7 · Older generation" },
  { id: "MiniMax-M2.5", label: "MiniMax M2.5", description: "MiniMax M2.5 · Older generation" },
];

/** A fixed list (the API has no model listing): the built-in models, then the ones configured in config.yaml. */
export async function discoverMinimaxCapabilities(
  customModels: ModelInfo[] = [],
  defaultModel: string = MINIMAX_DEFAULT_MODEL,
): Promise<EngineCapabilities> {
  const models = CORE_MINIMAX_MODELS.map(withEfforts);
  for (const cm of customModels) {
    if (!models.some((m) => m.id === cm.id)) {
      models.push(cm.supportedEfforts ? cm : withEfforts(cm));
    }
  }
  const def = models.find((m) => m.id === defaultModel) ?? models.find((m) => m.id === MINIMAX_DEFAULT_MODEL);
  if (def) def.isDefault = true;
  return {
    models,
    efforts: MINIMAX_EFFORTS,
    supportsEffort: true,
    supportsCustomModel: true,
  };
}
