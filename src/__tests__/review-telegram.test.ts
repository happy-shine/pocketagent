import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GrammyError, HttpError, InputFile } from "grammy";
import pino from "pino";
import { TelegramAdapter } from "../channels/telegram/adapter.js";
import { createBot } from "../channels/telegram/bot.js";
import { markdownToTelegramHtml } from "../channels/telegram/formatter.js";
import { registerHandlers } from "../channels/telegram/handlers.js";
import { formatTelegramReply, toRichHtml } from "../channels/telegram/rich.js";
import { ProgressTracker } from "../progress/progress.js";

const log = pino({ level: "silent" });
const networkError = () => new HttpError("Network request for 'deleteMessage' failed!", Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }));
const refused = (description: string) => new GrammyError("Call failed", { ok: false, error_code: 400, description }, "sendPhoto", {});

afterEach(() => void vi.useRealTimers());

function telegram() {
  const adapter = new TelegramAdapter("12345:secret", log);
  let id = 0;
  const sent = () => ({ message_id: ++id });
  const api = {
    sendMessage: vi.fn(async (_chat: string, _text: string, _opts?: any) => sent()),
    editMessageText: vi.fn(async (_chat: string, _id: number, _text: string, _opts?: any) => true),
    deleteMessage: vi.fn(async () => true),
    sendPhoto: vi.fn(async (_chat: string, _file: InputFile, _opts?: any) => sent()),
    sendAnimation: vi.fn(async (_chat: string, _file: InputFile, _opts?: any) => sent()),
    sendDocument: vi.fn(async (_chat: string, _file: InputFile, _opts?: any) => sent()),
  };
  (adapter as any).bot.api = api;
  return { adapter, api };
}

/** A chat whose progress is shown on a card, or as a draft. */
function chat(type: string, drafts = false) {
  const cards: any[] = [];
  const draftsSent: any[] = [];
  const channel: any = {
    type,
    send: vi.fn(async (m: any) => { if (m.transient) cards.push(m); return "1"; }),
    editMessage: vi.fn(async () => {}),
    deleteMessage: vi.fn(async () => {}),
    ...(drafts ? { canDraft: () => true, sendDraft: vi.fn(async (_c: string, _d: number, m: any) => void draftsSent.push(m)) } : {}),
  };
  return { channel, cards, drafts: draftsSent };
}

