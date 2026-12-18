import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { PairingManager } from "../auth/pairing.js";
import { BotInstance } from "../bot/bot-instance.js";
import type { InboundMessage } from "../channels/types.js";
import { parseConfig, resolveBots } from "../config/loader.js";
import type { EngineEvent } from "../engines/types.js";
import { SteerMailbox } from "../steer/steer.js";

let dataDir: string;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "pa-bot-access-"));
});

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

function makeBot(config: Record<string, unknown> = {}, events?: (prompt: string) => AsyncGenerator<EngineEvent>) {
  const engineManager = {
    sendMessage: vi.fn((_session: any, prompt: string, _botId: string, _extraArgs: string[]) =>
      events
        ? events(prompt)
        : (async function* (): AsyncGenerator<EngineEvent> {
            yield { type: "text", text: "ok" };
            yield { type: "result" };
          })()),
    sendControl: vi.fn(() => true),
    release: vi.fn(),
    supportsSteer: () => false,
    isBusy: () => false,
    getContextLimit: () => undefined,
  };
  const bot = new BotInstance({
    botConfig: {
      name: "test-bot", channel: "telegram", botId: "bot1", engine: "claude", extraArgs: ["--claude-only"],
      dmPolicy: "open", groupPolicy: "open", guildPolicy: "open", allowFrom: [], groups: {}, guilds: {}, followUp: "steer",
      ...config,
    } as any,
    gatewayConfig: {} as any,
    engineManager: engineManager as any,
    messageStore: { getRecent: () => [] } as any,
    dataDir,
    log: pino({ level: "silent" }),
    steerMailbox: new SteerMailbox(),
  });
  const callbacks = new Map<string, (ctx: any) => Promise<void>>();
  const channel = {
    type: "telegram",
    send: vi.fn(async (_msg: any) => "900"),
    editMessage: vi.fn(async () => {}),
    deleteMessage: vi.fn(async () => {}),
    setReaction: vi.fn(async () => {}),
    onCallback: (prefix: string, handler: (ctx: any) => Promise<void>) => void callbacks.set(prefix, handler),
    downloadFile: vi.fn(async () => {
      throw new Error("file is too big");
    }),
  };
  (bot as any).telegram = channel;
  (bot as any).triggerBioSync = () => {};
  return { bot: bot as any, engineManager, channel, callbacks };
}

const message = (text: string, extra: Partial<InboundMessage> = {}): InboundMessage => ({
  channelType: "telegram", chatId: "42", senderId: "u1", senderName: "Alice", messageId: "1", text, isGroup: false,
  timestamp: 1_760_000_000, raw: {}, ...extra,
});

describe("who may control a bot", () => {
  const group = { groupPolicy: "allowlist", groups: { "-100": { enabled: true, allowFrom: ["owner"] } } };
  const press = (senderId: string, data: string) => ({
    chatId: -100, from: { id: senderId }, callbackQuery: { data, message: { chat: { id: -100, type: "supergroup" } } }, editMessageText: vi.fn(),
  });

  it("ignores button presses of group members without access", async () => {
    const { bot, channel, callbacks } = makeBot(group);
    bot.registerCallbacks(channel, "telegram");
    const session = bot.getSessionManager().resolve({ chatId: "-100", channelType: "telegram", isGroup: true, defaultEngine: "claude" });
    await callbacks.get("engine")!(press("stranger", "engine:codex"));
    expect(session.activeEngine).toBe("claude");
    await callbacks.get("engine")!(press("owner", "engine:codex"));
    expect(session.activeEngine).toBe("codex");
  });

  it("ignores /stop from people without access", async () => {
    const { bot, channel, engineManager } = makeBot(group);
    bot.getSessionManager().resolve({ chatId: "-100", channelType: "telegram", isGroup: true, defaultEngine: "claude" });
    await bot.handleStop(message("", { chatId: "-100", isGroup: true, senderId: "stranger" }), channel);
    expect(engineManager.sendControl).not.toHaveBeenCalled();
    await bot.handleStop(message("", { chatId: "-100", isGroup: true, senderId: "owner" }), channel);
    expect(engineManager.sendControl).toHaveBeenCalledTimes(1);
  });

  it("ends a paired user's access when they are taken out of the config", () => {
    const base = { dmPolicy: "pairing", allowFrom: ["owner"], groups: { "-100": { enabled: true } } };
    const { bot } = makeBot(base);
    const code = bot.pairingManager.challenge("guest", "Guest", "telegram", "-200").code;
    bot.approvePairing(code);
    const file = join(dataDir, "credentials", "bot1", "telegram-allowFrom.json");
    // Only pairings are stored there, not a copy of the config that would outlive it
    expect(JSON.parse(readFileSync(file, "utf-8")).allowFrom).toEqual(["guest"]);

    const synced = { ...bot.config, allowFrom: ["owner", "guest"], groups: { "-100": { enabled: true }, "-200": { enabled: true } } };
    bot.updateConfig(synced);
    expect(bot.getAllowFrom().sort()).toEqual(["guest", "owner"]);
    bot.updateConfig({ ...synced, allowFrom: ["owner"], groups: { "-100": { enabled: true } } });
    expect(bot.getAllowFrom()).toEqual(["owner"]);
    expect(Object.keys(bot.getRuntimeGroups())).toEqual(["-100"]);
  });

  it("lets the config turn off a paired group", () => {
    mkdirSync(join(dataDir, "credentials", "bot1"), { recursive: true });
    writeFileSync(join(dataDir, "credentials", "bot1", "telegram-groups.json"), JSON.stringify({ groups: { "-100": { enabled: true } } }));
    const { bot } = makeBot({ groupPolicy: "pairing", groups: { "-100": { enabled: false } } });
    expect(bot.checkAccess(message("hi", { chatId: "-100", isGroup: true })).allowed).toBe(false);
  });

  it("gives a group its own pairing code, not the one of the sender's direct chat", () => {
    const pairing = new PairingManager(join(dataDir, "pairing.json"));
    const dm = pairing.challenge("u1", "Alice", "telegram", "u1");
    const inGroup = pairing.challenge("u1", "Alice", "telegram", "-100");
    expect(pairing.challenge("u1", "Alice", "telegram", "-100").code).toBe(inGroup.code);
    expect(inGroup.code).not.toBe(dm.code);
    // Also where to tell the user, and which chat to open with them
    expect(pairing.approve(inGroup.code)).toEqual({ senderId: "u1", chatId: "-100", channelType: "telegram", groupId: "-100" });
    expect(existsSync(join(dataDir, "pairing.json"))).toBe(true);
  });
});

