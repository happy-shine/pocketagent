import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Api, GrammyError, HttpError } from "grammy";
import pino from "pino";
import { BotInstance } from "../bot/bot-instance.js";
import { DiscordAdapter } from "../channels/discord/adapter.js";
import { TelegramAdapter } from "../channels/telegram/adapter.js";
import { formatTelegramReply, needsRich, richMessageText, toRichHtml } from "../channels/telegram/rich.js";
import type { EngineEvent } from "../engines/types.js";
import { parseTitle } from "../memory/auto.js";
import { ProgressTracker } from "../progress/progress.js";
import { SessionManager } from "../sessions/manager.js";
import { SessionStore } from "../sessions/store.js";
import { cleanTitle, sessionLabel, titleFromMessage } from "../sessions/title.js";
import { serializeError } from "../util/log-error.js";
import { isNetworkError, retryNetwork } from "../util/net-error.js";

const log = pino({ level: "silent" });
const networkError = () => new HttpError("Network request for 'sendMessage' failed!", Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }));
const refused = (description: string) => new GrammyError("Call failed", { ok: false, error_code: 400, description }, "sendMessage", {});

afterEach(() => void vi.useRealTimers());

describe("rich messages", () => {
  const table = "| Name | Price |\n|:--|--:|\n| <b>AAPL</b> | a &lt; b |\n| `x|y` | **5** |";

  it("are used only where a normal message falls short", () => {
    expect(needsRich("**bold**\n- a\n- b")).toBe(false);
    expect(needsRich("```\n| a | b |\n|---|---|\n```")).toBe(false);
    expect(needsRich("a | b\n---\nc")).toBe(false);
    expect(needsRich(table)).toBe(true);
    expect(needsRich("x".repeat(4097))).toBe(true);
    expect(formatTelegramReply("hello", { rich: true }).rich).toBeUndefined();
    expect(formatTelegramReply(table).rich).toBeUndefined();
  });

  it("turn a table into a real one, with an aligned copy for a normal message", () => {
    const reply = formatTelegramReply(`Look:\n\n${table}`, { rich: true, footer: "Context" });
    expect(reply.rich).toBe(
      '<p>Look:</p><table bordered striped><tr><th>Name</th><th align="right">Price</th></tr>' +
        '<tr><td><b>AAPL</b></td><td align="right">a &lt; b</td></tr>' +
        '<tr><td><code>x|y</code></td><td align="right"><b>5</b></td></tr></table><footer>Context</footer>',
    );
    expect(reply.text).toContain("<pre>Name  Price\n----  -----\nAAPL  a &lt; b\nx|y   5</pre>");
  });

  it("keep foldable sections, with code in them as it is", () => {
    const text = "<details>\n<summary>Log</summary>\n\n- one\n  - two\n\n```sh\necho <details>\n```\n</details>\nDone";
    expect(toRichHtml(text)).toBe(
      '<details><summary>Log</summary><ul><li>one<ul><li>two</li></ul></li></ul><pre><code class="language-sh">echo &lt;details&gt;</code></pre></details><p>Done</p>',
    );
    expect(formatTelegramReply(text).text).toContain("<b>Log</b>\n<blockquote expandable>• one");
  });

  it("are given up for markup that would come out broken", () => {
    expect(toRichHtml("<b>spans\n\nparagraphs</b>\n\n| a |\n|---|\n| b |")).toBeNull();
    expect(toRichHtml(`|${"a|".repeat(21)}\n|${"-|".repeat(21)}`)).toBeNull();
    expect(toRichHtml("word ".repeat(8000))).toBeNull();
  });

  it("can be read back when somebody replies to one", () => {
    expect(richMessageText({ blocks: [
      { type: "paragraph", text: ["See ", { type: "bold", text: "this" }] },
      { type: "table", cells: [[{ text: "a" }, { text: "b" }]] },
      { type: "details", summary: "More", blocks: [{ type: "list", items: [{ label: "1.", blocks: [{ type: "paragraph", text: "x" }] }] }] },
    ] })).toBe("See this\na | b\nMore\n1. x");
  });
});

