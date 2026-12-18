import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { BotInstance } from "../bot/bot-instance.js";
import { laterMessageId } from "../bot/group-context.js";
import type { InboundMessage } from "../channels/types.js";
import type { EngineEvent } from "../engines/types.js";
import { SessionManager } from "../sessions/manager.js";
import { SteerMailbox } from "../steer/steer.js";

let dataDir: string;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "pa-review-bot-"));
});

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

const reply = async function* (text = "ok"): AsyncGenerator<EngineEvent> {
  yield { type: "text", text };
  yield { type: "result" };
};

function makeBot(config: Record<string, unknown> = {}, events?: (prompt: string, session: any) => AsyncGenerator<EngineEvent>) {
  const busy = new Set<string>();
  const engineManager = {
    // Like the real one, busy from the moment the engine has the turn until it ends
    sendMessage: vi.fn(async function* (session: any, prompt: string): AsyncGenerator<EngineEvent> {
      busy.add(session.sessionId);
      try {
        yield* events ? events(prompt, session) : reply();
      } finally {
        busy.delete(session.sessionId);
      }
    }),
    sendControl: vi.fn((sessionId: string) => busy.has(sessionId)),
    release: vi.fn(),
    supportsSteer: () => true,
    steer: () => undefined,
    isBusy: (sessionId: string) => busy.has(sessionId),
    getContextLimit: () => undefined,
    getWorkspaceDir: () => undefined,
    getCapabilities: vi.fn(async (engine: string) => ({
      supportsEffort: true,
      efforts: [{ id: "low", label: "Low" }, { id: "high", label: "High" }],
      models: engine === "codex"
        ? [{ id: "gpt-5-mini", label: "GPT-5 mini" }, { id: "gpt-5", label: "GPT-5" }]
        : [{ id: "opus", label: "Opus" }, { id: "sonnet", label: "Sonnet" }],
    })),
  };
  const steerMailbox = new SteerMailbox();
  const bot = new BotInstance({
    botConfig: {
      name: "test-bot", channel: "telegram", botId: "bot1", engine: "claude", extraArgs: [],
      dmPolicy: "open", groupPolicy: "open", guildPolicy: "open", allowFrom: [], groups: {}, guilds: {}, followUp: "steer",
      ...config,
    } as any,
    gatewayConfig: {} as any,
    engineManager: engineManager as any,
    messageStore: { getRecent: () => [] } as any,
    dataDir,
    log: pino({ level: "silent" }),
    steerMailbox,
  });
  const callbacks = new Map<string, (ctx: any) => Promise<void>>();
  const channel = {
    type: "telegram",
    send: vi.fn(async (_msg: any) => "900"),
    sendWithButtons: vi.fn(async (_chatId: string, _text: string, _buttons: any[][]) => "901"),
    editMessage: vi.fn(async () => {}),
    deleteMessage: vi.fn(async () => {}),
    setReaction: vi.fn(async () => {}),
    onCallback: (prefix: string, handler: (ctx: any) => Promise<void>) => void callbacks.set(prefix, handler),
    downloadFile: vi.fn(async (_fileId: string, dir: string, name?: string) => {
      mkdirSync(dir, { recursive: true });
      const path = join(dir, `${Math.random().toString(36).slice(2)}-${name ?? "file"}`);
      writeFileSync(path, "x");
      return path;
    }),
  };
  (bot as any).telegram = channel;
  (bot as any).triggerBioSync = () => {};
  const texts = () => channel.send.mock.calls.map((c) => c[0]).filter((m) => !m.transient).map((m) => m.text as string);
  return { bot: bot as any, engineManager, channel, callbacks, steerMailbox, texts };
}

const message = (text: string, extra: Partial<InboundMessage> = {}): InboundMessage => ({
  channelType: "telegram", chatId: "42", senderId: "u1", senderName: "Alice", messageId: "1", text, isGroup: false,
  timestamp: 1_760_000_000, raw: {}, ...extra,
});

const press = (data: string, extra: Record<string, unknown> = {}) => ({
  chatId: 42, from: { id: "u1" }, callbackQuery: { data, message: { chat: { id: 42, type: "private" } } }, editMessageText: vi.fn(), ...extra,
});

/** An engine whose turns wait until they are let go, by the name in their prompt. */
function gated() {
  const gates = new Map<string, () => void>();
  const started: Array<{ name: string; sessionId: string }> = [];
  const events = async function* (prompt: string, session: any): AsyncGenerator<EngineEvent> {
    const name = /job-\w+/.exec(prompt)![0];
    started.push({ name, sessionId: session.sessionId });
    await new Promise<void>((resolve) => gates.set(name, resolve));
    yield { type: "text", text: `done ${name}` };
    yield { type: "result" };
  };
  const waitFor = (name: string) => vi.waitFor(() => expect(started.map((s) => s.name)).toContain(name));
  return { events, started, waitFor, release: (name: string) => gates.get(name)!() };
}

