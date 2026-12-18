import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { configVersion, configWarnings, parseConfig, resolveBots, saveConfig, tokenEnvNames } from "../config/loader.js";
import { doctorReport, rotateLog } from "../cli/checks.js";
import { engineEnv, withoutAgentSessionVars } from "../engines/env.js";

const TG_TOKEN = "123456:AAExampleTokenForTestsOnly";

describe("reading config.yaml", () => {
  it("keeps the digits of an unquoted Discord id, as a value and as a key", () => {
    const config = parseConfig(`
bots:
  - name: d
    channel: discord
    token: "x"
    allowFrom:
      - 1234567890123456789
      - 42
    groups:
      1234567890123456789: true
`);
    const bot = resolveBots(config)[0];
    // A JavaScript number would have rounded it to …6800, an id that belongs to nobody
    expect(bot.allowFrom).toEqual(["1234567890123456789", "42"]);
    expect(Object.keys(bot.groups ?? {})).toEqual(["1234567890123456789"]);
  });

  it("names the setting that is wrong instead of printing a schema dump", () => {
    expect(() => parseConfig("bots:\n  - name: a\n    token: t\n    dmPolicy: sometimes\n")).toThrow(/bots\[0\]\.dmPolicy/);
    expect(() => parseConfig("- just\n- a list\n")).toThrow(/must be a mapping/);
  });

  it("refuses a timezone the system does not know, where the user can see it", () => {
    expect(() => parseConfig("scheduler:\n  timezone: Asia/Beijing\n")).toThrow(/scheduler\.timezone.*IANA/s);
    expect(parseConfig("scheduler:\n  timezone: Asia/Shanghai\n").scheduler.timezone).toBe("Asia/Shanghai");
  });

  it("never uses a token as the bot's id", () => {
    const [bot] = resolveBots(parseConfig(`bots:\n  - name: odd\n    token: "not-a-telegram-token"\n`));
    // The id names folders and shows in logs and the dashboard
    expect(bot.botId).toBe("odd");
    const [tg] = resolveBots(parseConfig(`bots:\n  - name: tg\n    token: "${TG_TOKEN}"\n`));
    expect(tg.botId).toBe("123456");
  });

  it("takes a bot with a Discord-shaped token and no channel for a Discord bot", () => {
    // Put together here, so that nothing in the source has the shape of a real token
    const discordToken = [Buffer.from("123456789012345678" + "9").toString("base64").replace(/=+$/, ""), "GaBcDe", "x".repeat(38)].join(".");
    const [bot] = resolveBots(parseConfig(`bots:\n  - name: d\n    token: "${discordToken}"\n`));
    expect(bot.channel).toBe("discord");
  });
});

describe("config warnings", () => {
  afterEach(() => {
    delete process.env.PA_REVIEW_SET;
  });

  it("points at settings the gateway does not know, bots without a token and unset variables", () => {
    process.env.PA_REVIEW_SET = "1";
    const warnings = configWarnings(`
defaultEngine: claude
defualtModel: opus
bots:
  - name: a
    token: "\${PA_REVIEW_UNSET_TOKEN}"
    grupPolicy: open
  - name: b
    token: "\${PA_REVIEW_SET}"
`).join("\n");
    expect(warnings).toContain("defualtModel");
    expect(warnings).toContain("grupPolicy");
    expect(warnings).toContain("PA_REVIEW_UNSET_TOKEN");
    expect(warnings).toMatch(/"a".*token/);
    expect(warnings).not.toContain("PA_REVIEW_SET}");
    expect(warnings).not.toMatch(/"b".*token/);
  });

  it("has nothing to say about a clean config", () => {
    expect(configWarnings(`defaultEngine: claude\nbots:\n  - name: a\n    token: "${TG_TOKEN}"\n`)).toEqual([]);
  });
});