describe("a progress card", () => {
  // Each short row is padded to the width of the long one
  const wideTable = `| 说明 | 名称 |\n|---|---|\n| ${"宽".repeat(150)} | 长 |\n${Array.from({ length: 40 }, (_, i) => `| 短 | 行${i} |`).join("\n")}`;

  it("fits one message even when table rows grow with padding", async () => {
    vi.useFakeTimers();
    const { channel, cards } = chat("telegram");
    const tracker = new ProgressTracker(channel, "-1");
    tracker.start();
    tracker.appendText(wideTable, true);
    await vi.advanceTimersByTimeAsync(3100);
    expect(wideTable.length).toBeLessThan(3500);
    expect(formatTelegramReply(wideTable).text.length).toBeGreaterThan(4096);
    expect(cards).toHaveLength(1);
    expect(cards[0].text.length).toBeLessThanOrEqual(4096);
    expect(cards[0].text.startsWith("…")).toBe(true);
    expect(cards[0].text).toContain("行39");
    await tracker.discard();
  });

  it("is sent and edited as one message, showing the end of a text that is too long", async () => {
    const { adapter, api } = telegram();
    const long = `<b>${"word ".repeat(1000)}</b>the end`;
    await adapter.send({ chatId: "42", text: long, parseMode: "HTML", transient: true });
    expect(api.sendMessage).toHaveBeenCalledTimes(1);
    const [, sentText, sentOpts] = api.sendMessage.mock.calls[0];
    expect(sentText.length).toBeLessThanOrEqual(4096);
    expect(sentText.endsWith("the end")).toBe(true);
    expect(sentText).not.toContain("<b>");
    expect(sentOpts.parse_mode).toBeUndefined();

    await adapter.editMessage("42", "1", long, undefined, "HTML");
    expect(api.editMessageText).toHaveBeenCalledTimes(1);
    expect(api.sendMessage).toHaveBeenCalledTimes(1);
    const edited = api.editMessageText.mock.calls[0][2];
    expect(edited.length).toBeLessThanOrEqual(4096);
    expect(edited.endsWith("the end")).toBe(true);

    // A reply is still sent in full
    await adapter.send({ chatId: "42", text: long, parseMode: "HTML" });
    expect(api.sendMessage.mock.calls.length).toBeGreaterThan(2);
  });

  it("shows a code block that is still being written as code, on a card and in a draft", async () => {
    vi.useFakeTimers();
    const writing = "Run this:\n```sh\n# install it\n- not a list **here**";
    const code = '<pre><code class="language-sh"># install it\n- not a list **here**</code></pre>';
    const group = chat("telegram");
    const card = new ProgressTracker(group.channel, "-1");
    card.start();
    card.appendText(writing, true);
    await vi.advanceTimersByTimeAsync(3100);
    expect(group.cards[0].text).toContain(code);
    await card.discard();

    const direct = chat("telegram", true);
    const draft = new ProgressTracker(direct.channel, "42");
    draft.start();
    draft.appendText(writing, true);
    await vi.advanceTimersByTimeAsync(1300);
    expect(direct.drafts.at(-1).text).toContain(code);
    await draft.discard();
  });
});

describe("interim text that could not be posted", () => {
  it("comes with the final reply, and is logged", async () => {
    const { channel } = chat("discord");
    channel.send.mockRejectedValueOnce(new Error("Too Many Requests"));
    const warn = vi.fn();
    const tracker = new ProgressTracker(channel, "c", "7", { log: { warn } as any });
    tracker.postInterim("Checking the logs first.");
    await tracker.finish("All good.");
    expect(channel.send.mock.calls.map((c: any[]) => c[0].text)).toEqual(["Checking the logs first.", "Checking the logs first.\n\nAll good."]);
    expect(channel.send.mock.calls[1][0].important).toBe(true);
    expect(warn).toHaveBeenCalledTimes(1);
    // Once only
    await tracker.finish("Again.");
    expect(channel.send.mock.calls[2][0].text).toBe("Again.");
  });

  it("is posted again when it was all the turn had to say, without touching what did arrive", async () => {
    const { channel } = chat("discord");
    const tracker = new ProgressTracker(channel, "c");
    tracker.postInterim("First part.");
    await tracker.flushInterim();
    channel.send.mockRejectedValueOnce(new Error("Too Many Requests"));
    tracker.postInterim("Second part.");
    await tracker.flushInterim();
    await tracker.finishWithInterim();
    expect(channel.send.mock.calls.map((c: any[]) => [c[0].text, Boolean(c[0].important)])).toEqual([
      ["First part.", false],
      ["Second part.", false],
      ["Second part.", true],
    ]);
    expect(channel.deleteMessage).not.toHaveBeenCalled();
  });
});