describe("who a turn's API calls are attributed to", () => {
  const group = { chatId: "-100", isGroup: true };

  it("attributes a /btw in an idle chat to whoever asked", async () => {
    const engine = gated();
    const { bot, channel } = makeBot({}, engine.events);
    const btw = bot.handleBtw(message("job-side", { ...group, senderId: "u2", senderName: "Bob" }), channel);
    await engine.waitFor("job-side");
    const sessionId = engine.started[0].sessionId;
    expect(bot.getTurnSender("-100", sessionId)).toMatchObject({ senderId: "u2", senderName: "Bob", sessionId });
    engine.release("job-side");
    await btw;
    expect(bot.getTurnSender("-100", sessionId)).toBeUndefined();
  });

  it("attributes a /btw beside a running turn to its asker, not to the turn's sender", async () => {
    const engine = gated();
    const { bot, channel } = makeBot({}, engine.events);
    const turn = bot.handleMessage(message("job-main", group), channel);
    await engine.waitFor("job-main");
    const btw = bot.handleBtw(message("job-side", { ...group, senderId: "u2", senderName: "Bob", messageId: "2" }), channel);
    await engine.waitFor("job-side");

    const [main, side] = engine.started.map((s) => s.sessionId);
    expect(side).toMatch(/^btw-/);
    expect(bot.getTurnSender("-100", side)?.senderId).toBe("u2");
    expect(bot.getTurnSender("-100", main)?.senderId).toBe("u1");
    // A session with no turn of its own does not borrow the chat's
    expect(bot.getTurnSender("-100", "some-other-session")).toBeUndefined();
    expect(bot.getTurnSender("-100")?.senderId).toBe("u1");

    engine.release("job-side");
    await btw;
    engine.release("job-main");
    await turn;
  });

  it("gives a scheduled run no sender of the chat", async () => {
    const engine = gated();
    const { bot, channel } = makeBot({}, engine.events);
    const turn = bot.handleMessage(message("job-main"), channel);
    await engine.waitFor("job-main");
    bot.sideRuns.set("cron-abc", { chatId: "42", channelType: "telegram" });
    expect(bot.getTurnSender("42", "cron-abc")).toBeUndefined();
    engine.release("job-main");
    await turn;
  });

  it("keeps later messages out of a /btw answered in the chat's own session", async () => {
    const engine = gated();
    const { bot, channel, steerMailbox, engineManager } = makeBot({}, engine.events);
    const btw = bot.handleBtw(message("job-side"), channel);
    await engine.waitFor("job-side");
    const next = bot.handleMessage(message("job-next", { messageId: "2" }), channel);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(steerMailbox.pending(engine.started[0].sessionId)).toBe(0);
    engine.release("job-side");
    await engine.waitFor("job-next");
    engine.release("job-next");
    await Promise.all([btw, next]);
    expect(engineManager.sendMessage).toHaveBeenCalledTimes(2);
  });
});