describe("switching the engine during a turn", () => {
  it("stops the running engine, and still hands the conversation over to the new one", async () => {
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => (finish = resolve));
    const { bot, channel, engineManager } = makeBot({}, async function* () {
      await gate;
      yield { type: "text", text: "done" };
      yield { type: "result" };
    });
    const turn = bot.handleMessage(message("build it"), channel);
    await vi.waitFor(() => expect(engineManager.sendMessage).toHaveBeenCalled());
    const session = bot.getSessionManager().getActiveSession("42");
    bot.getSessionManager().setEngine(session.sessionId, "codex");

    await bot.handleStop(message(""), channel);
    expect(engineManager.sendControl).toHaveBeenCalledWith(session.sessionId, "claude", { subtype: "interrupt" });

    finish();
    await turn;
    expect(session.activeEngine).toBe("codex");
    expect(session.lastEngine).toBe("claude");
    expect(session.turns.at(-1)).toMatchObject({ role: "assistant", engine: "claude" });
  });

  it("passes a bot's extra arguments to its own engine only", async () => {
    const { bot, channel, engineManager } = makeBot();
    await bot.handleMessage(message("hi"), channel);
    expect(engineManager.sendMessage.mock.calls[0][3]).toEqual(["--claude-only"]);
    bot.getSessionManager().setEngine(bot.getSessionManager().getActiveSession("42").sessionId, "codex");
    await bot.handleMessage(message("hi"), channel);
    expect(engineManager.sendMessage.mock.calls[1][3]).toEqual([]);

    const bots = resolveBots(parseConfig("defaultEngine: claude\nengines:\n  claude:\n    extraArgs: [--foo]\nbots:\n  - name: a\n    engine: codex\n"));
    expect(bots[0].extraArgs).toEqual([]);
  });
});

describe("side questions and attachments", () => {
  it("makes messages sent during an idle chat's /btw wait for it", async () => {
    let running = 0;
    let most = 0;
    const { bot, channel, engineManager } = makeBot({}, async function* () {
      most = Math.max(most, ++running);
      await new Promise((resolve) => setTimeout(resolve, 30));
      running--;
      yield { type: "text", text: "ok" };
      yield { type: "result" };
    });
    const btw = bot.handleBtw(message("what is this?"), channel);
    await new Promise((resolve) => setTimeout(resolve, 5));
    await Promise.all([btw, bot.handleMessage(message("next"), channel)]);
    expect(engineManager.sendMessage).toHaveBeenCalledTimes(2);
    expect(most).toBe(1);
  });

  it("shows why a side question failed", async () => {
    const { bot, channel } = makeBot({}, async function* () {
      yield { type: "error", message: "usage limit reached" };
    });
    await bot.handleBtw(message("what is this?"), channel);
    expect(channel.send.mock.calls.at(-1)![0].text).toContain("usage limit reached");
  });

  it("tells the agent about an attachment that could not be downloaded", async () => {
    const { bot, channel, engineManager } = makeBot();
    await bot.handleMessage(message("", { attachments: [{ type: "document", fileId: "f", fileName: "big.zip" }] }), channel);
    expect(engineManager.sendMessage.mock.calls[0][1]).toContain('[Attached document "big.zip" could not be downloaded.');
  });
});
