import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { parseConfig } from "../config/loader.js";
import { Gateway } from "../gateway/gateway.js";
import { PairingManager } from "../auth/pairing.js";

describe("who may use the scheduled-task API", () => {
  let dataDir: string;
  let gateway: Gateway;
  let base: string;
  // Session id → the chat it belongs to and, while a turn runs in it, who sent that turn's message
  let sessions: Record<string, { chatId: string; sender?: { senderId: string; senderName: string } }>;
  let connected = true;

  const start = async (extra = "") => {
    dataDir = mkdtempSync(join(tmpdir(), "pa-review-gateway-"));
    const port = 20000 + Math.floor(Math.random() * 20000);
    base = `http://127.0.0.1:${port}/api/cron`;
    const config = parseConfig(`gateway:\n  port: ${port}\n  dataDir: "${dataDir}"\n${extra}`);
    gateway = new Gateway(config, pino({ level: "silent" }), join(dataDir, "config.yaml"));
    const fakeBot = {
      botId: "bot1",
      name: "fake",
      getChatInfo: (chatId: string) =>
        chatId === "group1" ? { channelType: "telegram", isGroup: true } : chatId === "dm1" ? { channelType: "telegram", isGroup: false } : undefined,
      getTurnSender: (_chatId: string, sessionId?: string) => (sessionId ? sessions[sessionId]?.sender : undefined),
      resolveApiSession: (id: string) => (sessions[id] ? { chatId: sessions[id].chatId, channelType: "telegram" } : undefined),
      canManageCron: (senderId: string) => senderId === "owner",
      runScheduledTask: vi.fn(async () => ({ status: "ok" as const, output: "done" })),
      notifyChat: vi.fn(),
      setPeerBots: vi.fn(),
      start: vi.fn(),
      stop: vi.fn(),
    };
    (gateway as any).bots.set("bot1", fakeBot);
    await gateway.start();
    if (!connected) (gateway as any).connectedBots.delete(fakeBot);
    return fakeBot;
  };

  beforeEach(() => {
    connected = true;
    sessions = {
      "owner-turn": { chatId: "group1", sender: { senderId: "owner", senderName: "Owner" } },
      "member-turn": { chatId: "group1", sender: { senderId: "member", senderName: "Member" } },
      "idle-group": { chatId: "group1" },
      "idle-dm": { chatId: "dm1" },
    };
  });

  afterEach(async () => {
    await gateway.stop();
    rmSync(dataDir, { recursive: true, force: true });
  });

  const create = (session: string | undefined, chatId = "group1") =>
    fetch(base, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(session ? { "X-PocketAgent-Session": session } : {}) },
      body: JSON.stringify({ bot_id: "bot1", chat_id: chatId, cron: "0 8 * * *", prompt: "x" }),
    });

  it("checks the sender of the turn the calling session runs", async () => {
    await start();
    const ok = await create("owner-turn");
    expect(ok.status).toBe(200);
    expect((await ok.json()).job.createdBy).toMatchObject({ senderId: "owner", via: "agent" });

    const denied = await create("member-turn");
    expect(denied.status).toBe(403);
    expect((await denied.json()).error).toContain("Member is not allowed");
  });

  it("refuses a session it does not know, and one with no turn to answer for it in a group", async () => {
    await start();
    // Both used to be recorded as "via the API" with nobody's permission checked
    expect((await create("made-up")).status).toBe(403);
    const idle = await create("idle-group");
    expect(idle.status).toBe(403);
    expect((await idle.json()).error).toContain("No turn is running");
  });

  it("lets such a session act in its own private chat only", async () => {
    await start();
    expect((await create("idle-dm", "dm1")).status).toBe(200);
    const elsewhere = await create("idle-dm", "group1");
    expect(elsewhere.status).toBe(403);
    expect((await elsewhere.json()).error).toContain("its own chat");
  });

  it("lets a scheduled run manage tasks in its chat in the name of who created its task", async () => {
    await start();
    const { job } = await (await create("owner-turn")).json();
    sessions[`cron-${job.id}`] = { chatId: "group1" };

    const res = await fetch(`${base}/update`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-PocketAgent-Session": `cron-${job.id}` },
      body: JSON.stringify({ id: job.id, enabled: false }),
    });
    expect(res.status).toBe(200);
    const made = await create(`cron-${job.id}`);
    expect(made.status).toBe(200);
    expect((await made.json()).job.createdBy).toMatchObject({ senderId: "owner", via: "agent" });
  });

  it("lets a session without a turn stop only the jobs of its own private chat", async () => {
    await start();
    const g = gateway as any;
    const job = (chatId: string, isGroup: boolean) => ({ id: "j1", seq: 1, botId: "bot1", chatId, isGroup, status: "running", requester: { senderId: "owner" }, createdAt: Date.now() });
    const cancel = vi.spyOn(g.jobManager, "cancel").mockReturnValue({ ok: true });
    const get = vi.spyOn(g.jobManager, "get");

    get.mockReturnValue(job("group1", true));
    expect(g.cancelJob("j1", "idle-group")).toMatchObject({ ok: false, status: 403 });
    // Another chat's session
    get.mockReturnValue(job("dm1", false));
    expect(g.cancelJob("j1", "idle-group")).toMatchObject({ ok: false, status: 403 });
    expect(g.cancelJob("j1", "nobody-knows-this")).toMatchObject({ ok: false, status: 403 });
    expect(cancel).not.toHaveBeenCalled();

    expect(g.cancelJob("j1", "idle-dm")).toMatchObject({ ok: true });
    // A member's turn may not stop the owner's job; the owner's may, and so may the dashboard
    get.mockReturnValue(job("group1", true));
    expect(g.cancelJob("j1", "member-turn")).toMatchObject({ ok: false, status: 403 });
    expect(g.cancelJob("j1", "owner-turn")).toMatchObject({ ok: true });
    expect(g.cancelJob("j1")).toMatchObject({ ok: true });
  });

  it("still serves the dashboard, which sends no session", async () => {
    await start();
    const res = await create(undefined);
    expect(res.status).toBe(200);
    expect((await res.json()).job.createdBy).toEqual({ via: "api" });
  });

  it("says that scheduled tasks are off instead of taking one that would never run", async () => {
    await start("scheduler:\n  enabled: false\n");
    const res = await create("owner-turn");
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain("turned off");
  });

  it("does not hold a run against its task when the bot is not connected", async () => {
    connected = false;
    const bot = await start();
    const { job } = await (await create(undefined)).json();
    const scheduler = (gateway as any).scheduler;
    for (let i = 0; i < 4; i++) {
      scheduler.runNow(job.id);
      await vi.waitFor(() => expect(scheduler.listRuns(job.id).length).toBe(i + 1));
    }
    expect(bot.runScheduledTask).not.toHaveBeenCalled();
    // Three failed runs pause a task; these were the network's, not the task's
    expect(scheduler.get(job.id).enabled).toBe(true);
    expect(scheduler.listRuns(job.id)[0]).toMatchObject({ status: "error", transient: true });
  });
});