describe("a message sent after switching sessions mid-turn", () => {
  it("goes to the new session, and the switch says the old task is still running", async () => {
    const engine = gated();
    const { bot, channel, steerMailbox, texts } = makeBot({}, engine.events);
    const first = bot.handleMessage(message("job-old"), channel);
    await engine.waitFor("job-old");
    const oldSession = engine.started[0].sessionId;

    await bot.handleNew(message(""), channel);
    expect(texts().at(-1)).toContain("New session started: Session #2");
    expect(texts().at(-1)).toContain("previous session's task is still running");
    expect(texts().at(-1)).toContain("/stop");

    const second = bot.handleMessage(message("job-new", { messageId: "2" }), channel);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(steerMailbox.pending(oldSession)).toBe(0);

    engine.release("job-old");
    await engine.waitFor("job-new");
    expect(engine.started[1].sessionId).not.toBe(oldSession);
    expect(engine.started[1].sessionId).toBe(bot.getSessionManager().getActiveSession("42").sessionId);
    engine.release("job-new");
    await Promise.all([first, second]);

    // Switching back while nothing runs needs no such note
    await bot.handleSessions(message("1"), channel);
    expect(texts().at(-1)).toMatch(/^Switched to Session #1/);
    expect(texts().at(-1)).not.toContain("still running");
  });

  it("still lets a message join the turn of the session the chat is in", async () => {
    const engine = gated();
    const { bot, channel, steerMailbox } = makeBot({}, engine.events);
    const first = bot.handleMessage(message("job-old"), channel);
    await engine.waitFor("job-old");
    await bot.handleMessage(message("use python", { messageId: "2" }), channel);
    expect(steerMailbox.pending(engine.started[0].sessionId)).toBe(1);
    steerMailbox.drain(engine.started[0].sessionId);
    engine.release("job-old");
    await first;
  });
});

describe("a turn that fails after writing", () => {
  it("delivers what was written with the engine's reason, and records it", async () => {
    const { bot, channel, texts } = makeBot({}, async function* () {
      yield { type: "text", text: "Half of the answer." };
      yield { type: "result", result: "API Error: overloaded", isError: true };
    });
    await bot.handleMessage(message("go"), channel);
    expect(texts()).toHaveLength(1);
    expect(texts()[0]).toContain("Half of the answer.");
    expect(texts()[0]).toContain("Turn failed: API Error: overloaded");
    expect(texts()[0]).not.toContain("Error processing turn");
    const turns = bot.getSessionManager().getActiveSession("42").turns;
    expect(turns.at(-1)).toMatchObject({ role: "assistant", text: "Half of the answer." });
  });

  it("does not post text again that went out before a tool call", async () => {
    const { bot, channel, texts } = makeBot({}, async function* () {
      yield { type: "text", text: "Looking into it." };
      yield { type: "tool_started", name: "Bash" };
      yield { type: "error", message: "stream disconnected" };
      yield { type: "result", isError: true };
    });
    await bot.handleMessage(message("go"), channel);
    expect(texts().filter((t) => t.includes("Looking into it."))).toHaveLength(1);
    expect(texts().at(-1)).toContain("Turn failed: stream disconnected");
  });

  it("takes text without a reason for a reply, as engines flag turns that ended well too", async () => {
    const { bot, channel, texts } = makeBot({}, async function* () {
      yield { type: "text", text: "All done." };
      yield { type: "result", result: "All done.", isError: true };
    });
    await bot.handleMessage(message("go"), channel);
    expect(texts()).toEqual(["All done."]);
  });

  it("still fails a turn that wrote nothing, with the reason", async () => {
    const { bot, channel, texts } = makeBot({}, async function* () {
      yield { type: "result", result: "usage limit reached", isError: true };
    });
    await bot.handleMessage(message("go"), channel);
    expect(texts()).toEqual(["Error processing turn: usage limit reached"]);
    expect(bot.getSessionManager().getActiveSession("42").turns.at(-1).role).toBe("user");
  });
});

describe("the time before the engine gets a turn", () => {
  it("is part of the turn: /stop during a download ends it", async () => {
    const { bot, channel, engineManager, texts } = makeBot();
    let arrive!: () => void;
    channel.downloadFile.mockImplementationOnce(() => new Promise<string>((resolve) => (arrive = () => resolve("/tmp/big.zip"))));
    const turn = bot.handleMessage(message("look", { attachments: [{ type: "document", fileId: "f1", fileName: "big.zip" }] }), channel);
    await vi.waitFor(() => expect(channel.downloadFile).toHaveBeenCalled());
    expect(bot.getTurnSender("42")).toMatchObject({ senderId: "u1", preparing: true });

    await bot.handleStop(message("", { messageId: "2" }), channel);
    expect(texts().at(-1)).toBe("Task interrupted.");
    expect(engineManager.sendControl).not.toHaveBeenCalled();

    arrive();
    await turn;
    expect(engineManager.sendMessage).not.toHaveBeenCalled();
    expect(bot.getSessionManager().getActiveSession("42").turns).toEqual([]);
    expect(bot.getTurnSender("42")).toBeUndefined();

    // The next message is a turn like any other
    await bot.handleMessage(message("again", { messageId: "3" }), channel);
    expect(engineManager.sendMessage).toHaveBeenCalledTimes(1);
  });

  it("tells the chat when it fails", async () => {
    const { bot, channel, engineManager, texts } = makeBot();
    bot.messageStore = { getRecent: () => { throw new Error("database is locked"); } };
    await bot.handleMessage(message("hi", { chatId: "-100", isGroup: true }), channel);
    expect(texts()).toEqual(["Error processing turn: database is locked"]);
    expect(engineManager.sendMessage).not.toHaveBeenCalled();
    expect(bot.getTurnSender("-100")).toBeUndefined();
  });

  it("runs the turn on the engine chosen while its files arrived", async () => {
    const { bot, channel, engineManager } = makeBot();
    let arrive!: () => void;
    channel.downloadFile.mockImplementationOnce(() => new Promise<string>((resolve) => (arrive = () => resolve("/tmp/a.png"))));
    const turn = bot.handleMessage(message("look", { attachments: [{ type: "photo", fileId: "f1" }] }), channel);
    await vi.waitFor(() => expect(channel.downloadFile).toHaveBeenCalled());
    const session = bot.getSessionManager().getActiveSession("42");
    bot.getSessionManager().setEngine(session.sessionId, "codex");
    arrive();
    await turn;
    expect(engineManager.sendMessage.mock.calls[0][0].activeEngine).toBe("codex");
    expect(session.turns.at(-1)).toMatchObject({ role: "assistant", engine: "codex" });
  });
});

describe("model and effort menus", () => {
  it("change nothing once the session is on another engine", async () => {
    const { bot, channel, callbacks } = makeBot();
    bot.registerCallbacks(channel, "telegram");
    await bot.handleModel(message(""), channel);
    const buttons = channel.sendWithButtons.mock.calls[0][2].flat();
    expect(buttons.map((b: any) => b.data)).toEqual(["model:claude:opus", "model:claude:sonnet"]);

    const session = bot.getSessionManager().getActiveSession("42");
    bot.getSessionManager().setEngine(session.sessionId, "codex");
    const stale = press("model:claude:opus");
    await callbacks.get("model")!(stale);
    expect(stale.editMessageText.mock.calls[0][0]).toBe("This menu is for CLAUDE; send /model again.");
    expect(session.model).toBeUndefined();
    expect(session.engineModels.codex).toBeUndefined();

    const staleEffort = press("effort:claude:high");
    await callbacks.get("effort")!(staleEffort);
    expect(staleEffort.editMessageText.mock.calls[0][0]).toBe("This menu is for CLAUDE; send /effort again.");
    expect(session.effort).toBeUndefined();

    // A menu of the engine the session is on works, as does a button from before menus named their engine
    await callbacks.get("model")!(press("model:codex:gpt-5"));
    expect(session.model).toBe("gpt-5");
    await callbacks.get("model")!(press("model:gpt-5-mini"));
    expect(session.model).toBe("gpt-5-mini");
    await callbacks.get("effort")!(press("effort:codex:high"));
    expect(session.effort).toBe("high");
  });

  it("keep their buttons within Telegram's 64 bytes", async () => {
    const { bot, channel, engineManager } = makeBot();
    const long = `provider/${"x".repeat(48)}`;
    engineManager.getCapabilities.mockResolvedValue({ supportsEffort: false, efforts: [], models: [{ id: long, label: "Long" }, { id: "opus", label: "Opus" }] });
    await bot.handleModel(message(""), channel);
    const data: string[] = channel.sendWithButtons.mock.calls[0][2].flat().map((b: any) => b.data);
    expect(data).toEqual([`model:${long}`, "model:claude:opus"]);
    for (const d of data) expect(Buffer.byteLength(d)).toBeLessThanOrEqual(64);
  });

  it("take a model id typed in full for that model", async () => {
    const { bot, channel } = makeBot({ engine: "codex" });
    await bot.handleModel(message("gpt-5"), channel);
    expect(bot.getSessionManager().getActiveSession("42").model).toBe("gpt-5");
    await bot.handleModel(message("mini"), channel);
    expect(bot.getSessionManager().getActiveSession("42").model).toBe("gpt-5-mini");
  });
});

describe("a background job's follow-up that cannot be delivered", () => {
  const job = {
    id: "j1", seq: 1, title: "Download", botId: "bot1", chatId: "42", channelType: "telegram", isGroup: false, command: "true",
    status: "succeeded", exitCode: 0, requester: { senderId: "u1", senderName: "Alice" }, originMessageId: "101",
  };
  const networkDown = () => Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });

  it("stays pending on a network failure, and is sent again without asking the agent twice", async () => {
    const { bot, channel, engineManager, texts } = makeBot({}, () => reply("The download is complete."));
    bot.jobManager = { readLog: () => "", logPath: () => "/tmp/log" };
    channel.send.mockRejectedValueOnce(networkDown());
    expect(await bot.handleJobFinished(job)).toBe("pending");
    expect(texts()).toEqual(["The download is complete."]);

    expect(await bot.handleJobFinished(job)).toBe("done");
    expect(engineManager.sendMessage).toHaveBeenCalledTimes(1);
    expect(texts().at(-1)).toBe("The download is complete.");
    const turns = bot.getSessionManager().getActiveSession("42").turns;
    expect(turns.map((t: any) => t.role)).toEqual(["system", "assistant"]);
  });

  it("tells the chat how the job ended when the follow-up fails for another reason", async () => {
    const { bot, channel, texts } = makeBot({}, () => reply("The download is complete."));
    bot.jobManager = { readLog: () => "", logPath: () => "/tmp/log" };
    channel.send.mockRejectedValueOnce(new Error("Bad Request: message is too long"));
    expect(await bot.handleJobFinished(job)).toBe("failed");
    expect(texts().at(-1)).toBe('Background job #1 "Download" succeeded.\n(Follow-up failed: Bad Request: message is too long)');
  });

  it("tells the chat about a job stopped from the dashboard, and nothing about one stopped in the chat", async () => {
    const { bot, engineManager, texts } = makeBot();
    expect(await bot.handleJobFinished({ ...job, status: "cancelled", cancelledVia: "chat" })).toBe("skipped");
    expect(texts()).toEqual([]);
    expect(await bot.handleJobFinished({ ...job, status: "cancelled", cancelledVia: "dashboard" })).toBe("skipped");
    expect(texts()).toEqual(['Background job #1 "Download" was stopped from the dashboard.']);
    expect(engineManager.sendMessage).not.toHaveBeenCalled();
  });
});