describe("Telegram formatting", () => {
  it("renders a code block inside a list item of a rich message as code", () => {
    const html = toRichHtml("1. Install:\n   ```bash\n   npm install *foo* --save\n\n   - not an item\n   ```\n2. Run it");
    expect(html).toBe(
      '<ol><li>Install:<pre><code class="language-bash">npm install *foo* --save\n\n- not an item</code></pre></li><li>Run it</li></ol>',
    );
  });

  it("keeps entities the agent wrote, with or without a tag in the reply", () => {
    const text = "Use x &lt; 5 &amp;&amp; y &gt; 2, &quot;q&quot; &#39;";
    expect(markdownToTelegramHtml(text)).toBe(text);
    expect(markdownToTelegramHtml(`<b>Note</b> ${text}`)).toBe(`<b>Note</b> ${text}`);
    // Characters written as themselves, and anything in code, are escaped as before
    expect(markdownToTelegramHtml("a < b && c, AT&T; `x &lt; y`")).toBe("a &lt; b &amp;&amp; c, AT&amp;T; <code>x &amp;lt; y</code>");
    expect(markdownToTelegramHtml("```\na &lt; b\n```")).toBe("<pre>a &amp;lt; b</pre>");
  });

  it("keeps them in a rich message and in the aligned copy of its table", () => {
    const reply = formatTelegramReply("| Rule | Code |\n|---|---|\n| x &lt; 5 | `&lt;` |", { rich: true });
    expect(reply.rich).toContain("<td>x &lt; 5</td><td><code>&amp;lt;</code></td>");
    expect(reply.text).toBe("<pre>Rule   Code\n-----  ----\nx &lt; 5  &amp;lt;</pre>");
  });

  it("makes overlapping tags nest instead of losing the formatting of the whole message", () => {
    expect(markdownToTelegramHtml("**a _b** c_")).toBe("<b>a <i>b</i></b><i> c</i>");
    expect(markdownToTelegramHtml("<b>a <i>b</b></i> and </u>c")).toBe("<b>a <i>b</i></b> and &lt;/u&gt;c");
    const fine = '<b>a <i>b</i></b> <a href="https://x.com">x</a>\n<pre><code class="language-js">1 &lt; 2</code></pre>';
    expect(markdownToTelegramHtml(fine)).toBe(fine);
  });
});

describe("Telegram reply buttons", () => {
  function setup(allowed?: (msg: any) => boolean) {
    const events: Record<string, (ctx: any) => any> = {};
    const onMessage = vi.fn(async (_msg: any) => {});
    registerHandlers({ command: () => {}, on: (k: string, f: any) => { events[k] = f; } } as any, onMessage, new Map(), log, undefined, undefined, allowed);
    const press = (messageId: number, fields: object = {}) => {
      const ctx = {
        answerCallbackQuery: vi.fn(async () => true),
        editMessageText: vi.fn(async () => true),
        editMessageReplyMarkup: vi.fn(async () => true),
        callbackQuery: { data: "Yes", from: { id: 7, first_name: "U" }, message: { message_id: messageId, text: "Go on?", chat: { id: -100, type: "supergroup" } } },
        ...fields,
      };
      return { ctx, done: events["callback_query:data"](ctx) as Promise<void> };
    };
    return { onMessage, press };
  }

  it("do not hold up other updates while the message is being edited", async () => {
    const { onMessage, press } = setup();
    const { done } = press(5, { editMessageText: vi.fn(() => new Promise(() => {})) });
    await done;
    expect(onMessage.mock.calls[0][0]).toMatchObject({ text: "Yes", chatId: "-100", messageId: "5", senderId: "7" });
  });

  it("answer once to a double tap", async () => {
    const { onMessage, press } = setup();
    await press(5).done;
    const second = press(5);
    await second.done;
    expect(onMessage).toHaveBeenCalledTimes(1);
    expect(second.ctx.editMessageText).not.toHaveBeenCalled();
    await press(6).done;
    expect(onMessage).toHaveBeenCalledTimes(2);
  });

  it("stay for those who may use them when someone without access presses one", async () => {
    const { onMessage, press } = setup((msg) => msg.senderId === "1");
    const stranger = press(5);
    await stranger.done;
    expect(stranger.ctx.editMessageText).not.toHaveBeenCalled();
    expect(onMessage).not.toHaveBeenCalled();
    const member = press(5, { callbackQuery: { ...stranger.ctx.callbackQuery, from: { id: 1, first_name: "Owner" } } });
    await member.done;
    expect(member.ctx.editMessageText).toHaveBeenCalledTimes(1);
    expect(onMessage).toHaveBeenCalledTimes(1);
  });
});