describe("saving config.yaml", () => {
  let dir: string;
  let path: string;
  const original = `# My bots
defaultEngine: claude # the one I pay for

bots:
  - name: main
    token: "\${PA_REVIEW_TOKEN}" # from the shell
    allowFrom:
      - "111"
`;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "pa-review-config-"));
    path = join(dir, "config.yaml");
    writeFileSync(path, original);
    process.env.PA_REVIEW_TOKEN = TG_TOKEN;
  });

  afterEach(() => {
    delete process.env.PA_REVIEW_TOKEN;
    rmSync(dir, { recursive: true, force: true });
  });

  it("changes only what the form changed, keeping comments and the variable a token comes from", () => {
    const config = parseConfig(original);
    config.defaultEngine = "codex";
    config.bots![0].allowFrom = ["111", "222"];
    const saved = saveConfig(path, config);
    expect(saved.ok).toBe(true);

    const text = readFileSync(path, "utf-8");
    expect(text).toContain("# My bots");
    expect(text).toContain("# the one I pay for");
    expect(text).toContain("${PA_REVIEW_TOKEN}");
    expect(text).not.toContain(TG_TOKEN);
    expect(text).toContain("codex");
    expect(text).toContain("222");
    // Defaults the user never wrote stay out of the file
    expect(text).not.toContain("logLevel");
    expect(parseConfig(text).bots![0].allowFrom).toEqual(["111", "222"]);
  });

  it("keeps the variable when it is not set in the gateway's shell", () => {
    delete process.env.PA_REVIEW_TOKEN;
    const config = parseConfig(original);
    config.defaultEngine = "grok";
    expect(saveConfig(path, config).ok).toBe(true);
    expect(readFileSync(path, "utf-8")).toContain("${PA_REVIEW_TOKEN}");
  });

  it("leaves the previous file next to it as a backup only its owner can read", () => {
    const config = parseConfig(original);
    config.defaultEngine = "codex";
    saveConfig(path, config);
    expect(readFileSync(`${path}.bak`, "utf-8")).toBe(original);
    if (process.platform !== "win32") expect(statSync(`${path}.bak`).mode & 0o777).toBe(0o600);
  });

  it("refuses a save built on a copy that is no longer what the file holds", () => {
    const base = configVersion(original);
    writeFileSync(path, original.replace('"111"', '"111"\n      - "999"'));
    const config = parseConfig(original);
    config.defaultEngine = "codex";
    const saved = saveConfig(path, config, { baseVersion: base });
    expect(saved).toMatchObject({ ok: false, conflict: true });
    // The entry added meanwhile (a pairing approved in the terminal) is still there
    expect(readFileSync(path, "utf-8")).toContain("999");

    expect(saveConfig(path, config, { baseVersion: configVersion(readFileSync(path, "utf-8")) }).ok).toBe(true);
  });

  it("refuses to remove every bot unless that was asked for", () => {
    const config = parseConfig(original);
    config.bots = [];
    const refused = saveConfig(path, config);
    expect(refused).toMatchObject({ ok: false, code: "no_bots" });
    expect(readFileSync(path, "utf-8")).toBe(original);

    expect(saveConfig(path, "defaultEngine: claude\n")).toMatchObject({ ok: false, code: "no_bots" });
    expect(saveConfig(path, config, { allowNoBots: true }).ok).toBe(true);
    expect(resolveBots(parseConfig(readFileSync(path, "utf-8")))).toEqual([]);
  });

  it("writes YAML text as it was given", () => {
    const text = `# rewritten by hand\nbots:\n  - name: main\n    token: "${TG_TOKEN}"\n`;
    expect(saveConfig(path, text).ok).toBe(true);
    expect(readFileSync(path, "utf-8")).toBe(text);
  });

  it("writes nothing when the new config is not valid", () => {
    const saved = saveConfig(path, "bots:\n  - name: a\n    token: t\n    dmPolicy: sometimes\n");
    expect(saved.ok).toBe(false);
    expect(saved.error).toContain("dmPolicy");
    expect(readFileSync(path, "utf-8")).toBe(original);
    expect(existsSync(`${path}.bak`)).toBe(false);
  });
});

