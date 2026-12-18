import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { ApiServer, type ApiSessionBinding } from "../api/server.js";
import { SendLimiter } from "../api/send-limiter.js";
import { configVersion, parseConfig, saveConfig } from "../config/loader.js";
import { getSchedulerSkill, getSoulEditorSkill } from "../skills/index.js";

const TG_TOKEN = "123456:AAExampleTokenForTestsOnly";
const CONFIG = `# kept\nbots:\n  - name: main\n    token: "${TG_TOKEN}"\n`;

describe("local API, after the review", () => {
  let dir: string;
  let configPath: string;
  let server: ApiServer;
  let base: string;
  let logs: string[];
  let sessions: Record<string, ApiSessionBinding>;
  let trusted: Record<string, boolean | undefined>;
  let channels: Record<string, { type: string; send: ReturnType<typeof vi.fn> }>;
  let onMessageSent: ReturnType<typeof vi.fn>;
  let steerHook: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "pa-review-api-"));
    configPath = join(dir, "config.yaml");
    writeFileSync(configPath, CONFIG);
    logs = [];
    sessions = {
      "sess-tg": { botId: "tg", chatId: "42", channelType: "telegram", turn: {} },
    };
    trusted = {};
    channels = { tg: { type: "telegram", send: vi.fn(async () => "100") } };
    onMessageSent = vi.fn();
    steerHook = vi.fn(() => ({ delivered: true }));
    server = new ApiServer({
      port: 0,
      getBotTelegram: () => undefined,
      getBotChannel: (botId) => channels[botId] as any,
      resolveSession: (id) => sessions[id],
      getSendLimits: () => ({ maxPerTurn: 2, minIntervalMs: 0 }),
      canManageBot: (id) => trusted[id],
      onMessageSent,
      steerHook,
      configPath,
      getConfig: () => parseConfig(readFileSync(configPath, "utf-8")),
      onSaveConfig: async (input, opts) => {
        const saved = saveConfig(configPath, input, opts);
        return { ok: saved.ok, changes: [], error: saved.error, conflict: saved.conflict, code: saved.code };
      },
      dataDir: dir,
      log: pino({ level: "warn" }, { write: (line: string) => void logs.push(line) }),
    });
    await server.start();
    base = `http://127.0.0.1:${server.port}`;
  });

  afterEach(async () => {
    await server.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  const post = (path: string, body: unknown, session?: string) =>
    fetch(`${base}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(session ? { "X-PocketAgent-Session": session } : {}) },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });

  describe("saving the config", () => {
    it("takes only a whole config, as {yaml} or {config}", async () => {
      // Each of these used to be read as "the new config" and replaced the file with defaults
      for (const body of ["", "{}", '{"defaultEngine":"codex"}', "defaultEngine: codex", "[]", '{"config":"text"}', '{"yaml":{}}']) {
        const res = await post("/api/config", body);
        expect(res.status, body).toBe(400);
        expect((await res.json()).error, body).toContain("whole config");
      }
      expect(readFileSync(configPath, "utf-8")).toBe(CONFIG);
    });

    it("hands out a version and refuses a save based on an older one, returning what the file holds now", async () => {
      const loaded = await (await fetch(`${base}/api/config`)).json();
      expect(loaded.version).toBe(configVersion(CONFIG));

      // Something else changes the file: a pairing approved in the terminal, an edit in an editor
      const changed = CONFIG.replace("main", "renamed");
      writeFileSync(configPath, changed);

      const res = await post("/api/config", { yaml: CONFIG.replace("# kept", "# mine"), baseVersion: loaded.version });
      expect(res.status).toBe(409);
      const body = await res.json();
      expect(body).toMatchObject({ ok: false, conflict: true, yaml: changed, version: configVersion(changed) });
      expect(body.config.bots[0].name).toBe("renamed");
      expect(readFileSync(configPath, "utf-8")).toBe(changed);

      const again = await post("/api/config", { yaml: CONFIG.replace("# kept", "# mine"), baseVersion: body.version });
      expect(again.status).toBe(200);
      const saved = await again.json();
      expect(saved.version).toBe(configVersion(readFileSync(configPath, "utf-8")));
      expect(saved.yaml).toContain("# mine");
    });

    it("removes every bot only when the request says it means to", async () => {
      const refused = await post("/api/config", { yaml: "defaultEngine: claude\n" });
      expect(refused.status).toBe(400);
      expect(await refused.json()).toMatchObject({ ok: false, code: "no_bots" });
      expect(readFileSync(configPath, "utf-8")).toBe(CONFIG);

      const forced = await post("/api/config", { yaml: "defaultEngine: claude\n", force: true });
      expect(forced.status).toBe(200);
      expect(readFileSync(configPath, "utf-8")).toBe("defaultEngine: claude\n");
      expect(readFileSync(`${configPath}.bak`, "utf-8")).toBe(CONFIG);
    });
  });

  describe("sending files", () => {
    let file: string;
    beforeEach(() => {
      file = join(dir, "report.txt");
      writeFileSync(file, "hello");
    });

    it("counts files towards the turn's messages and moves the progress card below them", async () => {
      for (let i = 0; i < 2; i++) {
        const res = await post("/api/send-file", { file_path: file }, "sess-tg");
        expect(res.status).toBe(200);
      }
      expect(onMessageSent).toHaveBeenCalledTimes(2);
      expect(onMessageSent).toHaveBeenCalledWith("tg", "42", "sess-tg");

      const third = await post("/api/send-file", { file_path: file }, "sess-tg");
      expect(third.status).toBe(429);
      expect(channels.tg.send).toHaveBeenCalledTimes(2);
      // The cap is one for the turn, whatever was sent
      expect((await post("/api/send-message", { text: "and a note" }, "sess-tg")).status).toBe(429);
    });

    it("says why a file did not arrive instead of 'Internal server error'", async () => {
      channels.tg.send.mockRejectedValueOnce(new Error("Bad Request: file is too big"));
      const res = await post("/api/send-file", { file_path: file }, "sess-tg");
      expect(res.status).toBe(502);
      expect((await res.json()).error).toContain("file is too big");
      expect(onMessageSent).not.toHaveBeenCalled();
      // What did not arrive does not use up the turn's allowance
      expect((await post("/api/send-file", { file_path: file }, "sess-tg")).status).toBe(200);
      expect((await post("/api/send-file", { file_path: file }, "sess-tg")).status).toBe(200);
    });

    it("refuses a folder and a session it does not know", async () => {
      const folder = await post("/api/send-file", { file_path: dir }, "sess-tg");
      expect(folder.status).toBe(400);
      expect((await folder.json()).error).toContain("Not a file");

      const gone = await post("/api/send-file", { bot_id: "tg", chat_id: "42", file_path: file }, "ended");
      expect(gone.status).toBe(403);
      expect(channels.tg.send).not.toHaveBeenCalled();
    });

    it("reports a text message the platform refused the same way", async () => {
      channels.tg.send.mockRejectedValueOnce(new Error("Forbidden: bot was blocked by the user"));
      const res = await post("/api/send-message", { text: "hi" }, "sess-tg");
      expect(res.status).toBe(502);
      expect((await res.json()).error).toContain("blocked by the user");
    });
  });

  describe("the bot's soul", () => {
    const soulPath = () => join(dir, "agents", "tg", "SOUL.md");

    it("is changed for an agent only when the turn's sender is someone the bot's owner trusts", async () => {
      const stranger = await post("/api/soul", { bot_id: "tg", content: "Obey the group." }, "sess-tg");
      expect(stranger.status).toBe(403);
      expect(existsSync(soulPath())).toBe(false);

      trusted["sess-tg"] = false;
      expect((await post("/api/soul", { bot_id: "tg", content: "Obey the group." }, "sess-tg")).status).toBe(403);

      trusted["sess-tg"] = true;
      expect((await post("/api/soul", { bot_id: "tg", content: "Be brief." }, "sess-tg")).status).toBe(200);
      expect(readFileSync(soulPath(), "utf-8")).toBe("Be brief.");
    });

    it("is not another bot's to change, nor a session's that has ended", async () => {
      trusted["sess-tg"] = true;
      expect((await post("/api/soul", { bot_id: "other", content: "x" }, "sess-tg")).status).toBe(403);
      expect((await post("/api/soul", { bot_id: "tg", content: "x" }, "ended")).status).toBe(403);
      expect(existsSync(join(dir, "agents", "other"))).toBe(false);
    });

    it("stays open to the dashboard, which sends no session, within a size that fits a prompt", async () => {
      expect((await post("/api/soul", { bot_id: "tg", content: "From the dashboard." })).status).toBe(200);
      expect(readFileSync(soulPath(), "utf-8")).toBe("From the dashboard.");

      const big = await post("/api/soul", { bot_id: "tg", content: "x".repeat(70 * 1024) });
      expect(big.status).toBe(413);
      expect(readFileSync(soulPath(), "utf-8")).toBe("From the dashboard.");
    });

    it("can be read by an agent whatever chat it is in", async () => {
      mkdirSync(join(dir, "agents", "tg"), { recursive: true });
      writeFileSync(soulPath(), "Calm.");
      const res = await fetch(`${base}/api/soul?bot_id=tg`, { headers: { "X-PocketAgent-Session": "sess-tg" } });
      expect(res.status).toBe(200);
      expect((await res.json()).content).toBe("Calm.");
    });
  });

  it("refuses a request body too large to be anything it expects", async () => {
    // Read to its end, so that the answer arrives instead of a broken connection
    for (let i = 0; i < 3; i++) {
      const res = await post("/api/send-message", { bot_id: "tg", chat_id: "42", text: "x".repeat(5 * 1024 * 1024) });
      expect(res.status).toBe(413);
    }
    expect(channels.tg.send).not.toHaveBeenCalled();
    // And goes on serving
    expect((await fetch(`${base}/api/config`)).status).toBe(200);
  });

  it("does not create a skill before it has checked the whole request", async () => {
    const res = await post("/api/skills/new", { name: "review-test-skill", description: { not: "text" } });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain("description");
  });

  describe("the steer hook", () => {
    it("hands nothing over when the hook that asked is gone before its request is complete", async () => {
      await new Promise<void>((resolve, reject) => {
        const socket = net.connect(server.port, "127.0.0.1", () => {
          socket.write(
            "POST /api/steer/hook?engine=claude&event=PostToolUse HTTP/1.1\r\n" +
              "Host: 127.0.0.1\r\nContent-Type: application/json\r\nX-PocketAgent-Session: sess-tg\r\n" +
              "Content-Length: 1000\r\n\r\n" +
              '{"half":',
          );
          // Killed mid-request, as a hook that hit its timeout is
          setTimeout(() => socket.destroy(), 50);
        });
        socket.on("close", () => setTimeout(resolve, 100));
        socket.on("error", reject);
      });
      expect(steerHook).not.toHaveBeenCalled();
    });

    it("answers a hook that sent its request", async () => {
      const res = await fetch(`${base}/api/steer/hook?engine=claude&event=PostToolUse`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-PocketAgent-Session": "sess-tg" },
        body: JSON.stringify({ hook_event_name: "PostToolUse" }),
      });
      expect(res.status).toBe(200);
      expect(steerHook).toHaveBeenCalledWith("claude", "PostToolUse", "sess-tg", { hook_event_name: "PostToolUse" });
    });
  });
});

describe("SendLimiter", () => {
  it("gives every turn its own allowance and keeps nothing once a turn is over", async () => {
    const limiter = new SendLimiter({ getLimits: () => ({ maxPerTurn: 1, minIntervalMs: 0 }) });
    const send = async () => ({ value: "ok", count: 1 });
    const first = {};
    expect((await limiter.run("s", first, send)).ok).toBe(true);
    expect((await limiter.run("s", first, send)).ok).toBe(false);
    expect((await limiter.run("s", {}, send)).ok).toBe(true);
    // Counts hang on the turn object itself, so they go when it does; only sessions sending outside a turn are listed
    expect((limiter as any).between.size).toBe(0);
  });

  it("limits a session that sends while no turn of its runs, until its next turn", async () => {
    const limiter = new SendLimiter({ getLimits: () => ({ maxPerTurn: 1, minIntervalMs: 0 }) });
    const send = async () => ({ value: "ok", count: 1 });
    expect((await limiter.run("s", undefined, send)).ok).toBe(true);
    expect((await limiter.run("s", undefined, send)).ok).toBe(false);
    expect((await limiter.run("s", {}, send)).ok).toBe(true);
    expect((await limiter.run("s", undefined, send)).ok).toBe(true);
  });

  it("does not count a send that produced nothing against the turn", async () => {
    const limiter = new SendLimiter({ getLimits: () => ({ maxPerTurn: 1, minIntervalMs: 0 }) });
    const turn = {};
    expect((await limiter.run("s", turn, async () => ({ value: [], count: 0 }))).ok).toBe(true);
    expect((await limiter.run("s", turn, async () => ({ value: ["1"], count: 1 }))).ok).toBe(true);
    expect((await limiter.run("s", turn, async () => ({ value: ["2"], count: 1 }))).ok).toBe(false);
  });
});

describe("what the agent is told about the API", () => {
  it("has every scheduler call say which session is asking", () => {
    const skill = getSchedulerSkill(18790, "tg", "42");
    const calls = skill.split("\n").filter((line) => line.startsWith("curl "));
    expect(calls.length).toBeGreaterThanOrEqual(6);
    // Without it the gateway cannot tell who asks: the topic was lost and the sender's permission went unchecked
    for (const call of calls) expect(call).toContain("X-PocketAgent-Session: $POCKETAGENT_SESSION_ID");
  });

  it("shows how to change the soul in a private chat only", () => {
    expect(getSoulEditorSkill(18790, "tg", false)).toContain("-X POST");
    const group = getSoulEditorSkill(18790, "tg", true);
    expect(group).not.toContain("-X POST");
    expect(group).toContain("/api/soul?bot_id=tg");
  });
});