describe("the group context cursor", () => {
  it("only moves forward", () => {
    expect(laterMessageId(undefined, "150")).toBe("150");
    expect(laterMessageId("200", "250")).toBe("250");
    expect(laterMessageId("200", "150")).toBe("200");
    expect(laterMessageId("99999999999999999999", "100000000000000000000")).toBe("100000000000000000000");
    // Ids that are not numbers cannot be compared
    expect(laterMessageId("msg-200", "msg-150")).toBe("msg-150");
  });

  it("stays where it is when a button on an older message starts a turn", async () => {
    const { bot, channel } = makeBot();
    const group = { chatId: "-100", isGroup: true };
    await bot.handleMessage(message("hello", { ...group, messageId: "200" }), channel);
    const session = bot.getSessionManager().getActiveSession("-100");
    expect(session.lastContextMessageId).toBe("200");
    await bot.handleMessage(message("Yes", { ...group, messageId: "150" }), channel);
    expect(session.lastContextMessageId).toBe("200");
    await bot.handleMessage(message("more", { ...group, messageId: "210" }), channel);
    expect(session.lastContextMessageId).toBe("210");
  });
});

describe("a session created by a command", () => {
  it.each([
    ["/status", (bot: any, channel: any) => bot.handleStatus(message(""), channel)],
    ["/model", (bot: any, channel: any) => bot.handleModel(message(""), channel)],
    ["/engine", (bot: any, channel: any) => bot.handleEngine(message(""), channel)],
    ["/effort", (bot: any, channel: any) => bot.handleEffort(message(""), channel)],
    ["/title", (bot: any, channel: any) => bot.handleTitle(message(""), channel)],
    ["/btw", (bot: any, channel: any) => bot.handleBtw(message("what?"), channel)],
  ])("gets the bot's model and effort when %s comes first", async (_name, command) => {
    const { bot, channel } = makeBot({ model: "opus", effort: "high" });
    await command(bot, channel);
    const session = bot.getSessionManager().getActiveSession("42");
    expect(session).toMatchObject({ model: "opus", effort: "high", isGroup: false });

    await bot.handleNew(message(""), channel);
    expect(bot.getSessionManager().getActiveSession("42")).toMatchObject({ sessionNum: 2, model: "opus", effort: "high" });
  });

  it("gets them from a button press too", async () => {
    const { bot, channel, callbacks } = makeBot({ model: "opus", effort: "high" });
    bot.registerCallbacks(channel, "telegram");
    await callbacks.get("effort")!(press("effort:claude:low"));
    expect(bot.getSessionManager().getActiveSession("42")).toMatchObject({ model: "opus", effort: "low", isGroup: false });
  });
});