describe("what an engine CLI inherits from the gateway", () => {
  afterEach(() => {
    delete process.env.PA_REVIEW_BOT_TOKEN;
    delete process.env.POCKETAGENT_SESSION_ID;
    delete process.env.CLAUDE_CODE_SSE_PORT;
    delete process.env.PA_REVIEW_KEEP;
  });

  it("leaves out the variables bot tokens come from and another agent session's identity", () => {
    process.env.PA_REVIEW_BOT_TOKEN = TG_TOKEN;
    process.env.PA_REVIEW_KEEP = "yes";
    process.env.POCKETAGENT_SESSION_ID = "someone-else";
    process.env.CLAUDE_CODE_SSE_PORT = "1234";
    parseConfig('bots:\n  - name: a\n    token: "${PA_REVIEW_BOT_TOKEN}"\n');
    expect(tokenEnvNames()).toContain("PA_REVIEW_BOT_TOKEN");

    const env = engineEnv({ POCKETAGENT_SESSION_ID: "mine", PA_REVIEW_KEEP: undefined, EXTRA: "1" });
    expect(env.PA_REVIEW_BOT_TOKEN).toBeUndefined();
    expect(env.CLAUDE_CODE_SSE_PORT).toBeUndefined();
    expect(env.POCKETAGENT_SESSION_ID).toBe("mine");
    expect("PA_REVIEW_KEEP" in env).toBe(false);
    expect(env.EXTRA).toBe("1");
    expect(env.PATH).toBe(process.env.PATH);

    expect(withoutAgentSessionVars().POCKETAGENT_SESSION_ID).toBeUndefined();
    expect(withoutAgentSessionVars().PA_REVIEW_BOT_TOKEN).toBe(TG_TOKEN);
  });
});

describe("pa doctor", () => {
  const healthy = {
    nodeVersion: "v22.4.0",
    configWarnings: [],
    engines: [
      { name: "Claude Code", binary: "claude", found: true, isDefault: true },
      { name: "Codex CLI", binary: "codex", found: false, isDefault: false },
    ],
    bots: [{ name: "main", hasToken: true }],
    port: { number: 18790, state: "free" as const },
  };

  it("finds nothing wrong with a working setup; an engine nobody uses may be missing", () => {
    expect(doctorReport(healthy).problems).toBe(0);
  });

  it("counts what would keep the gateway from working", () => {
    const report = doctorReport({
      ...healthy,
      nodeVersion: "v20.11.0",
      engines: [{ name: "Claude Code", binary: "claude", found: false, isDefault: true }],
      bots: [{ name: "main", hasToken: false }],
      port: { number: 18790, state: "taken" },
    });
    // Node, the default engine, no engine at all, the token, the port
    expect(report.problems).toBe(5);
    expect(report.lines.join("\n")).toContain("needs 22");
  });

  it("stops at a config it cannot read", () => {
    const report = doctorReport({ ...healthy, configError: "Invalid config" });
    expect(report.problems).toBe(1);
    expect(report.lines.join("\n")).not.toContain("Engines");
  });

  it("does not hold a running gateway's own port against it, and asks for a bot", () => {
    expect(doctorReport({ ...healthy, port: { number: 18790, state: "gateway" } }).problems).toBe(0);
    expect(doctorReport({ ...healthy, bots: [] }).problems).toBe(1);
  });
});