describe("sending on a bad network", () => {
  it("tells network errors from refusals, and logs the cause without the token", () => {
    expect(isNetworkError(networkError())).toBe(true);
    expect(isNetworkError(refused("chat not found"))).toBe(false);
    const logged = serializeError(new Error("request to https://api.telegram.org/bot123456:AAbbccddeeffgghhiijjkkll/getMe failed")) as any;
    expect(logged.message).toBe("request to https://api.telegram.org/bot<token>/getMe failed");
    expect((serializeError(networkError()) as any).cause).toBe("read ECONNRESET");
  });

  it("gives up after a few tries, and later when the message matters", async () => {
    vi.useFakeTimers();
    for (const [persistent, tries] of [[false, 4], [true, 12]] as const) {
      const run = vi.fn(async () => { throw networkError(); });
      const done = expect(retryNetwork(run, { persistent })).rejects.toThrow("Network request");
      await vi.runAllTimersAsync();
      await done;
      expect(run).toHaveBeenCalledTimes(tries);
    }
  });

  function telegram() {
    const adapter = new TelegramAdapter("12345:secret", log);
    const sent: any[] = [];
    const api: any = {
      sendMessage: vi.fn(async (_chat: string, text: string, opts: any) => { sent.push({ text, ...opts }); return { message_id: sent.length }; }),
      sendRichMessage: vi.fn(async (_chat: string, rich: any, opts: any) => { sent.push({ rich, ...opts }); return { message_id: sent.length }; }),
      sendMessageDraft: vi.fn(async () => true),
      sendRichMessageDraft: vi.fn(async () => true),
      deleteMessage: vi.fn(async () => true),
      editMessageText: vi.fn(async () => true),
    };
    (adapter as any).bot.api = api;
    return { adapter, api, sent };
  }

  it("sends an answer again until it arrives, but not a progress card", async () => {
    vi.useFakeTimers();
    const { adapter, api } = telegram();
    api.sendMessage.mockRejectedValueOnce(networkError()).mockRejectedValueOnce(networkError());
    const sent = adapter.send({ chatId: "42", text: "answer", important: true });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await sent).toBe("1");
    expect(api.sendMessage).toHaveBeenCalledTimes(3);
    api.sendMessage.mockRejectedValueOnce(networkError());
    await expect(adapter.send({ chatId: "42", text: "card", transient: true })).rejects.toThrow();
    expect(api.sendMessage).toHaveBeenCalledTimes(4);
  });

  it("posts to the topic a task belongs to, to the chat once that is gone, and names only unnamed topics", async () => {
    const calls: any[] = [];
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const { message_thread_id: thread, name } = JSON.parse(body || "{}");
        calls.push([req.url!.split("/").pop(), thread, ...(name ? [name] : [])]);
        res.end(JSON.stringify(thread === 9
          ? { ok: false, error_code: 400, description: "Bad Request: message thread not found" }
          : { ok: true, result: { message_id: 1 } }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const adapter = new TelegramAdapter("12345:secret", log);
      const bot = (adapter as any).bot;
      bot.botInfo = { id: 1, is_bot: true, first_name: "b", username: "b" };
      const api = new Api("12345:secret", { apiRoot: `http://127.0.0.1:${(server.address() as AddressInfo).port}` });
      api.config.use(...bot.api.config.installedTransformers());
      bot.api = api;

      const post = () => adapter.send({ chatId: "-100", text: "x" });
      await adapter.inThread("-100", "7", post);
      // Started from a topic, but not about it
      await adapter.inThread("-100", "7", () => adapter.inThread("-100", undefined, post));
      await adapter.inThread("-100", "9", post);
      expect(calls.splice(0)).toEqual([["sendMessage", 7], ["sendMessage", undefined], ["sendMessage", 9], ["sendMessage", undefined]]);

      const created = (threadId: number, implicit: boolean) => bot.handleUpdate({ update_id: threadId, message: {
        message_id: threadId, date: 1, chat: { id: -100, type: "supergroup", title: "G" }, from: { id: 5, is_bot: false, first_name: "U" },
        message_thread_id: threadId, is_topic_message: true, forum_topic_created: { name: "x", icon_color: 1, ...(implicit ? { is_name_implicit: true } : {}) },
      } });
      await created(7, true);
      await created(8, false);
      await adapter.nameThread("-100", "7", "Export");
      await adapter.nameThread("-100", "7", "Again");
      await adapter.nameThread("-100", "8", "Mine");
      expect(calls).toEqual([["editForumTopic", 7, "Export"]]);
    } finally {
      server.close();
    }
  });

  it("makes one sound per reply and none for a card", async () => {
    const { adapter, sent } = telegram();
    await adapter.send({ chatId: "42", text: "line\n".repeat(1500) });
    await adapter.send({ chatId: "42", text: "card", transient: true });
    expect(sent.map((m) => Boolean(m.disable_notification))).toEqual([false, true, true]);
  });

  it("falls back to a normal message when Telegram refuses the rich one", async () => {
    const { adapter, api, sent } = telegram();
    const message = { chatId: "42", buttons: ["Yes"], ...formatTelegramReply("| a |\n|---|\n| b |", { rich: true }) };
    await adapter.send(message);
    expect(sent[0]).toMatchObject({ rich: { html: expect.stringContaining("<table") }, reply_markup: { inline_keyboard: [[{ text: "Yes" }]] } });
    api.sendRichMessage.mockRejectedValueOnce(refused("Bad Request: unsupported"));
    await adapter.send(message);
    expect(sent[1].text).toContain("<pre>a\n-\nb</pre>");
  });

  it("sends drafts to private chats, as plain text when a tag is still open", async () => {
    const { adapter, api } = telegram();
    expect(adapter.canDraft("42")).toBe(true);
    expect(adapter.canDraft("-1001")).toBe(false);
    api.sendMessageDraft.mockRejectedValueOnce(refused("Bad Request: can't parse entities"));
    await adapter.sendDraft("42", 7, { text: "<b>a", parseMode: "HTML", plainFallback: "a" });
    expect(api.sendMessageDraft.mock.calls.map((c: any[]) => [c[0], c[1], c[2], c[3].parse_mode])).toEqual([[42, 7, "<b>a", "HTML"], [42, 7, "a", undefined]]);
  });

  it("reports an answer Discord did not take, and sends status messages silently", async () => {
    const adapter = new DiscordAdapter("t", log);
    const send = vi.fn(async (_p: any) => ({ id: "9" }));
    (adapter as any).client = { channels: { fetch: async () => ({ isTextBased: () => true, send }) } };
    await adapter.send({ chatId: "1", text: "card", transient: true });
    await adapter.send({ chatId: "1", text: "answer", important: true });
    expect(send.mock.calls.map((c) => c[0].flags)).toEqual([4096, undefined]);
    send.mockRejectedValueOnce(new Error("Missing Permissions"));
    await expect(adapter.send({ chatId: "1", text: "answer", important: true })).rejects.toThrow();
  });
});