describe("commands", () => {
  it("answer /help only to those who may use the bot", async () => {
    const { bot, channel, texts } = makeBot({ groupPolicy: "disabled", dmPolicy: "allowlist", allowFrom: ["owner"] });
    await bot.handleHelp(message("", { chatId: "-100", isGroup: true }), channel);
    await bot.handleHelp(message(""), channel);
    expect(texts()).toEqual([]);
    await bot.handleHelp(message("", { senderId: "owner" }), channel);
    expect(texts()).toHaveLength(1);
  });

  it("send someone who still has to pair their code, whatever they wrote", async () => {
    const { bot, channel } = makeBot({ dmPolicy: "pairing" });
    await bot.handleStatus(message(""), channel);
    // Said once, not under everything they write in the next minute
    await bot.handleNew(message(""), channel);
    await bot.handleMessage(message("hi"), channel);
    expect(channel.send).toHaveBeenCalledTimes(1);
    const [{ code }] = bot.getPendingPairings();
    for (const [sent] of channel.send.mock.calls) {
      // Formatted, not with the asterisks and backticks showing
      expect(sent.parseMode).toBe("HTML");
      expect(sent.text).toContain(`<code>pa pairing approve ${code}</code>`);
      expect(sent.text).not.toContain("*");
      expect(sent.text).toContain("The code is valid for 1 hour.");
    }
    expect(bot.getSessionManager().list("42")).toEqual([]);
  });

  it("pass over a stranger's command in a group, which may be meant for another bot there", async () => {
    const { bot, channel } = makeBot({ groupPolicy: "pairing" });
    const inGroup = (text: string) => message(text, { chatId: "-100", isGroup: true });
    await bot.handleStatus(inGroup(""), channel);
    await bot.handleNew(inGroup(""), channel);
    await bot.handleHelp(inGroup(""), channel, true);
    expect(channel.send).not.toHaveBeenCalled();
    expect(bot.getPendingPairings()).toEqual([]);
    // A message addressed to the bot, and /start, still get the code
    await bot.handleMessage(inGroup("hi"), channel);
    expect(channel.send).toHaveBeenCalledTimes(1);
    expect(bot.getPendingPairings()).toHaveLength(1);
  });

  it("answer an empty /queue and /btw with how to use them", async () => {
    const { bot, channel, engineManager } = makeBot();
    await bot.handleMessage(message(""), channel, { queue: true });
    await bot.handleBtw(message(""), channel);
    const sent = channel.send.mock.calls.map((c) => c[0]);
    expect(sent[0].text).toContain("Usage: <code>/queue &lt;message&gt;</code>");
    expect(sent[1].text).toBe("Usage: <code>/btw &lt;question&gt;</code>");
    expect(engineManager.sendMessage).not.toHaveBeenCalled();

    // On Discord an empty /queue is not a message the bot could not read
    const discord = { ...channel, type: "discord", send: vi.fn(async (_msg: any) => "1") };
    await bot.handleMessage(message("", { channelType: "discord" }), discord, { queue: true });
    expect(discord.send.mock.calls[0][0].text).toContain("Usage: `/queue <message>`");
    expect(discord.send).toHaveBeenCalledTimes(1);
  });

  it("make the first /new of a chat its session #1", async () => {
    const { bot, channel, texts } = makeBot({ model: "opus" });
    await bot.handleNew(message("codex"), channel);
    expect(texts().at(-1)).toBe("New session started: Session #1 [CODEX]");
    expect(bot.getSessionManager().list("42")).toHaveLength(1);

    await bot.handleNew(message("Tax return"), channel);
    expect(texts().at(-1)).toBe("New session started: Session #2 [CODEX] (Tax return)");
    expect(bot.getSessionManager().list("42")).toHaveLength(2);

    const other = makeBot({ botId: "bot2" });
    await other.bot.handleNew(message("Holiday plans"), other.channel);
    expect(other.texts().at(-1)).toBe("New session started: Session #1 [CLAUDE] (Holiday plans)");
  });

  it("say when a session or an engine does not exist", async () => {
    const { bot, channel } = makeBot();
    await bot.handleMessage(message("hi"), channel);
    await bot.handleSessions(message("99"), channel);
    expect(channel.sendWithButtons.mock.calls.at(-1)![1]).toMatch(/^No session #99\.\nSessions:/);
    await bot.handleSessions(message(""), channel);
    expect(channel.sendWithButtons.mock.calls.at(-1)![1]).toMatch(/^Sessions:/);
    await bot.handleEngine(message("foo"), channel);
    expect(channel.sendWithButtons.mock.calls.at(-1)![1]).toMatch(/^Unknown engine `foo`\.\nCurrent engine/);
    await bot.handleEngine(message(""), channel);
    expect(channel.sendWithButtons.mock.calls.at(-1)![1]).toMatch(/^Current engine/);
  });

  it("describe themselves as they work, per platform", async () => {
    const { bot, channel, texts } = makeBot();
    await bot.handleHelp(message(""), channel);
    expect(texts()[0]).toContain("`/effort [level]`");
    expect(texts()[0]).not.toContain("low|med|high");
    expect(texts()[0]).toContain("`/new [engine|title]`");
    expect(texts()[0]).toContain("On Telegram, every topic");
    await bot.handleHelp(message("", { channelType: "discord" }), channel);
    expect(texts()[1]).not.toContain("On Telegram");
    expect(texts()[1]).toContain("start coding!_");
  });

  it("show the session's folder in /status before any engine runs", async () => {
    const { bot, channel, texts } = makeBot();
    await bot.handleStatus(message(""), channel);
    const session = bot.getSessionManager().getActiveSession("42");
    expect(texts()[0]).toContain(`Workspace: \`${join(dataDir, "workspaces", "bot1", `42_${session.sessionId}`)}\``);
  });
});

describe("/cron", () => {
  const task = (id: string, name: string) => ({
    id, name, botId: "bot1", chatId: "-100", channelType: "telegram", isGroup: true, prompt: "p", enabled: true,
    schedule: { kind: "cron", expr: "0 8 * * *", tz: "UTC" }, createdBy: { via: "command" }, createdAt: 1, updatedAt: 1,
    state: { runCount: 0, consecutiveFailures: 0 },
  });

  function withScheduler(config: Record<string, unknown> = {}, enabled = true) {
    const made = makeBot({ groupPolicy: "pairing", allowFrom: ["owner"], groups: { "-100": { enabled: true } }, ...config });
    const jobs = new Map([["a1", task("a1", "Digest")], ["b2", task("b2", "Backup")]]);
    const scheduler = {
      list: () => [...jobs.values()],
      get: (id: string) => jobs.get(id),
      remove: vi.fn((id: string) => jobs.delete(id)),
      create: vi.fn(() => ({ job: task("c3", "New") })),
      update: vi.fn(),
      runNow: vi.fn(() => ({ ok: true })),
      isRunning: () => false,
      timezone: () => "UTC",
      settings: () => ({ enabled }),
    };
    made.bot.scheduler = scheduler;
    made.bot.registerCallbacks(made.channel, "telegram");
    return { ...made, scheduler, jobs };
  }
  const inGroup = (text: string, senderId = "owner") => message(text, { chatId: "-100", isGroup: true, senderId });
  const pressInGroup = (data: string, senderId = "owner") =>
    press(data, { chatId: -100, from: { id: senderId }, callbackQuery: { data, message: { chat: { id: -100, type: "supergroup" } } } });

  it("deletes from the list by task, after asking once", async () => {
    const { bot, channel, callbacks, scheduler } = withScheduler();
    await bot.handleCron(inGroup(""), channel);
    const [, listText, rows] = channel.sendWithButtons.mock.calls[0];
    expect(rows[0].map((b: any) => b.data)).toEqual(["cron:run:a1", "cron:pause:a1", "cron:del:a1"]);
    expect(rows[1][2]).toEqual({ text: "Delete #2", data: "cron:del:b2" });
    for (const row of rows) expect(row.length).toBeLessThanOrEqual(5);
    expect(listText).not.toContain("/cron rm");

    const ask = pressInGroup("cron:del:b2");
    await callbacks.get("cron")!(ask);
    expect(scheduler.remove).not.toHaveBeenCalled();
    expect(ask.editMessageText).not.toHaveBeenCalled();
    const [chatId, question, confirm] = channel.sendWithButtons.mock.calls[1];
    expect(chatId).toBe("-100");
    expect(question).toBe('Delete "Backup"? It cannot be restored.');
    expect(confirm).toEqual([[{ text: "Yes, delete", data: "cron:delete:b2" }, { text: "Keep", data: "cron:keep:b2" }]]);

    const keep = pressInGroup("cron:keep:b2");
    await callbacks.get("cron")!(keep);
    expect(keep.editMessageText.mock.calls[0][0]).toBe('Kept "Backup".');
    expect(scheduler.remove).not.toHaveBeenCalled();

    const yes = pressInGroup("cron:delete:b2");
    await callbacks.get("cron")!(yes);
    expect(scheduler.remove).toHaveBeenCalledWith("b2");
    expect(yes.editMessageText.mock.calls[0][0]).toMatch(/^Deleted "Backup" \(/);

    // A second tap on the same question finds nothing left to delete
    const again = pressInGroup("cron:delete:b2");
    await callbacks.get("cron")!(again);
    expect(again.editMessageText.mock.calls[0][0]).toBe("That scheduled task no longer exists.");
  });

  it("names the task a typed /cron rm deleted", async () => {
    const { bot, channel, texts, scheduler } = withScheduler();
    await bot.handleCron(inGroup("rm 1"), channel);
    expect(scheduler.remove).toHaveBeenCalledWith("a1");
    expect(texts().at(-1)).toMatch(/^Deleted "Digest" \(.+\)\.$/);
  });

  it("leaves the delete buttons out where Discord has no room for them", async () => {
    const { bot, channel, jobs } = withScheduler();
    for (let i = 0; i < 8; i++) jobs.set(`x${i}`, task(`x${i}`, `Task ${i}`));
    const discord = { ...channel, type: "discord", sendWithButtons: vi.fn(async (_c: string, _t: string, _b: any[][]) => "1") };
    await bot.sendCronList("-100", discord);
    const [, text, rows] = discord.sendWithButtons.mock.calls[0];
    expect(rows.flat().some((b: any) => b.data.startsWith("cron:del:"))).toBe(false);
    expect(text).toContain("Delete with `/cron rm <number>`.");
  });

  it("tells someone who may not manage tasks how to become one who may", async () => {
    const { bot, channel, callbacks, texts, scheduler } = withScheduler();
    const denied = "Only authorized users can manage scheduled tasks in this chat. Ask the owner to add your id member to allowFrom.";
    await bot.handleCron(inGroup("rm 1", "member"), channel);
    expect(texts().at(-1)).toBe(denied);
    const tap = pressInGroup("cron:delete:a1", "member");
    await callbacks.get("cron")!(tap);
    expect(tap.editMessageText.mock.calls[0][0]).toBe(denied);
    expect(scheduler.remove).not.toHaveBeenCalled();
  });

  it("refuses new tasks while the scheduler is turned off, and says so in the list", async () => {
    const { bot, channel, texts, scheduler } = withScheduler({}, false);
    await bot.handleCron(inGroup("add 0 8 * * * | news"), channel);
    expect(texts().at(-1)).toBe("Scheduled tasks are turned off (`scheduler.enabled: false`).");
    expect(scheduler.create).not.toHaveBeenCalled();
    await bot.handleCron(inGroup(""), channel);
    expect(channel.sendWithButtons.mock.calls[0][1]).toMatch(/^⚠️ Scheduled tasks are turned off/);

    const on = withScheduler();
    await on.bot.handleCron(inGroup("add 0 8 * * * | news"), on.channel);
    expect(on.scheduler.create).toHaveBeenCalled();
    await on.bot.handleCron(inGroup(""), on.channel);
    expect(on.channel.sendWithButtons.mock.calls[0][1]).toMatch(/^\*Scheduled tasks\*/);
  });
});

describe("attachments", () => {
  const photo = { attachments: [{ type: "photo" as const, fileId: "f1", fileName: "a.png" }] };

  it("are downloaded once however often they are asked about", async () => {
    const { bot, channel, engineManager } = makeBot();
    await bot.handleMessage(message("what is this?", photo), channel);
    await bot.handleMessage(message("and this part?", { messageId: "2", replyAttachments: photo.attachments }), channel);
    expect(channel.downloadFile).toHaveBeenCalledTimes(1);
    const path = /\[Attached photo: (.+)\]/.exec(engineManager.sendMessage.mock.calls[0][1])![1];
    expect(engineManager.sendMessage.mock.calls[1][1]).toContain(`[Attached photo: ${path}]`);

    // A copy that is gone is fetched again; another chat gets its own
    rmSync(path);
    await bot.handleMessage(message("once more", { messageId: "3", ...photo }), channel);
    expect(channel.downloadFile).toHaveBeenCalledTimes(2);
    await bot.handleMessage(message("elsewhere", { chatId: "43", ...photo }), channel);
    expect(channel.downloadFile).toHaveBeenCalledTimes(3);
  });

  it("are downloaded once when a message cannot join the running turn", async () => {
    const { bot, channel } = makeBot();
    // A turn that is not in the engine yet takes no messages, so this one waits for a turn of its own
    bot.turnSenders.set("42", { senderId: "u1", senderName: "Alice", messageId: "0", sessionId: bot.getSessionManager().resolve({ chatId: "42", channelType: "telegram" }).sessionId, engine: "claude", jobsStarted: 0, messageIds: new Set(["0"]) });
    bot.busyChats.add("42");
    await bot.handleMessage(message("look", photo), channel);
    expect(channel.downloadFile).toHaveBeenCalledTimes(1);
  });

  it("are deleted two weeks after they arrived", async () => {
    const { bot } = makeBot();
    const dir = join(dataDir, "downloads", "bot1", "42");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "old.png"), "x");
    writeFileSync(join(dir, "new.png"), "x");
    const longAgo = new Date(Date.now() - 15 * 24 * 60 * 60 * 1000);
    utimesSync(join(dir, "old.png"), longAgo, longAgo);
    await bot.pruneDownloads();
    expect(existsSync(join(dir, "old.png"))).toBe(false);
    expect(existsSync(join(dir, "new.png"))).toBe(true);

    // A bot that never downloaded anything has no folder to look through
    await expect(makeBot({ botId: "bot2" }).bot.pruneDownloads()).resolves.toBeUndefined();
  });
});