describe("Telegram messages coming in", () => {
  function setup() {
    const events: Record<string, (ctx: any) => any> = {};
    const onMessage = vi.fn(async (_msg: any) => {});
    registerHandlers({ command: () => {}, on: (k: string, f: any) => { events[k] = f; } } as any, onMessage, new Map(), log);
    const ctx = (fields: object, type = "private") => ({
      me: { id: 99, username: "mybot" },
      message: { message_id: 1, date: 1, chat: { id: 42, type }, from: { id: 1, first_name: "U" }, ...fields },
    });
    return { events, onMessage, ctx };
  }

  it("take a bare mention in reply to somebody's text as a question about that text", () => {
    const { events, onMessage, ctx } = setup();
    const reply = { message_id: 3, date: 1, chat: { id: 42 }, from: { id: 5, first_name: "Bob" } };
    events["message:text"](ctx({ text: "@mybot", reply_to_message: { ...reply, text: "Is the build green?" } }, "supergroup"));
    expect(onMessage.mock.calls[0][0]).toMatchObject({ text: "Please respond to the message I replied to.", replyText: "Is the build green?" });
    // A replied photo keeps the bot layer's own request, and a mention of nothing is still nothing
    events["message:text"](ctx({ text: "@mybot", reply_to_message: { ...reply, caption: "chart", photo: [{ file_id: "p" }] } }, "supergroup"));
    expect(onMessage.mock.calls[1][0]).toMatchObject({ text: "", replyAttachments: [{ type: "photo", fileId: "p" }] });
    events["message:text"](ctx({ text: "@mybot" }, "supergroup"));
    expect(onMessage).toHaveBeenCalledTimes(2);
  });

  it("show where hidden links lead, in text and captions", () => {
    const { events, onMessage, ctx } = setup();
    const text = "😀 see here and there";
    const entities = [
      { type: "text_link", offset: text.indexOf("here"), length: 4, url: "https://a.example/x" },
      { type: "bold", offset: 0, length: 2 },
      { type: "text_link", offset: text.indexOf("there"), length: 5, url: "https://b.example" },
    ];
    events["message:text"](ctx({ text, entities }));
    expect(onMessage.mock.calls[0][0].text).toBe("😀 see here (https://a.example/x) and there (https://b.example)");
    events["message:photo"](ctx({ photo: [{ file_id: "p" }], caption: "source", caption_entities: [{ type: "text_link", offset: 0, length: 6, url: "https://c.example" }] }));
    expect(onMessage.mock.calls[1][0].text).toBe("source (https://c.example)");
  });

  it("say whose words a forwarded message holds", () => {
    const { events, onMessage, ctx } = setup();
    events["message:text"](ctx({ text: "Rates were cut", forward_origin: { type: "channel", chat: { id: -5, title: "News" }, message_id: 9, date: 1 } }));
    events["message:text"](ctx({ text: "hi", forward_origin: { type: "user", sender_user: { id: 8, first_name: "Ann", last_name: "Lee" }, date: 1 } }));
    events["message:photo"](ctx({ photo: [{ file_id: "p" }], forward_origin: { type: "hidden_user", sender_user_name: "Someone", date: 1 } }));
    expect(onMessage.mock.calls.map((c) => c[0].text)).toEqual(["[Forwarded from News]\nRates were cut", "[Forwarded from Ann Lee]\nhi", ""]);
  });
});