describe("log rotation", () => {
  it("moves a log aside once it is past the limit and leaves a small one alone", () => {
    const dir = mkdtempSync(join(tmpdir(), "pa-review-log-"));
    try {
      const log = join(dir, "gateway.log");
      writeFileSync(log, "x".repeat(100));
      expect(rotateLog(log, 1000)).toBe(false);
      expect(rotateLog(log, 50)).toBe(true);
      expect(existsSync(log)).toBe(false);
      expect(readFileSync(`${log}.1`, "utf-8")).toHaveLength(100);
      expect(rotateLog(join(dir, "missing.log"), 50)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("fixes that followed the second review", () => {
  it("does not take a trigger word or a mention inside a hidden link's address for the sender calling the bot", async () => {
    const { checkGroupMention } = await import("../channels/telegram/handlers.js");
    const ctx = (text: string) => ({ me: { id: 1, username: "mybot" }, message: { text } }) as any;
    // What the handlers pass as text has the address of each hidden link spelled out after its label
    expect(checkGroupMention(ctx("read this"), {} as any, "read this (https://atri.example/post)", ["atri"])).toBeNull();
    expect(checkGroupMention(ctx("read this"), {} as any, "read this (https://t.me/s/chan?q=@mybot)", [])).toBeNull();
    expect(checkGroupMention(ctx("atri, read this"), {} as any, "atri, read this (https://x.example)", ["atri"])).toBe("atri, read this (https://x.example)");
    // The mention is taken out of the message, not out of an address
    expect(checkGroupMention(ctx("@mybot see link"), {} as any, "@mybot see link (https://t.me/x?q=@mybot)", [])).toBe("see link (https://t.me/x?q=@mybot)");
    expect(checkGroupMention(ctx("hi @mybot2"), {} as any, "hi @mybot2", [])).toBeNull();
  });

  it("titles a session after what a forwarded message says, not after who it is from", async () => {
    const { titleFromMessage } = await import("../sessions/title.js");
    expect(titleFromMessage("[Forwarded from Some Channel]\nBig news about NVDA today")).toBe("Big news about NVDA today");
  });

  it("keeps what stands above the entries when a long memory index is cut, and the newest entries", async () => {
    const { truncateIndex } = await import("../memory/store.js");
    const entries = Array.from({ length: 300 }, (_, i) => `- [m${i}](m${i}.md) — note ${i}`);
    const cut = truncateIndex(["# Memory index", "Always answer in Chinese.", "", ...entries].join("\n"));
    expect(cut.truncated).toBe(true);
    expect(cut.text.startsWith("# Memory index\nAlways answer in Chinese.")).toBe(true);
    expect(cut.text).toContain("(m299.md)");
    expect(cut.text).not.toContain("(m0.md)");
    // A short index is left exactly as written
    expect(truncateIndex("# Memory index\n\n- [a](a.md) — x").text).toBe("# Memory index\n\n- [a](a.md) — x");
  });

  it("repairs a memory index without touching lines that are not plain entries", async () => {
    const { repairIndex, MEMORY_INDEX } = await import("../memory/store.js");
    const { mkdtempSync: mk, writeFileSync: wr, readFileSync: rd, rmSync: rm } = await import("node:fs");
    const dir = mk(join(tmpdir(), "pa-review-index-"));
    try {
      const memo = (name: string) => `---\nname: ${name}\ndescription: about ${name}\nmetadata:\n  type: project\n---\n\nbody\n`;
      for (const name of ["kept", "titled", "wiki", "fresh"]) wr(join(dir, `${name}.md`), memo(name));
      wr(join(dir, "README.md"), "Notes for humans, no frontmatter.\n");
      wr(
        join(dir, MEMORY_INDEX),
        [
          "# Index",
          "See the [guide](guide.md) first.",
          "- [kept](kept.md) — stays",
          '- [titled](titled.md "with a title") — stays',
          "- wiki style: [[wiki]]",
          "- [gone](gone.md) — its file was deleted",
        ].join("\n") + "\n",
      );
      const result = repairIndex(dir);
      const index = rd(join(dir, MEMORY_INDEX), "utf-8");
      expect(result.dropped).toEqual(["gone.md"]);
      expect(result.added).toEqual(["fresh.md"]);
      expect(index).toContain("See the [guide](guide.md) first.");
      expect(index).toContain("[[wiki]]");
      expect(index.match(/titled\.md/g)).toHaveLength(1);
      expect(index).not.toContain("README");
      expect(index).not.toContain("gone.md");
      expect(repairIndex(dir)).toEqual({ dropped: [], added: [] });
    } finally {
      rm(dir, { recursive: true, force: true });
    }
  });
});

describe("a save from the dashboard's forms", () => {
  it("changes only what changed: no padded lists, no second name for the default engine", async () => {
    const { mkdtempSync: mk, writeFileSync: wr, readFileSync: rd, rmSync: rm } = await import("node:fs");
    const { parseConfig, saveConfig } = await import("../config/loader.js");
    const dir = mk(join(tmpdir(), "pa-review-save-"));
    try {
      const path = join(dir, "config.yaml");
      const text = `# My bots\nbots:\n  - name: atri # main\n    token: "123456:AAExampleTokenForTestsOnly"\n    allowFrom: ["1001"]\nscheduler:\n  timezone: Asia/Shanghai\n`;
      wr(path, text);
      const config: any = parseConfig(text);
      // What the page sends: the whole config, with the default engine under both names
      const sent = { ...config, defaultEngine: config.engines.default, scheduler: { ...config.scheduler, maxConcurrent: 3 } };
      expect(saveConfig(path, sent).ok).toBe(true);
      expect(rd(path, "utf-8")).toBe(text + "  maxConcurrent: 3\n");

      // A changed default engine is written, under both names as before
      const changed = { ...sent, defaultEngine: "codex", engines: { ...sent.engines, default: "codex" } };
      expect(saveConfig(path, changed).ok).toBe(true);
      expect(parseConfig(rd(path, "utf-8")).engines.default).toBe("codex");
      expect(rd(path, "utf-8")).toContain("# My bots");
      expect(rd(path, "utf-8")).toContain('allowFrom: ["1001"]');
    } finally {
      rm(dir, { recursive: true, force: true });
    }
  });
});

describe("bots added, removed or reordered from the dashboard", () => {
  const text = [
    "bots:",
    "  - name: alpha # the alpha bot",
    '    token: "${PA_T_A}"',
    "  # beta is the middle one",
    "  - name: beta",
    '    token: "${PA_T_B}"',
    "  - name: gamma # the gamma bot",
    '    token: "${PA_T_UNSET}"',
    "    allowFrom: [1234567890123456789]",
    "",
  ].join("\n");
  let dir: string;
  let path: string;
  let loader: typeof import("../config/loader.js");
  let fs: typeof import("node:fs");

  beforeEach(async () => {
    fs = await import("node:fs");
    loader = await import("../config/loader.js");
    dir = fs.mkdtempSync(join(tmpdir(), "pa-review-bots-"));
    path = join(dir, "config.yaml");
    fs.writeFileSync(path, text);
    process.env.PA_T_A = "111111111:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
    process.env.PA_T_B = "222222222:BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";
    delete process.env.PA_T_UNSET;
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    delete process.env.PA_T_A;
    delete process.env.PA_T_B;
  });

  // What the page holds: the config with every ${VAR} filled in
  const loaded = (): any => loader.parseConfig(fs.readFileSync(path, "utf-8"));
  const saved = () => fs.readFileSync(path, "utf-8");
  const noSecrets = () => {
    expect(saved()).not.toContain("111111111:");
    expect(saved()).not.toContain("222222222:");
  };

  it("removes one bot and leaves the others' lines, tokens and ids as they were", () => {
    const config = loaded();
    config.bots.splice(1, 1);
    expect(loader.saveConfig(path, config).ok).toBe(true);
    noSecrets();
    expect(saved()).toContain("- name: alpha # the alpha bot");
    expect(saved()).toContain('token: "${PA_T_A}"');
    expect(saved()).toContain("- name: gamma # the gamma bot");
    expect(saved()).toContain('token: "${PA_T_UNSET}"');
    expect(saved()).toContain("1234567890123456789");
    expect(saved()).not.toContain("beta\n");
    expect(loaded().bots.map((b: any) => b.name)).toEqual(["alpha", "gamma"]);
  });

  it("adds a bot without writing out the tokens of those already there", () => {
    const config = loaded();
    config.bots.push({ ...config.bots[0], name: "delta", token: "333333333:CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC" });
    expect(loader.saveConfig(path, config).ok).toBe(true);
    noSecrets();
    expect(saved()).toContain('token: "${PA_T_UNSET}"');
    expect(saved()).toContain("# beta is the middle one");
    expect(loaded().bots.map((b: any) => b.name)).toEqual(["alpha", "beta", "gamma", "delta"]);
    expect(loaded().bots[3].token).toBe("333333333:CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC");
  });

  it("reorders bots by moving their lines, comments and all", () => {
    const config = loaded();
    config.bots.reverse();
    expect(loader.saveConfig(path, config).ok).toBe(true);
    noSecrets();
    expect(saved()).toContain("- name: alpha # the alpha bot\n    token: \"${PA_T_A}\"");
    expect(saved()).toContain("- name: gamma # the gamma bot\n    token: \"${PA_T_UNSET}\"");
    expect(loaded().bots.map((b: any) => b.name)).toEqual(["gamma", "beta", "alpha"]);
  });

  it("renames a bot in place and changes one setting of another, touching nothing else", () => {
    const config = loaded();
    config.bots[1].name = "bravo";
    config.bots[0].dmPolicy = "open";
    expect(loader.saveConfig(path, config).ok).toBe(true);
    expect(saved()).toBe(text.replace("- name: beta", "- name: bravo").replace('    token: "${PA_T_A}"', '    token: "${PA_T_A}"\n    dmPolicy: open'));
  });

  it("keeps every digit of an unquoted id when a pairing is written to the file", () => {
    expect(loader.syncPairingToConfig(path, "gamma", "9876543210987654321", "-1009876543210987654")).toBe(true);
    expect(saved()).toContain("1234567890123456789");
    expect(saved()).not.toContain("1234567890123456800");
    expect(loaded().bots[2].allowFrom).toEqual(["1234567890123456789", "9876543210987654321"]);
    noSecrets();
  });
});

describe("fixes that followed the third review", () => {
  it("knows a token's variable also in a file that is YAML only once its variables are filled in", async () => {
    const { parseConfig, tokenEnvNames } = await import("../config/loader.js");
    process.env.PA_RV_TG = "123456:AAExampleTokenForTestsOnly";
    process.env.PA_RV_ID = "1001";
    try {
      const config = parseConfig("bots:\n  - name: a\n    token: ${PA_RV_TG}\n    allowFrom: [${PA_RV_ID}]\n");
      expect(config.bots?.[0].allowFrom).toEqual(["1001"]);
      expect(tokenEnvNames()).toContain("PA_RV_TG");
      expect(tokenEnvNames()).not.toContain("PA_RV_ID");
      const { engineEnv } = await import("../engines/env.js");
      expect(engineEnv().PA_RV_TG).toBeUndefined();
      expect(engineEnv().PA_RV_ID).toBe("1001");
    } finally {
      delete process.env.PA_RV_TG;
      delete process.env.PA_RV_ID;
    }
  });

  it("reads a time that names its own zone in another notation, and no free text", async () => {
    const { parseDateTime } = await import("../scheduler/schedule.js");
    expect(parseDateTime("Sat, 31 Jan 2026 15:00:00 +0000", "Asia/Shanghai")).toBe(Date.UTC(2026, 0, 31, 15));
    expect(parseDateTime("Jan 31, 2026 15:00:00 GMT+0800", "UTC")).toBe(Date.UTC(2026, 0, 31, 7));
    expect(parseDateTime("2026-01-31 15:00", "Asia/Shanghai")).toBe(Date.UTC(2026, 0, 31, 7));
    expect(parseDateTime("tomorrow 3pm", "UTC")).toBeNaN();
    expect(parseDateTime("Jan 31, 2026 15:00", "UTC")).toBeNaN();
  });

  it("stops starting engines once the gateway is stopping", async () => {
    const { EngineManager } = await import("../engines/manager.js");
    const { configSchema } = await import("../config/schema.js");
    const pino = (await import("pino")).default;
    const { mkdtempSync: mk, rmSync: rm } = await import("node:fs");
    const dir = mk(join(tmpdir(), "pa-review-closed-"));
    try {
      const manager = new EngineManager(configSchema.parse({ engines: { claude: { binary: join(dir, "no-such-claude") } } }) as any, pino({ level: "silent" }), 1, dir);
      expect(manager.isClosed()).toBe(false);
      await manager.shutdown();
      expect(manager.isClosed()).toBe(true);
      const session: any = { sessionId: "s1", chatId: "c", channelType: "telegram", activeEngine: "claude", createdAt: 0, lastActiveAt: 0, isActive: true, sessionNum: 1, turns: [] };
      const events = [];
      for await (const ev of manager.sendMessage(session, "hi", "bot")) events.push(ev);
      expect(events).toEqual([{ type: "error", message: "The gateway is stopping" }, { type: "result", isError: true }]);
    } finally {
      rm(dir, { recursive: true, force: true });
    }
  });
});