describe("a reply being written", () => {
  function chat(drafts: boolean, type = "telegram") {
    const log: Array<[string, string]> = [];
    let id = 0;
    const channel: any = {
      type,
      send: vi.fn(async (m: any) => { log.push([m.transient ? "card" : m.silent ? "silent" : "message", m.plainFallback ?? m.text]); return String(++id); }),
      editMessage: vi.fn(async (_c: string, _m: string, text: string, _b: any, _p: any, plain?: string) => void log.push(["edit", plain ?? text])),
      deleteMessage: vi.fn(async (_c: string, m: string) => void log.push(["delete", m])),
      ...(drafts ? { canDraft: () => true, sendDraft: vi.fn(async (_c: string, _d: number, m: any) => void log.push(["draft", m.plainFallback ?? m.text])) } : {}),
    };
    return { channel, log };
  }

  it("is shown as a draft in a private chat, then sent as a message", async () => {
    vi.useFakeTimers();
    const { channel, log } = chat(true);
    const tracker = new ProgressTracker(channel, "42", "1");
    tracker.start();
    await vi.advanceTimersByTimeAsync(100);
    tracker.toolStart("Bash", "ls");
    await vi.advanceTimersByTimeAsync(1600);
    tracker.previewText("The **ans");
    await vi.advanceTimersByTimeAsync(1600);
    tracker.appendText("The **answer**.\n[button: Yes", true);
    await vi.advanceTimersByTimeAsync(1600);
    await tracker.finish("The **answer**.", ["Yes"]);
    expect(log).toEqual([
      ["draft", "⋯ Thinking…"],
      ["draft", "⋯ $ Bash: ls"],
      ["draft", "The **ans"],
      ["draft", "The answer."],
      ["message", "The answer."],
    ]);
  });

  it("renews a draft during a long tool call, and uses a card where drafts are refused", async () => {
    vi.useFakeTimers();
    const { channel, log } = chat(true);
    const tracker = new ProgressTracker(channel, "42");
    tracker.start();
    tracker.toolStart("Bash", "sleep");
    await vi.advanceTimersByTimeAsync(60_000);
    const drafts = log.filter(([kind]) => kind === "draft").length;
    expect(drafts).toBeGreaterThan(3);
    expect(drafts).toBeLessThan(20);
    channel.sendDraft.mockRejectedValue(refused("Bad Request: not available"));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(log.at(-1)![0]).toBe("card");
    await tracker.discard();
    expect(log.at(-1)![0]).toBe("delete");
  });

  it("grows on the card in a group, within a message's length and with code blocks closed", async () => {
    vi.useFakeTimers();
    const { channel, log } = chat(false, "discord");
    const tracker = new ProgressTracker(channel, "c");
    tracker.start();
    tracker.appendText("Intro\n```js\n" + "let a = 1;\n".repeat(400), true);
    await vi.advanceTimersByTimeAsync(3100);
    const [kind, text] = log[0];
    expect(kind).toBe("card");
    expect(text.length).toBeLessThan(1900);
    expect(text.startsWith("…\n```\n")).toBe(true);
    expect(text.match(/```/g)).toHaveLength(2);
    await tracker.discard();
  });

  it("marks a line of the card once", async () => {
    vi.useFakeTimers();
    const { channel, log } = chat(false, "discord");
    const tracker = new ProgressTracker(channel, "c");
    tracker.start();
    tracker.thinking();
    await vi.advanceTimersByTimeAsync(1300);
    expect(log[0][1]).toMatch(/^[·✢✶✻✽] \w+…$/);
    tracker.toolStart("Bash", "ls");
    await vi.advanceTimersByTimeAsync(1300);
    expect(log.at(-1)![1]).toMatch(/^✓ \w+… \(\d\.\ds\)\n[·✢✶✻✽] \$ Bash: ls$/);
    await tracker.discard();
  });

  it("keeps up with the reply on Discord, with a typing notice and within its edit limit", async () => {
    vi.useFakeTimers();
    const { channel, log } = chat(false, "discord");
    channel.sendTyping = vi.fn(async () => {});
    const sentAt: number[] = [];
    const edit = channel.editMessage.getMockImplementation();
    channel.editMessage.mockImplementation(async (...args: any[]) => {
      sentAt.push(Date.now());
      await new Promise((r) => setTimeout(r, 250));
      return edit(...args);
    });
    const tracker = new ProgressTracker(channel, "c");
    tracker.start();
    expect(channel.sendTyping).toHaveBeenCalledTimes(1);
    tracker.thinking();
    await vi.advanceTimersByTimeAsync(1300);
    expect(log.map(([kind]) => kind)).toEqual(["card"]);
    // Two minutes in, the text still shows as fast as at the start
    await vi.advanceTimersByTimeAsync(120_000);
    sentAt.length = 0;
    for (let i = 1; i <= 100; i++) {
      tracker.previewText("word ".repeat(i));
      await vi.advanceTimersByTimeAsync(100);
    }
    expect(sentAt.length).toBeGreaterThanOrEqual(7);
    for (let i = 5; i < sentAt.length; i++) expect(sentAt[i] - sentAt[i - 5]).toBeGreaterThanOrEqual(5000);
    expect(channel.sendTyping.mock.calls.length).toBeGreaterThan(14);
    const finished = tracker.finish("Done");
    await vi.advanceTimersByTimeAsync(300);
    await finished;
    const typed = channel.sendTyping.mock.calls.length;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(channel.sendTyping).toHaveBeenCalledTimes(typed);
    expect(log.slice(-2).map(([kind]) => kind)).toEqual(["message", "delete"]);
  });

  it("does not show [SILENT], and nothing at all when turned off", async () => {
    vi.useFakeTimers();
    const { channel, log } = chat(true);
    const tracker = new ProgressTracker(channel, "42");
    tracker.start();
    tracker.appendText("[SIL", true);
    await vi.advanceTimersByTimeAsync(3000);
    await tracker.discard();
    const off = new ProgressTracker(channel, "42", undefined, { stream: false });
    off.start();
    off.appendText("secret", true);
    await vi.advanceTimersByTimeAsync(3100);
    await off.discard();
    expect(JSON.stringify(log)).not.toMatch(/SIL|secret/);
    expect(log.some(([kind]) => kind === "card")).toBe(true);
  });

  it("makes a sound at the end even when everything was said before the last tool call", async () => {
    vi.useFakeTimers();
    const { channel, log } = chat(false);
    const tracker = new ProgressTracker(channel, "42", "1");
    tracker.postInterim("Uploaded.");
    await vi.advanceTimersByTimeAsync(3100);
    await tracker.finishWithInterim();
    expect(log).toEqual([["silent", "Uploaded."], ["message", "Uploaded."], ["delete", "1"]]);
  });
});

describe("session titles", () => {
  it("come from the first message that says something", () => {
    expect(titleFromMessage("[In reply to Bob: x]\n@mybot 帮我把导出脚本改成 CSV\n还有别的")).toBe("帮我把导出脚本改成 CSV");
    expect(titleFromMessage("hi")).toBeUndefined();
    expect(titleFromMessage("看看 https://www.example.com/a/b?c=1 这个")).toBe("看看 example.com 这个");
    expect([...titleFromMessage("很长的标题".repeat(20))!].length).toBeLessThanOrEqual(40);
    expect(cleanTitle("「导出脚本」。")).toBe("导出脚本");
    expect(sessionLabel({ turns: [{ role: "user", text: "旧会话的第一句话" }] } as any)).toBe("旧会话的第一句话");
    expect(parseTitle('{"title": "导出\\"CSV\\"脚本", "memories": []}')).toBe('导出"CSV"脚本');
    expect(parseTitle('{"memories": []}')).toBeUndefined();
  });
});

describe("topics", () => {
  let dataDir: string;
  beforeEach(() => void (dataDir = mkdtempSync(join(tmpdir(), "pa-topics-"))));
  afterEach(() => rmSync(dataDir, { recursive: true, force: true }));

  it("have sessions of their own that survive a restart and start with the chat's engine", async () => {
    const store = new SessionStore(dataDir);
    const manager = new SessionManager(store);
    const main = manager.resolve({ chatId: "-100", channelType: "telegram", defaultEngine: "claude" });
    manager.setEngine(main.sessionId, "codex");
    manager.setModel(main.sessionId, "big");
    const topic = manager.resolve({ chatId: "-100:7", channelType: "telegram", defaultEngine: "claude", defaultModel: "opus" });
    expect(topic).toMatchObject({ chatId: "-100", threadId: "7", activeEngine: "codex", engineModels: { codex: "big" } });
    expect(topic.sessionId).not.toBe(main.sessionId);
    manager.setEngine(topic.sessionId, "agy");
    await manager.flushAll();

    const again = new SessionManager(store);
    again.loadAll();
    expect(again.getActiveSession("-100:7")).toMatchObject({ sessionId: topic.sessionId, activeEngine: "agy" });
    expect(again.getActiveSession("-100")).toMatchObject({ sessionId: main.sessionId, activeEngine: "codex" });
  });

  it("run side by side, each with its own turn", async () => {
    const gates = new Map<string, () => void>();
    const running: string[] = [];
    const engineManager = {
      sendMessage: vi.fn(async function* (_session: any, prompt: string): AsyncGenerator<EngineEvent> {
        const name = /job-\w/.exec(prompt)![0];
        running.push(name);
        await new Promise<void>((resolve) => gates.set(name, resolve));
        yield { type: "text", text: `done ${name}` };
        yield { type: "result" };
      }),
      release: vi.fn(), supportsSteer: () => false, isBusy: () => false, getContextLimit: () => undefined,
    };
    const bot = new BotInstance({
      botConfig: {
        name: "b", channel: "telegram", botId: "b1", engine: "claude", extraArgs: [], dmPolicy: "open", groupPolicy: "open", guildPolicy: "open",
        allowFrom: [], groups: {}, guilds: {}, followUp: "queue", autoTitle: true,
      } as any,
      gatewayConfig: {} as any, engineManager: engineManager as any, messageStore: { getRecent: () => [] } as any, dataDir, log,
    });
    const sent: string[] = [];
    const channel: any = {
      type: "telegram", send: async (m: any) => { if (!m.transient) sent.push(m.text); return "1"; },
      editMessage: async () => {}, deleteMessage: async () => {}, setReaction: async () => {}, nameThread: vi.fn(async () => {}),
    };
    const message = (id: string, threadId: string | undefined, text: string) => (bot as any).handleMessage({
      channelType: "telegram", chatId: "-100", threadId, senderId: `u${id}`, senderName: "A", messageId: id, text, isGroup: true, timestamp: 1, raw: {},
    }, channel) as Promise<void>;
    const turns = [message("1", "7", "job-a"), message("2", "8", "job-b"), message("3", "7", "job-c")];
    await vi.waitFor(() => expect(running).toEqual(["job-a", "job-b"]));
    expect(channel.nameThread).toHaveBeenCalledWith("-100", "7", "job-a");

    // An API call is attributed to the turn of the session that makes it
    const inB = bot.getSessionManager().getActiveSession("-100:8")!;
    expect(bot.resolveApiSession(inB.sessionId)).toMatchObject({ chatId: "-100", threadId: "8" });
    expect(bot.getTurnSender("-100", inB.sessionId)?.senderId).toBe("u2");
    // One that names only the chat still has somebody to answer for it
    expect(bot.getTurnSender("-100")).toBeDefined();
    expect(bot.getChatInfo("-100")).toEqual({ channelType: "telegram", isGroup: true });

    gates.get("job-b")!();
    await turns[1];
    gates.get("job-a")!();
    await vi.waitFor(() => expect(running).toHaveLength(3));
    gates.get("job-c")!();
    await Promise.all(turns);
    expect(sent).toEqual(["done job-b", "done job-a", "done job-c"]);
  });
});
