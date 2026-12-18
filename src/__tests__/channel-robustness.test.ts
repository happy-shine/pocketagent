import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { DiscordAdapter, parseDiscordCommand } from "../channels/discord/adapter.js";
import { formatForDiscord, splitDiscordText } from "../channels/discord/formatter.js";
import { TelegramAdapter } from "../channels/telegram/adapter.js";
import { markdownToTelegramHtml, splitHtml, splitMessage, stripHtml } from "../channels/telegram/formatter.js";
import { registerHandlers } from "../channels/telegram/handlers.js";
import { buildGroupContext } from "../bot/group-context.js";
import { ProgressTracker } from "../progress/progress.js";

const log = pino({ level: "silent" });

describe("Discord text", () => {
  it("splits a block whose first line is very long instead of looping forever", () => {
    const text = "```" + JSON.stringify({ items: Array.from({ length: 900 }, (_, i) => `v${i}`) }).replace(/ /g, "") + "```";
    const chunks = splitDiscordText(text);
    expect(chunks.length).toBeLessThan(8);
    expect(chunks.every((c) => c.length <= 2000)).toBe(true);
  });

  it("does not take ```code``` on one line for an open block", () => {
    expect(formatForDiscord("```npm test```\n#### Title")).toBe("```npm test```\n**Title**");
  });

  it("reads sentences as messages, and only bare words, settings or slashes as commands", () => {
    const known = new Set(["help", "new", "model", "stop", "engine", "jobs", "btw"]);
    const parse = (t: string) => parseDiscordCommand(t, (n) => known.has(n));
    for (const text of ["help me fix the login bug", "new york weather", "model the data as a graph", "stop using tabs", "engine failure"]) {
      expect(parse(text), text).toBeNull();
    }
    expect(parse("Help")).toEqual({ name: "help", args: "" });
    expect(parse("engine codex")).toEqual({ name: "engine", args: "codex" });
    expect(parse("jobs stop 3")).toEqual({ name: "jobs", args: "stop 3" });
    expect(parse("/new york weather")).toEqual({ name: "new", args: "york weather" });
  });
});

describe("Discord status message", () => {
  it("stays one message when a table in it grows past the limit", async () => {
    const adapter = new DiscordAdapter("t", log);
    const edit = vi.fn(async (_p: any) => ({}));
    const send = vi.fn(async (_p: any) => ({ id: "2" }));
    (adapter as any).client = {
      channels: { fetch: async () => ({ isTextBased: () => true, send, messages: { fetch: async () => ({ edit }) } }) },
    };
    const table = "| Name | A rather long heading | Another long heading |\n|---|---|---|\n" + "| x | 1 | 2 |\n".repeat(60);
    await adapter.editMessage("c", "1", table, undefined, undefined, undefined, { transient: true });
    expect(edit).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();
    await adapter.send({ chatId: "c", text: table, transient: true });
    expect(send).toHaveBeenCalledTimes(1);
    // A reply is shown in full
    await adapter.editMessage("c", "1", table);
    expect(send.mock.calls.length).toBeGreaterThan(1);
  });
});

describe("Telegram HTML", () => {
  it("leaves code in HTML tags alone", () => {
    const out = markdownToTelegramHtml("<b>Config</b>\n<pre># a comment\n- name: web\n  x: a && b</pre>");
    expect(out).toBe("<b>Config</b>\n<pre># a comment\n- name: web\n  x: a &amp;&amp; b</pre>");
    expect(markdownToTelegramHtml("<code>*.ts</code> and <code>*.js</code>")).toBe("<code>*.ts</code> and <code>*.js</code>");
  });

  it("keeps placeholders and generics as text", () => {
    const text = "run pa approve <id>, push <branch>, if a <b && c> d, List<string>";
    const out = markdownToTelegramHtml(text);
    expect(out).toContain("&lt;branch&gt;");
    expect(stripHtml(out)).toBe(text);
    expect(stripHtml("push to <branch>")).toBe("push to <branch>");
  });

  it("knows languages with symbols and keeps underscores in links", () => {
    expect(markdownToTelegramHtml("```c++\nint x;\n```")).toBe('<pre><code class="language-c++">int x;</code></pre>');
    expect(markdownToTelegramHtml("[a](https://x.com/_b_/c)")).toBe('<a href="https://x.com/_b_/c">a</a>');
  });

  it("closes and reopens tags around a split", () => {
    const html = `<b>Log</b>\n<pre><code class="language-sh">${"line &amp; more\n".repeat(700)}</code></pre>`;
    const chunks = splitHtml(html);
    expect(chunks.length).toBeGreaterThan(2);
    for (const c of chunks) {
      expect(c.length).toBeLessThanOrEqual(4096);
      expect(c.match(/<pre>/g)?.length).toBe(c.match(/<\/pre>/g)?.length);
      expect(c).not.toMatch(/&(?!amp;)/);
    }
    expect(chunks.map(stripHtml).join("\n").match(/line & more/g)).toHaveLength(700);
  });

  it("does not cut an emoji in half", () => {
    expect(splitMessage("a" + "😀".repeat(30), 20).every((c) => !/[\uD800-\uDBFF]$/.test(c))).toBe(true);
  });
});

