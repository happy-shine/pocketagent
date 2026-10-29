import { describe, it, expect } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseConfig, resolveBots } from "../config/loader.js";
import { pruneDownloadsDir } from "../bot/downloads.js";

describe("PocketAgent Config Loader & Schema", () => {
  it("turns the shared memory on and the engines' own memory off by default", () => {
    expect(parseConfig("bots: []\n").memory).toMatchObject({ enabled: true, nativeEngineMemory: false, auto: { enabled: true }, recall: { enabled: true } });
    expect(parseConfig("memory:\n  enabled: false\n  nativeEngineMemory: true\n").memory).toMatchObject({ enabled: false, nativeEngineMemory: true });
  });

  it("parses modern PocketAgent config with 3-in-1 engines and bots", () => {
    const yaml = `
gateway:
  port: 19000
  dataDir: "~/.pocketagent"

engines:
  default: "agy"
  claude:
    binary: "claude"
    model: "opus"
  agy:
    binary: "agy"
    model: "gemini-3.8-flash-high"
    effort: "high"
  codex:
    binary: "codex"

bots:
  - name: "research-bot"
    token: "111:AAA"
    engine: "agy"
  - name: "code-bot"
    token: "222:BBB"
    engine: "claude"
`;
    const config = parseConfig(yaml);
    expect(config.gateway.port).toBe(19000);
    expect(config.engines.default).toBe("agy");
    expect(config.engines.claude.model).toBe("opus");
    expect(config.engines.agy.model).toBe("gemini-3.8-flash-high");
    expect(config.engines.agy.effort).toBe("high");

    const bots = resolveBots(config);
    expect(bots.length).toBe(2);
    expect(bots[0].engine).toBe("agy");
    expect(bots[0].model).toBe("gemini-3.8-flash-high");
    expect(bots[1].engine).toBe("claude");
    expect(bots[1].model).toBe("opus");
  });

  it("maintains backward compatibility with legacy config styles", () => {
    const legacyYaml = `
claude:
  binary: "claude"
  model: "sonnet"
  maxProcesses: 5

channels:
  telegram:
    botToken: "333:CCC"
    dmPolicy: "open"
`;
    const config = parseConfig(legacyYaml);
    expect(config.engines.claude.model).toBe("sonnet");
    expect(config.engines.maxProcesses).toBe(5);

    const bots = resolveBots(config);
    expect(bots.length).toBe(1);
    expect(bots[0].token).toBe("333:CCC");
    expect(bots[0].dmPolicy).toBe("open");
  });

  it("handles clean configs without any model fields", () => {
    const yaml = `
gateway:
  port: 18790
engines:
  default: "claude"
  claude:
    binary: "claude"
  agy:
    binary: "agy"
  codex:
    binary: "codex"
bots:
  - name: "my-bot"
    token: "123:ABC"
    engine: "claude"
`;
    const config = parseConfig(yaml);
    expect(config.engines.claude.model).toBeUndefined();
    expect(config.engines.agy.model).toBeUndefined();
    expect(config.engines.codex.model).toBeUndefined();
    const bots = resolveBots(config);
    expect(bots[0].model).toBeUndefined();
  });

  it("supports declarative Bot-First config with defaultEngine and multi-channel bots", () => {
    const yaml = `
defaultEngine: "agy"

bots:
  - name: "tg-bot"
    channel: telegram
    token: "888:TTT"
    allowFrom:
      - "123456"
    groups:
      "-100111222": true

  - name: "dc-bot"
    channel: discord
    token: "MTE3..."
    engine: "codex"
`;
    const config = parseConfig(yaml);
    expect(config.defaultEngine).toBe("agy");
    expect(config.engines.default).toBe("agy");

    const bots = resolveBots(config);
    expect(bots.length).toBe(2);

    // Bot 1: Telegram
    expect(bots[0].name).toBe("tg-bot");
    expect(bots[0].channel).toBe("telegram");
    expect(bots[0].token).toBe("888:TTT");
    expect(bots[0].discordToken).toBeUndefined();
    expect(bots[0].engine).toBe("agy");
    expect(bots[0].allowFrom).toEqual(["123456"]);
    expect(bots[0].groups["-100111222"]).toEqual({ enabled: true });

    // Bot 2: Discord
    expect(bots[1].name).toBe("dc-bot");
    expect(bots[1].channel).toBe("discord");
    expect(bots[1].discordToken).toBe("MTE3...");
    expect(bots[1].token).toBeUndefined();
    expect(bots[1].engine).toBe("codex");

    // Discord botId extraction from base64 prefix
    const discordUserYaml = `
bots:
  - name: "atri"
    channel: discord
    token: "MTIzNDU2Nzg5MDEyMzQ1Njc4.xxxxxx.yyyyyy"
`;
    const resolvedUserBots = resolveBots(parseConfig(discordUserYaml));
    expect(resolvedUserBots[0].botId).toBe("123456789012345678");
  });

  it("parses download cache thresholds and prunes old or oversized files", () => {
    const defaultCfg = parseConfig("bots: []\n");
    expect(defaultCfg.gateway.downloadsMaxMb).toBe(500);
    expect(defaultCfg.gateway.downloadsMaxAgeDays).toBe(30);

    const customCfg = parseConfig("gateway:\n  downloadsMaxMb: 200\n  downloadsMaxAgeDays: 7\nbots: []\n");
    expect(customCfg.gateway.downloadsMaxMb).toBe(200);
    expect(customCfg.gateway.downloadsMaxAgeDays).toBe(7);

    const root = mkdtempSync(join(tmpdir(), "pa-dl-prune-"));
    try {
      const chatDir = join(root, "bot1", "chat1");
      mkdirSync(chatDir, { recursive: true });
      const nowMs = Date.now();

      const expiredFile = join(chatDir, "expired.bin");
      const oldBigFile = join(chatDir, "old-big.bin");
      const newBigFile = join(chatDir, "new-big.bin");
      const keptFile = join(chatDir, "kept.bin");

      writeFileSync(expiredFile, Buffer.alloc(100_000));
      writeFileSync(oldBigFile, Buffer.alloc(700_000));
      writeFileSync(newBigFile, Buffer.alloc(700_000));
      writeFileSync(keptFile, Buffer.alloc(700_000));

      utimesSync(expiredFile, new Date(nowMs - 10 * 86_400_000), new Date(nowMs - 10 * 86_400_000));
      utimesSync(oldBigFile, new Date(nowMs - 2 * 86_400_000), new Date(nowMs - 2 * 86_400_000));
      utimesSync(newBigFile, new Date(nowMs - 1 * 86_400_000), new Date(nowMs - 1 * 86_400_000));
      utimesSync(keptFile, new Date(nowMs - 3 * 86_400_000), new Date(nowMs - 3 * 86_400_000));

      // Cap at ~1.5 MB and 7 days, while protecting keptFile
      const res = pruneDownloadsDir(root, {
        maxAgeDays: 7,
        maxMb: 1.5,
        keepPaths: new Set([keptFile]),
        nowMs,
      });

      expect(res.removedFiles).toBe(2);
      expect(existsSync(expiredFile)).toBe(false);
      expect(existsSync(oldBigFile)).toBe(false);
      expect(existsSync(newBigFile)).toBe(true);
      expect(existsSync(keptFile)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