describe("saving and stopping", () => {
  it("delivers the answer even if the session cannot be saved", async () => {
    const { bot, channel, texts } = makeBot();
    bot.getSessionManager().flush = vi.fn(async () => { throw new Error("ENOSPC: no space left on device"); });
    await bot.handleMessage(message("hi"), channel);
    expect(texts()).toEqual(["ok"]);
  });

  it("saves the sessions and stops Discord even if Telegram cannot be stopped", async () => {
    const { bot } = makeBot();
    const flushAll = vi.fn(async () => {});
    bot.getSessionManager().flushAll = flushAll;
    bot.telegram = { stop: vi.fn(async () => { throw new Error("network down"); }) };
    bot.discord = { stop: vi.fn(async () => {}) };
    await expect(bot.stop()).rejects.toThrow("network down");
    expect(bot.discord.stop).toHaveBeenCalled();
    expect(flushAll).toHaveBeenCalled();
  });

  it("saves every chat it can when one cannot be written", async () => {
    const saved: string[] = [];
    const store = {
      listChatIds: () => [],
      save: (state: any) => {
        if (state.chatId === "a") throw new Error("EACCES");
        saved.push(state.chatId);
      },
    };
    const sessions = new SessionManager(store as any);
    for (const chatId of ["a", "b", "c"]) sessions.resolve({ chatId, channelType: "telegram" });
    await expect(sessions.flushAll()).rejects.toThrow("EACCES");
    expect(saved).toEqual(["b", "c"]);
  });
});