describe("Telegram updates", () => {
  afterEach(() => void vi.useRealTimers());
  function setup() {
    const events: Record<string, (ctx: any) => any> = {};
    const commands: Record<string, (ctx: any) => void> = {};
    const onMessage = vi.fn(async (_msg: any) => {});
    const onQueue = vi.fn(async (_msg: any) => {});
    registerHandlers({ command: (c: string, f: any) => { commands[c] = f; }, on: (k: string, f: any) => { events[k] = f; } } as any,
      onMessage, new Map([["queue", onQueue]]), log);
    const ctx = (fields: object, type = "private") => ({
      me: { id: 99, username: "mybot" },
      message: { message_id: 1, date: 1, chat: { id: 42, type }, from: { id: 1, first_name: "U" }, ...fields },
    });
    return { events, commands, onMessage, onQueue, ctx };
  }

  it("takes a message that merely starts with a slash, but not another bot's command", () => {
    const { events, onMessage, ctx } = setup();
    events["message:text"](ctx({ text: "/etc/hosts looks wrong, fix it" }));
    expect(onMessage.mock.calls[0][0].text).toBe("/etc/hosts looks wrong, fix it");
    events["message:text"](ctx({ text: "/status@otherbot" }));
    expect(onMessage).toHaveBeenCalledTimes(1);
  });

  it("does not take a message in a forum topic for a reply to the topic's first message", () => {
    const { events, onMessage, ctx } = setup();
    const topic = { message_thread_id: 7, is_topic_message: true, reply_to_message: { message_id: 7, date: 1, chat: { id: 42 }, from: { id: 5, first_name: "Admin" }, forum_topic_created: { name: "Builds", icon_color: 1 } } };
    events["message:text"](ctx({ text: "@mybot how is the build", ...topic }, "supergroup"));
    expect(onMessage.mock.calls[0][0]).toMatchObject({ text: "how is the build", threadId: "7", replyToMessageId: undefined, replySenderName: undefined });
    // and so a message that does not name the bot is not for it merely because of that "reply"
    events["message:text"](ctx({ text: "anyone around?", ...topic, reply_to_message: { ...topic.reply_to_message, from: { id: 99, first_name: "mybot" } } }, "supergroup"));
    expect(onMessage).toHaveBeenCalledTimes(1);
  });

  it("keeps the whole argument of a command on the next line", () => {
    const { commands, onQueue, ctx } = setup();
    commands.queue(ctx({ text: "/queue\nfix the login bug" }));
    expect(onQueue.mock.calls[0][0].text).toBe("fix the login bug");
  });

  it("answers to its own name only, in any case", () => {
    const { events, onMessage, ctx } = setup();
    events["message:text"](ctx({ text: "@mybot2 hello" }, "supergroup"));
    expect(onMessage).not.toHaveBeenCalled();
    events["message:text"](ctx({ text: "@MyBot hello" }, "supergroup"));
    expect(onMessage.mock.calls[0][0].text).toBe("hello");
  });

  it("waits for every item of a slow album", async () => {
    vi.useFakeTimers();
    const { events, onMessage, ctx } = setup();
    for (const id of ["a", "b", "c"]) {
      events["message:photo"](ctx({ photo: [{ file_id: id }], media_group_id: "g" }));
      await vi.advanceTimersByTimeAsync(300);
    }
    await vi.advanceTimersByTimeAsync(600);
    expect(onMessage).toHaveBeenCalledTimes(1);
    expect(onMessage.mock.calls[0][0].attachments).toHaveLength(3);
  });

  it("finds the full label of a button whose label is too long for callback data, even for an old press", async () => {
    const { events, onMessage } = setup();
    const label = "先把昨天失败的定时任务重新跑一遍，然后再告诉我结果";
    await events["callback_query:data"]({
      answerCallbackQuery: vi.fn(async () => { throw new Error("query is too old"); }),
      editMessageText: vi.fn(async () => {}),
      callbackQuery: {
        data: "pick:1", from: { id: 1, first_name: "U" },
        message: { message_id: 5, text: "?", chat: { id: 42, type: "private" }, reply_markup: { inline_keyboard: [[{ text: "x", callback_data: "x" }, { text: label, callback_data: "pick:1" }]] } },
      },
    });
    expect(onMessage.mock.calls[0][0].text).toBe(label);
  });
});