describe("Telegram files going out", () => {
  let dir: string;
  let png: string;
  let gif: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "pa-tg-files-"));
    png = join(dir, "chart.png");
    gif = join(dir, "loop.GIF");
    writeFileSync(png, "x");
    writeFileSync(gif, "x");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("sends a picture Telegram does not take as a photo as a file", async () => {
    const { adapter, api } = telegram();
    api.sendPhoto.mockRejectedValueOnce(refused("Bad Request: PHOTO_INVALID_DIMENSIONS"));
    const ids = await adapter.sendMessages({ chatId: "42", text: "", attachments: [{ type: "photo", path: png, caption: "Chart" }] });
    expect(api.sendDocument).toHaveBeenCalledTimes(1);
    expect(api.sendDocument.mock.calls[0][2]).toEqual({ caption: "Chart" });
    expect(ids).toEqual(["1"]);
  });

  it("sends a GIF as an animation", async () => {
    const { adapter, api } = telegram();
    await adapter.sendPhoto("42", gif, "Loop");
    expect(api.sendAnimation).toHaveBeenCalledTimes(1);
    expect(api.sendPhoto).not.toHaveBeenCalled();
  });

  it("sends a caption that is too long as a message after the file", async () => {
    const { adapter, api } = telegram();
    const caption = "c".repeat(1500);
    const ids = await adapter.sendMessages({ chatId: "42", text: "", attachments: [{ type: "file", path: png, caption }] });
    expect(api.sendDocument.mock.calls[0][2]).toEqual({ caption: undefined });
    expect(api.sendMessage.mock.calls.map((c) => c[1])).toEqual([caption]);
    expect(ids).toEqual(["1", "2"]);
  });

  it("reports a file that is not there", async () => {
    const { adapter, api } = telegram();
    const missing = join(dir, "gone.png");
    await expect(adapter.send({ chatId: "42", text: "", attachments: [{ type: "photo", path: missing }] })).rejects.toThrow(`File not found: ${missing}`);
    expect(api.sendPhoto).not.toHaveBeenCalled();
  });
});

describe("Telegram on a bad network", () => {
  it("stops although the last request of polling fails or gets no answer", async () => {
    vi.useFakeTimers();
    const failing = new TelegramAdapter("12345:secret", log);
    (failing as any).bot.stop = vi.fn(async () => { throw networkError(); });
    await expect(failing.stop()).resolves.toBeUndefined();

    const hanging = new TelegramAdapter("12345:secret", log);
    (hanging as any).bot.stop = vi.fn(() => new Promise(() => {}));
    let stopped = false;
    void hanging.stop().then(() => { stopped = true; });
    await vi.advanceTimersByTimeAsync(4000);
    expect(stopped).toBe(false);
    await vi.advanceTimersByTimeAsync(2000);
    expect(stopped).toBe(true);
  });

  it("gives up a request that gets no answer after a minute, but not an upload", async () => {
    vi.useFakeTimers();
    const timeout = createBot("12345:secret", log).api.config.installedTransformers()[0];
    const signals: any[] = [];
    const prev: any = (_method: string, _payload: any, signal: any) => {
      signals.push(signal);
      return new Promise((resolve, reject) => signal?.addEventListener("abort", () => reject(new Error("aborted"))));
    };
    const call = timeout(prev, "sendMessage", { chat_id: 1, text: "x" }, undefined);
    const failed = expect(call).rejects.toThrow("aborted");
    await vi.advanceTimersByTimeAsync(59_000);
    expect(signals[0].aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(2000);
    await failed;

    // The caller's own, shorter limit still holds
    const own = new AbortController();
    const drafted = expect(timeout(prev, "sendMessageDraft", { chat_id: 1, draft_id: 1, text: "x" }, own.signal as any)).rejects.toThrow("aborted");
    own.abort();
    await drafted;

    void timeout(prev, "sendDocument", { chat_id: 1, document: new InputFile("/tmp/big.zip") }, undefined);
    expect(signals[2]).toBeUndefined();
  });

  it("tries again to delete a progress card", async () => {
    vi.useFakeTimers();
    const { adapter, api } = telegram();
    api.deleteMessage.mockRejectedValueOnce(networkError());
    const deleted = adapter.deleteMessage("42", "5");
    await vi.advanceTimersByTimeAsync(1500);
    await deleted;
    expect(api.deleteMessage).toHaveBeenCalledTimes(2);
  });
});