describe("pairing codes", () => {
  it("open the chat they were asked for in only when that chat is a group", () => {
    const pairing = new PairingManager();
    // On Discord a direct chat has an id of its own, which used to be saved as an enabled group
    const dm = pairing.challenge("u1", "Alice", "discord", "dm-channel-9", false);
    expect(pairing.approve(dm.code)).toEqual({ senderId: "u1", chatId: "dm-channel-9", channelType: "discord", groupId: undefined });

    const group = pairing.challenge("u1", "Alice", "discord", "channel-5", true);
    expect(pairing.approve(group.code)).toMatchObject({ groupId: "channel-5" });

    // A request stored before the flag existed is judged as before
    const old = pairing.challenge("u2", "Bob", "telegram", "-100");
    expect(pairing.approve(old.code)).toMatchObject({ groupId: "-100" });
    const oldDm = pairing.challenge("u2", "Bob", "telegram", "u2");
    expect(pairing.approve(oldDm.code)).toMatchObject({ groupId: undefined });
  });
});

describe("a bot whose connection the platform closed for good", () => {
  it("is started again in the background, once, and not when it has been replaced", async () => {
    const { resolveBots } = await import("../config/loader.js");
    const dataDir = mkdtempSync(join(tmpdir(), "pa-review-gateway-"));
    const config = parseConfig(
      `gateway:\n  port: 1\n  dataDir: "${dataDir}"\nbots:\n  - name: scout\n    channel: discord\n    token: "MTIzNDU2Nzg5MDEyMzQ1Njc4.AAAAAA.not-a-real-token"\n`,
    );
    const gateway = new Gateway(config, pino({ level: "silent" }), join(dataDir, "config.yaml"));
    const g = gateway as any;
    try {
      const bot = g.createBot(resolveBots(config)[0], config);
      // Not yet the gateway's bot (a config reload replaced it): nothing to restart
      bot.onConnectionLost("Discord rejected the bot token");
      expect(g.botRetryTimers.size).toBe(0);

      g.bots.set(bot.botId, bot);
      g.connectedBots.add(bot);
      bot.onConnectionLost("Discord rejected the bot token");
      bot.onConnectionLost("again");
      expect([...g.botRetryTimers.keys()]).toEqual([bot.botId]);
      expect(g.connectedBots.has(bot)).toBe(false);
    } finally {
      for (const id of [...g.botRetryTimers.keys()]) g.cancelBotRetry(id);
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