describe("Telegram adapter", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "pa-tg-")); });
  afterEach(() => { vi.unstubAllGlobals(); rmSync(dir, { recursive: true, force: true }); });

  function setup() {
    const adapter = new TelegramAdapter("12345:secret", log);
    return { adapter, bot: (adapter as any).bot };
  }

  it("sends what a forum topic's message leads to into that topic, and nowhere else", async () => {
    const { adapter, bot } = setup();
    const seen: any[] = [];
    const topicTransformer = bot.api.config.installedTransformers().at(-1);
    const call = (payload: any) => topicTransformer(async (_m: string, p: any) => { seen.push(p); return { ok: true }; }, "sendMessage", payload);
    adapter.onMessage(async () => {
      await new Promise((r) => setTimeout(r, 5));
      await call({ chat_id: "-1", text: "a" });
      await call({ chat_id: "-2", text: "b" });
    });
    await (adapter as any).messageHandler({ chatId: "-1", threadId: "55" });
    await call({ chat_id: "-1", text: "c" });
    expect(seen.map((p) => p.message_thread_id)).toEqual([55, undefined, undefined]);
  });

  it("rejects when a reply cannot be put into the progress card, so it is sent anew with its buttons", async () => {
    const { adapter, bot } = setup();
    const sent: any[] = [];
    bot.api = {
      sendMessage: vi.fn(async (_c: string, text: string, opts: any) => { sent.push({ text, opts }); return { message_id: 8 }; }),
      editMessageText: vi.fn(async () => { throw new Error("message to edit not found"); }),
      deleteMessage: vi.fn(async () => true),
    };
    const tracker = new ProgressTracker(adapter, "42", "1");
    (tracker as any).messageId = "5";
    await tracker.finish("The answer", ["Yes", "No"]);
    expect(sent).toHaveLength(1);
    expect(sent[0].text).toBe("The answer");
    expect(sent[0].opts.reply_markup.inline_keyboard.flat().map((b: any) => b.text)).toEqual(["Yes", "No"]);
  });

  it("saves a file under its own name only, whatever path the sender gave it", async () => {
    const { adapter, bot } = setup();
    bot.api = { getFile: async () => ({ file_path: "documents/file_1.sh" }) };
    vi.stubGlobal("fetch", async () => new Response("x"));
    const dest = join(dir, "downloads");
    const path = await adapter.downloadFile("id", dest, "../../evil.sh");
    expect(path.startsWith(dest + "/evil_")).toBe(true);
    expect(readdirSync(dest)).toHaveLength(1);
    expect(existsSync(join(dir, "evil.sh"))).toBe(false);
  });
});

describe("Discord adapter", () => {
  it("rejects when the progress card is gone", async () => {
    const adapter = new DiscordAdapter("t", log);
    (adapter as any).client = {
      channels: { fetch: async () => ({ isTextBased: () => true, messages: { fetch: async () => { throw new Error("Unknown Message"); } } }) },
    };
    await expect(adapter.editMessage("1", "2", "answer")).rejects.toThrow("Unknown Message");
  });
});

describe("progress", () => {
  it("does not let a late progress update overwrite the answer", async () => {
    vi.useFakeTimers();
    const shown: string[] = [];
    const channel: any = {
      type: "discord",
      send: async (m: any) => { shown.push(m.text); return "1"; },
      editMessage: async (_c: string, _m: string, text: string) => {
        if (text.includes("Thinking")) await new Promise((r) => setTimeout(r, 5000));
        shown.push(text);
      },
    };
    const tracker = new ProgressTracker(channel, "c");
    tracker.start();
    await vi.advanceTimersByTimeAsync(3000); // posted
    await vi.advanceTimersByTimeAsync(9000); // an edit is on its way, and later ticks skip
    const done = tracker.finish("The answer");
    await vi.advanceTimersByTimeAsync(10_000);
    await done;
    vi.useRealTimers();
    expect(shown.at(-1)).toBe("The answer");
  });
});

describe("group context after a command", () => {
  it("continues from a cursor that is not in the history", () => {
    const history = ["10", "11", "13"].map((id) => ({ id, ts: 1, sender: "B", senderId: "2", text: `m${id}` }));
    const ctx = buildGroupContext({ history, triggerId: "14", lastCursor: "12", isOwn: () => false });
    expect(ctx).toContain("m13");
    expect(ctx).not.toContain("m10");
  });
});
