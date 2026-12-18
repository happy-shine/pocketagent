import { describe, it, expect } from "vitest";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agyModelTier, discoverAgyCapabilities } from "../engines/agy/discovery.js";
import { discoverClaudeCapabilities } from "../engines/claude/discovery.js";
import { discoverCodexCapabilities } from "../engines/codex/discovery.js";

describe("Engine Capabilities Discovery", () => {
  it("discovers Agy capabilities dynamically (or fallback)", async () => {
    const caps = await discoverAgyCapabilities("agy", [
      { id: "custom-gemini", label: "Custom Gemini" },
    ]);
    expect(caps.models.length).toBeGreaterThan(0);
    // What `agy --help` lists for --effort
    expect(caps.efforts.map((e) => e.id)).toEqual(["none", "low", "medium", "high", "xhigh", "max"]);
    expect(caps.supportsEffort).toBe(true);
    expect(caps.supportsCustomModel).toBe(true);
    // Custom model is merged
    expect(caps.models.some((m) => m.id === "custom-gemini")).toBe(true);
  }, 15000);

  it("offers an Antigravity model that names its tier only that tier", async () => {
    expect(["gemini-4-hydrogen-xhigh", "gemini-4-argon-medium", "gemini-4-carbon-max", "gemini-3.8-flash-high-preview", "claude-opus-4-6-thinking", "max-1", undefined].map(agyModelTier))
      .toEqual(["xhigh", "medium", "max", "high", undefined, undefined, undefined]);

    const dir = mkdtempSync(join(tmpdir(), "pa-agy-models-"));
    try {
      const binary = join(dir, "agy");
      writeFileSync(binary, `#!/bin/sh\nprintf 'Fetching available models...\\ngemini-4-hydrogen-xhigh\\tGemini 4 Hydrogen (XHigh)\\nclaude-opus-4-6-thinking\\tClaude Opus 4.6 (Thinking)\\n'\n`);
      chmodSync(binary, 0o755);
      const { models } = await discoverAgyCapabilities(binary, [], true);
      expect(models.find((m) => m.id === "gemini-4-hydrogen-xhigh")).toMatchObject({ defaultEffort: "xhigh", supportedEfforts: [{ id: "xhigh" }] });
      expect(models.find((m) => m.id === "claude-opus-4-6-thinking")?.supportedEfforts?.map((e) => e.id)).toEqual(["none", "low", "medium", "high", "xhigh", "max"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      await discoverAgyCapabilities("agy", [], true).catch(() => {});
    }
  }, 20000);

  it("discovers Claude capabilities dynamically, including modern models and custom models", async () => {
    const caps = await discoverClaudeCapabilities("claude", [
      { id: "claude-custom-x", label: "Claude Custom X" },
    ], true);
    expect(caps.models.some((m) => m.id === "sonnet")).toBe(true);
    expect(caps.models.some((m) => m.id === "opus")).toBe(true);
    expect(caps.models.some((m) => m.id === "fable")).toBe(true);
    expect(caps.models.some((m) => m.id === "haiku")).toBe(true);
    expect(caps.models.some((m) => m.id === "claude-custom-x")).toBe(true);
    // Should NOT contain obsolete 3.5/3.7 models
    expect(caps.models.some((m) => m.id === "claude-3-7-sonnet")).toBe(false);
    expect(caps.models.some((m) => m.id === "claude-3-5-sonnet")).toBe(false);
    expect(caps.models.some((m) => m.id === "claude-3-5-haiku")).toBe(false);
    expect(caps.efforts.map((e) => e.id)).toContain("xhigh");
    expect(caps.efforts.map((e) => e.id)).toContain("max");
    // Check model-specific efforts
    const opusModel = caps.models.find((m) => m.id === "opus");
    expect(opusModel?.supportedEfforts?.map((e) => e.id)).toContain("max");
    expect(opusModel?.defaultEffort).toBe("medium");
  });

  it("discovers Codex capabilities dynamically with model-specific effort levels", async () => {
    const caps = await discoverCodexCapabilities("codex", [], true);
    expect(caps.models.length).toBeGreaterThan(0);
    // Real models include gpt-6-astra or gpt-5.x
    expect(caps.models.some((m) => m.id === "gpt-6-astra" || m.id.includes("gpt"))).toBe(true);
    expect(caps.efforts.some((e) => e.id === "high")).toBe(true);

    // Verify model-specific differences in effort levels
    const astra = caps.models.find((m) => m.id === "gpt-6-astra");
    if (astra?.supportedEfforts) {
      expect(astra.supportedEfforts.map((e) => e.id)).toContain("ultra");
    }

    const gpt55 = caps.models.find((m) => m.id === "gpt-5.5");
    if (gpt55?.supportedEfforts) {
      // gpt-5.5 does NOT support ultra
      expect(gpt55.supportedEfforts.map((e) => e.id)).not.toContain("ultra");
    }
  });
});