describe("what a scheduled task posted", () => {
  const job: any = {
    id: "abc123", name: "AI digest", botId: "bot1", chatId: "42", channelType: "telegram", isGroup: false, prompt: "Summarize AI news",
    schedule: { kind: "cron", expr: "0 8 * * *", tz: "UTC" }, enabled: true, createdBy: { senderId: "42", senderName: "User", via: "agent" },
    createdAt: 1, updatedAt: 1, state: { runCount: 1, consecutiveFailures: 0 },
  };
  const run: any = { runNum: 1, trigger: "schedule", scheduledAt: 1, startedAt: 1, timeoutMs: 60_000 };
  const scheduled = (text: string) => async function* (_prompt: string, session: any): AsyncGenerator<EngineEvent> {
    yield { type: "text", text: session.sessionId.startsWith("cron-") ? text : "Sure." };
    yield { type: "result" };
  };

  it("reaches the chat's session with its next message, once", async () => {
    const { bot, channel, engineManager } = makeBot({}, scheduled("1. Models\n2. Chips"));
    await bot.handleMessage(message("hello"), channel);
    expect(await bot.runScheduledTask(job, run)).toEqual({ status: "ok", output: "1. Models\n2. Chips" });
    const session = bot.getSessionManager().getActiveSession("42");
    expect(session.turns.at(-1)).toEqual(expect.objectContaining({ role: "system", text: '[Scheduled task "AI digest" posted]\n1. Models\n2. Chips' }));

    await bot.handleMessage(message("expand on the second item", { messageId: "2" }), channel);
    const prompts = engineManager.sendMessage.mock.calls.filter((c) => !c[0].sessionId.startsWith("cron-")).map((c) => c[1] as string);
    expect(prompts[1]).toContain('[Scheduled task "AI digest" posted]\n1. Models\n2. Chips');
    expect(prompts[1].indexOf("Scheduled task")).toBeLessThan(prompts[1].indexOf("expand on the second item"));

    await bot.handleMessage(message("thanks", { messageId: "3" }), channel);
    expect(engineManager.sendMessage.mock.calls.at(-1)![1]).not.toContain("Scheduled task");
  });

  it("does not push the conversation out of the session's history, however often a task posts", async () => {
    const { bot, channel } = makeBot({}, scheduled("tick"));
    await bot.handleMessage(message("hello"), channel);
    for (let i = 0; i < 60; i++) await bot.runScheduledTask(job, { ...run, runNum: i + 1 });
    const turns = bot.getSessionManager().getActiveSession("42").turns;
    expect(turns.filter((t: any) => t.role === "system")).toHaveLength(3);
    expect(turns.map((t: any) => t.role).slice(0, 2)).toEqual(["user", "assistant"]);
  });

  it("is shortened when long, and not carried when nothing was posted", async () => {
    const { bot, channel, engineManager } = makeBot({}, scheduled("x".repeat(5000)));
    await bot.handleMessage(message("hello"), channel);
    await bot.runScheduledTask(job, run);
    const session = bot.getSessionManager().getActiveSession("42");
    expect(session.turns.at(-1).text.length).toBeLessThan(2100);
    expect(session.turns.at(-1).text).toContain("[shortened]");

    const silent = makeBot({}, scheduled("Nothing new. [SILENT]"));
    await silent.bot.handleMessage(message("hello"), silent.channel);
    expect((await silent.bot.runScheduledTask(job, run)).status).toBe("silent");
    expect(silent.bot.getSessionManager().getActiveSession("42").turns.at(-1).role).toBe("assistant");
    expect(engineManager.sendMessage).toHaveBeenCalledTimes(2);
  });

  it("is carried too when it came while a turn was running", async () => {
    const engine = gated();
    const { bot, channel, engineManager } = makeBot({}, async function* (prompt, session) {
      if (session.sessionId.startsWith("cron-")) yield* reply("Digest body");
      else yield* engine.events(prompt, session);
    });
    const turn = bot.handleMessage(message("job-long"), channel);
    await engine.waitFor("job-long");
    await bot.runScheduledTask(job, run);
    engine.release("job-long");
    await turn;

    const next = bot.handleMessage(message("job-next", { messageId: "2" }), channel);
    await engine.waitFor("job-next");
    expect(engineManager.sendMessage.mock.calls.at(-1)![1]).toContain("Digest body");
    engine.release("job-next");
    await next;
  });

  it("is a failure of the delivery, not of the task, when the chat cannot be reached", async () => {
    const { bot, channel } = makeBot({}, scheduled("Digest body"));
    channel.send.mockRejectedValueOnce(new Error("Discord is not connected"));
    expect(await bot.runScheduledTask(job, run)).toEqual({
      status: "error", error: "Could not deliver the result: Discord is not connected", output: "Digest body", transient: true,
    });
  });
});

describe("buttons under a reply", () => {
  it("count only for those who may message the bot", () => {
    const bot = new BotInstance({
      botConfig: {
        name: "b", channel: "telegram", botId: "b9", engine: "claude", extraArgs: [], token: "12345:secret", discordToken: "discord-token",
        dmPolicy: "allowlist", groupPolicy: "open", guildPolicy: "open", allowFrom: ["owner"], groups: {}, guilds: {}, followUp: "steer",
      } as any,
      gatewayConfig: {} as any, engineManager: {} as any, messageStore: {} as any, dataDir, log: pino({ level: "silent" }),
    }) as any;
    for (const allowed of [bot.telegram.buttonAccess, bot.discord.buttonGuard]) {
      expect(allowed(message("Yes", { senderId: "owner" }))).toBe(true);
      expect(allowed(message("Yes", { senderId: "stranger" }))).toBe(false);
    }
  });
});
