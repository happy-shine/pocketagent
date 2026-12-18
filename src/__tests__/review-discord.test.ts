import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import pino from "pino";
import { formatForDiscord, splitDiscordText } from "../channels/discord/formatter.js";
import { isNetworkError } from "../util/net-error.js";

/** Stands in for the connection to Discord: the adapter's own handlers get the events the test emits. */
class FakeClient extends EventEmitter {
  user = { id: "999", tag: "pocket#0001", username: "pocket" };
  constructor(public options: any) {
    super();
  }
  async login() {
    return "token";
  }
  destroy() {}
}
vi.mock("discord.js", async (original) => ({ ...(await original<typeof import("discord.js")>()), Client: FakeClient }));

const { DiscordAdapter } = await import("../channels/discord/adapter.js");
const silent = pino({ level: "silent" });

function spyLog() {
  const log: any = { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() };
  log.child = () => log;
  return log;
}

/** An adapter that posts into one fake channel; `send` is the channel's. */
function posting(send: (payload: any) => Promise<any>, log: any = silent) {
  const adapter = new DiscordAdapter("t", log);
  const sendSpy = vi.fn(send);
  (adapter as any).client = { channels: { fetch: async () => ({ isTextBased: () => true, send: sendSpy }) } };
  return { adapter, send: sendSpy };
}

/** A started adapter, and ways to hand it a message or a button click. */
async function started(log: any = silent) {
  const adapter = new DiscordAdapter("t", log);
  const onMessage = vi.fn(async (_msg: any) => {});
  adapter.onMessage(onMessage);
  await adapter.start();
  const client = (adapter as any).client as FakeClient;
  let id = 100;
  const post = async (fields: Record<string, unknown>) => {
    const message = {
      id: String(++id), content: "", system: false, guildId: "g1", channelId: "c1", createdTimestamp: 1_000,
      author: { id: "5", bot: false, username: "ann", displayName: "Ann" },
      mentions: { has: () => false }, attachments: new Map(), embeds: [],
      channel: { messages: { fetch: async () => null } },
      ...fields,
    };
    for (const listener of client.listeners("messageCreate")) await listener(message);
  };
  const click = (fields: Record<string, unknown> = {}) => {
    const interaction = {
      id: String(++id), customId: "Yes", channelId: "c1", guildId: "g1", createdTimestamp: 1_000,
      user: { id: "5", username: "ann", displayName: "Ann" },
      message: { id: "m1", content: "Shall I go on?" },
      isChatInputCommand: () => false, isButton: () => true,
      update: vi.fn(async (_p: any) => ({})), deferUpdate: vi.fn(async () => ({})), reply: vi.fn(async (_p: any) => ({})),
      ...fields,
    };
    const done = Promise.all(client.listeners("interactionCreate").map((listener) => listener(interaction)));
    return { interaction, done };
  };
  return { adapter, client, onMessage, post, click };
}

const longText = (parts: number) => Array.from({ length: parts }, (_, i) => `${i}`.repeat(1500)).join("\n");

describe("a reply Discord takes only part of", () => {
  it("is reported with Discord's reason when the part carrying the file is refused", async () => {
    const { adapter, send } = posting(async (p) => {
      if (p.files) throw new Error("Request entity too large");
      return { id: "1" };
    });
    const sent = adapter.sendMessages({ chatId: "c", text: longText(2), attachments: [{ type: "file", path: "/tmp/big.zip" }] });
    await expect(sent).rejects.toThrow(/part 2 of 2 with its file: Request entity too large/);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("stops at the part that failed", async () => {
    let n = 0;
    const { adapter, send } = posting(async () => {
      if (++n === 2) throw new Error("Missing Access");
      return { id: String(n) };
    });
    await expect(adapter.sendMessages({ chatId: "c", text: longText(3) })).rejects.toThrow(/part 2 of 3: Missing Access/);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("is reported when there is no connection, or the channel cannot be opened", async () => {
    const offline = new DiscordAdapter("t", silent);
    await expect(offline.send({ chatId: "c", text: "answer", important: true })).rejects.toThrow("Discord is not connected");
    await expect(offline.sendMessages({ chatId: "c", text: "answer" })).rejects.toThrow("Discord is not connected");
    expect(await offline.send({ chatId: "c", text: "card", transient: true })).toBe("");

    const log = spyLog();
    const adapter = new DiscordAdapter("t", log);
    (adapter as any).client = { channels: { fetch: async () => { throw new Error("Missing Access"); } } };
    await expect(adapter.send({ chatId: "c", text: "answer" })).rejects.toThrow(/Missing Access/);
    expect(log.warn).toHaveBeenCalledWith({ error: "Missing Access", chatId: "c" }, expect.any(String));
    expect(await adapter.send({ chatId: "c", text: "card", transient: true })).toBe("");
  });

  it("stays quiet for a status message", async () => {
    const { adapter } = posting(async () => { throw new Error("Missing Access"); });
    expect(await adapter.send({ chatId: "c", text: "card", transient: true })).toBe("");
  });
});

describe("a click on a suggested answer", () => {
  it("removes the buttons even when the choice does not fit under the text", async () => {
    const { click, onMessage } = await started();
    const long = click({ message: { id: "m1", content: "x".repeat(1995) } });
    await long.done;
    expect(long.interaction.update.mock.calls).toEqual([[{ components: [] }]]);
    expect(onMessage).toHaveBeenCalledTimes(1);

    const update = vi.fn(async (_p: any) => ({})).mockRejectedValueOnce(new Error("Invalid Form Body"));
    const refused = click({ message: { id: "m2", content: "ok" }, update });
    await refused.done;
    expect(refused.interaction.update.mock.calls.map((c) => c[0])).toEqual([{ content: "ok\n\n→ **Yes**", components: [] }, { components: [] }]);
  });

  it("starts one turn when the same message is clicked twice at once", async () => {
    const { click, onMessage } = await started();
    const first = click();
    const second = click({ user: { id: "6", username: "bob", displayName: "Bob" } });
    await Promise.all([first.done, second.done]);
    expect(onMessage).toHaveBeenCalledTimes(1);
    expect(second.interaction.update).not.toHaveBeenCalled();
    expect(second.interaction.deferUpdate).toHaveBeenCalledTimes(1);
  });

  it("leaves the message alone when the guard says no", async () => {
    const { adapter, click, onMessage } = await started();
    adapter.setButtonGuard(async (msg) => msg.senderId === "5");
    const stranger = click({ user: { id: "6", username: "bob", displayName: "Bob" } });
    await stranger.done;
    expect(stranger.interaction.update).not.toHaveBeenCalled();
    expect(stranger.interaction.reply.mock.calls[0][0]).toMatchObject({ content: "You are not allowed to use this bot here.", flags: 64 });
    expect(onMessage).not.toHaveBeenCalled();
    // and the buttons still work for someone who may use them
    const member = click();
    await member.done;
    expect(member.interaction.update).toHaveBeenCalledTimes(1);
    expect(onMessage).toHaveBeenCalledTimes(1);
  });
});

describe("what counts as talking to the bot in a server", () => {
  const reference = { messageId: "50" };
  const replyTo = (fields: object) => ({
    reference,
    channel: { messages: { fetch: async () => ({ id: "50", content: "the weather", author: { id: "42", bot: true, username: "other" }, attachments: new Map(), embeds: [], ...fields }) } },
  });

  it("not a reply to another bot's answer to a slash command, but one to a webhook's message", async () => {
    const { post, onMessage } = await started();
    await post({ content: "nice", ...replyTo({ webhookId: "42", applicationId: "42" }) });
    expect(onMessage).not.toHaveBeenCalled();
    await post({ content: "nice", ...replyTo({ webhookId: "77", applicationId: null }) });
    expect(onMessage).toHaveBeenCalledTimes(1);
  });

  it("not a ping of a role the bot merely holds, but one of its own role", async () => {
    const { post, onMessage } = await started();
    const guild = { members: { me: { roles: { botRole: { id: "700" } } } } };
    // What discord.js does: any mentioned role the bot holds counts unless roles are ignored
    const has = (_user: unknown, opts: any) => !opts?.ignoreRoles;
    await post({ content: "<@&800> standup in five", guild, mentions: { has, roles: new Map([["800", {}]]) } });
    expect(onMessage).not.toHaveBeenCalled();
    await post({ content: "<@&700> how is the build", guild, mentions: { has, roles: new Map([["700", {}]]) } });
    expect(onMessage.mock.calls[0][0].text).toBe("how is the build");
  });

  it("does not look up a forwarded message as if it were replied to", async () => {
    const { post, onMessage } = await started();
    const fetch = vi.fn(async () => null);
    await post({ content: "see this", guildId: null, reference: { messageId: "50", type: 1 }, channel: { messages: { fetch } } });
    expect(fetch).not.toHaveBeenCalled();
    expect(onMessage.mock.calls[0][0].replyToMessageId).toBeUndefined();
    await post({ content: "and this", guildId: null, reference: { messageId: "50", type: 0 }, channel: { messages: { fetch } } });
    expect(fetch).toHaveBeenCalledWith("50");
    expect(onMessage.mock.calls[1][0].replyToMessageId).toBe("50");
  });
});

describe("the connection", () => {
  it("has a listener for every event that would otherwise end the process or pass unseen", async () => {
    const log = spyLog();
    const { client } = await started(log);
    for (const event of ["error", "warn", "shardError", "shardDisconnect", "shardReconnecting", "shardResume", "invalidated"]) {
      expect(client.listenerCount(event), event).toBeGreaterThan(0);
    }
    expect(() => client.emit("error", new Error("a listener rejected"))).not.toThrow();
    expect(log.error).toHaveBeenCalledWith({ error: expect.any(Error) }, "Discord client error");
  });

  it("says what to do, and calls onFatal, when Discord closes it for good", async () => {
    const log = spyLog();
    const { adapter, client } = await started(log);
    const reasons: string[] = [];
    adapter.onFatal = (reason) => reasons.push(reason);
    client.emit("shardDisconnect", { code: 4004 }, 0);
    client.emit("shardDisconnect", { code: 4014 }, 0);
    expect(reasons[0]).toMatch(/token.*4004/);
    expect(reasons[1]).toMatch(/4014.*MESSAGE CONTENT INTENT/);
    expect(log.error).toHaveBeenCalledWith({ shardId: 0, code: 4004 }, reasons[0]);
    await adapter.stop();
    client.emit("invalidated");
    expect(reasons).toHaveLength(2);
  });
});

describe("a request that stalls", () => {
  afterEach(() => void vi.useRealTimers());

  it("counts as a network error", () => {
    expect(isNetworkError(new DOMException("This operation was aborted", "AbortError"))).toBe(true);
    expect(isNetworkError(Object.assign(new Error("Body Timeout Error"), { code: "UND_ERR_BODY_TIMEOUT" }))).toBe(true);
    expect(isNetworkError(Object.assign(new Error("Request aborted"), { code: "UND_ERR_ABORTED" }))).toBe(true);
    expect(isNetworkError(new Error("Missing Access"))).toBe(false);
  });

  it("is sent again with the same nonce, so Discord does not post it twice", async () => {
    vi.useFakeTimers();
    let n = 0;
    const { adapter, send } = posting(async () => {
      if (++n === 1) throw new DOMException("This operation was aborted", "AbortError");
      return { id: "7" };
    });
    const sent = adapter.send({ chatId: "c", text: "answer", important: true });
    await vi.advanceTimersByTimeAsync(2000);
    expect(await sent).toBe("7");
    const [first, second] = send.mock.calls.map((c) => c[0]);
    expect(first.enforceNonce).toBe(true);
    expect(first.nonce).toMatch(/^\w{1,25}$/);
    expect(second.nonce).toBe(first.nonce);
    // Another message gets another
    await adapter.send({ chatId: "c", text: "next" });
    expect(send.mock.calls[2][0].nonce).not.toBe(first.nonce);
  });
});

describe("mentions in what the bot posts", () => {
  it("ping users only, and nobody from a status or interim message", async () => {
    const { client } = await started();
    expect(client.options.allowedMentions).toEqual({ parse: ["users"], repliedUser: true });

    const { adapter, send } = posting(async () => ({ id: "1" }));
    await adapter.send({ chatId: "c", text: "card", replyToMessageId: "5", transient: true });
    await adapter.send({ chatId: "c", text: "interim", replyToMessageId: "5", silent: true });
    await adapter.send({ chatId: "c", text: "answer", replyToMessageId: "5" });
    expect(send.mock.calls.map((c) => c[0].allowedMentions)).toEqual([
      { parse: ["users"], repliedUser: false },
      { parse: ["users"], repliedUser: false },
      undefined,
    ]);
  });
});

describe("reactions", () => {
  it("replace each other when the second is set before the first has arrived", async () => {
    const shown = new Set<string>();
    const message = {
      react: async (emoji: string) => {
        await new Promise((r) => setTimeout(r, 10));
        shown.add(emoji);
      },
      reactions: { resolve: (emoji: string) => (shown.has(emoji) ? { users: { remove: async () => void shown.delete(emoji) } } : null) },
    };
    const adapter = new DiscordAdapter("t", silent);
    (adapter as any).client = {
      user: { id: "999" },
      channels: { fetch: async () => ({ isTextBased: () => true, messages: { fetch: async () => message } }) },
    };
    await Promise.all([adapter.setReaction("c", "1", "👀"), adapter.setReaction("c", "1", "👌")]);
    expect([...shown]).toEqual(["👌"]);
    expect((adapter as any).reactionQueue.size).toBe(0);
  });
});

describe("a file sent with a caption", () => {
  it("keeps its own name, whatever the caption ends with", async () => {
    const { adapter, send } = posting(async () => ({ id: "1" }));
    await adapter.send({ chatId: "c", text: "Latency after upgrading to v2.1", attachments: [{ type: "photo", path: "/tmp/out/chart.png", caption: "Latency after upgrading to v2.1" }] });
    expect(send.mock.calls[0][0].files).toEqual([{ attachment: "/tmp/out/chart.png", name: "chart.png", description: "Latency after upgrading to v2.1" }]);
  });
});

describe("downloading an attachment", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "pa-dc-")); });
  afterEach(() => { vi.unstubAllGlobals(); rmSync(dir, { recursive: true, force: true }); });

  it("fetches from Discord's file servers only", async () => {
    const fetch = vi.fn(async (_url: URL, _init: any) => new Response("png bytes"));
    vi.stubGlobal("fetch", fetch);
    const adapter = new DiscordAdapter("t", silent);
    for (const address of ["http://127.0.0.1:8080/admin", "file:///etc/passwd", "https://cdn.discordapp.com.evil.example/a.png", "chart.png"]) {
      await expect(adapter.downloadFile(address, dir), address).rejects.toThrow("Not a Discord attachment address");
    }
    expect(fetch).not.toHaveBeenCalled();

    const path = await adapter.downloadFile("https://cdn.discordapp.com/attachments/1/2/chart.png?ex=1&is=2&hm=3", dir);
    expect(path).toMatch(/chart_\w+\.png$/);
    expect(readFileSync(path, "utf8")).toBe("png bytes");
    expect(fetch.mock.calls[0][0].href).toBe("https://cdn.discordapp.com/attachments/1/2/chart.png?ex=1&is=2&hm=3");
    expect(fetch.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal);
    expect(existsSync(await adapter.downloadFile("https://media.discordapp.net/attachments/1/2/a.jpg", dir, "a.jpg"))).toBe(true);
  });

  it("refuses a file over the limit, by its stated size or by what actually arrives", async () => {
    const adapter = new DiscordAdapter("t", silent);
    const url = "https://cdn.discordapp.com/attachments/1/2/video.mp4";
    vi.stubGlobal("fetch", async () => new Response("x", { headers: { "content-length": String(250 * 1024 * 1024) } }));
    await expect(adapter.downloadFile(url, dir)).rejects.toThrow("Discord file is 250 MB, over the 100 MB limit");

    (adapter as any).downloadLimit = 10;
    vi.stubGlobal("fetch", async () => new Response("x".repeat(64)));
    await expect(adapter.downloadFile(url, dir)).rejects.toThrow(/over the .* limit/);
    expect(readdirSync(dir)).toEqual([]);
  });
});

describe("Discord text, continued", () => {
  it("keeps the indent of a nested item that opens the next message", () => {
    const chunks = splitDiscordText(`- parent ${"x".repeat(30)}\n  - nested child\n  - second`, 45);
    expect(chunks).toEqual([`- parent ${"x".repeat(30)}`, "  - nested child\n  - second"]);
  });

  it("does not end a message with a code block that was only just opened", () => {
    const chunks = splitDiscordText(`intro ${"x".repeat(30)}\n\`\`\`python\nprint(1)\nprint(2)\n\`\`\``, 47);
    expect(chunks).toEqual([`intro ${"x".repeat(30)}`, "```python\nprint(1)\nprint(2)\n```"]);
  });

  it("does not reopen a code block cut right before its closing line", () => {
    const chunks = splitDiscordText(`\`\`\`python\n${"print(1)\n".repeat(4)}\`\`\`\nOutro`, 47);
    expect(chunks).toEqual([`\`\`\`python\n${"print(1)\n".repeat(4)}\`\`\``, "Outro"]);
  });

  it("drops what is left when it is only blank lines", () => {
    expect(splitDiscordText(`para ${"x".repeat(39)}\n   \n`, 45)).toEqual([`para ${"x".repeat(39)}`]);
  });

  it("keeps the header of a table that has no rows", () => {
    expect(formatForDiscord("| Name | **Value** |\n|---|---|\n\nafter")).toBe("**Name** · **Value**\n\nafter");
  });

  it("does not split a cell at a pipe in code or an escaped one", () => {
    const table = ["| Op | Meaning |", "|---|---|", "| `a \\| b` | or |", "| `x || y` | logical |", "| a \\| b | plain |"].join("\n");
    expect(formatForDiscord(table)).toBe(["- **`a | b`** · Meaning: or", "- **`x || y`** · Meaning: logical", "- **a | b** · Meaning: plain"].join("\n"));
  });

  it("knows a table whose separator has fewer than three dashes", () => {
    expect(formatForDiscord("| A | B |\n|:--|--:|\n| 1 | 2 |")).toBe("- **1** · B: 2");
    expect(formatForDiscord("| A | B |\n|-|-|\n| 1 | 2 |")).toBe("- **1** · B: 2");
    // A list item under a line that starts with a pipe is not one
    expect(formatForDiscord("| note\n- item")).toBe("| note\n- item");
  });
});

describe("a menu of buttons", () => {
  const menu = (rows: number, perRow: number) =>
    Array.from({ length: rows }, (_, r) => Array.from({ length: perRow }, (_, c) => ({ text: `b${r}-${c}`, data: `pick:${r}-${c}` })));
  const shape = (payload: any) => payload.components.map((row: any) => row.components.length);

  it("keeps every button when there are more rows than Discord takes", async () => {
    const { adapter, send } = posting(async () => ({ id: "1" }));
    await adapter.sendWithButtons("c", "Tasks", menu(7, 1));
    expect(shape(send.mock.calls[0][0])).toEqual([5, 2]);
    await adapter.sendWithButtons("c", "Models", menu(6, 2));
    expect(shape(send.mock.calls[1][0])).toEqual([5, 5, 2]);
    expect(send.mock.calls[1][0].components[2].components[1].data.custom_id).toBe("pick:5-1");
    // A menu that fits keeps its layout
    await adapter.sendWithButtons("c", "Models", menu(3, 2));
    expect(shape(send.mock.calls[2][0])).toEqual([2, 2, 2]);
  });
});

describe("a message that stops part-way", () => {
  it("says on its error which parts arrived and what is left, so that nothing is posted twice", async () => {
    const { markPartlySent, partlySent, isNetworkError } = await import("../util/net-error.js");
    expect(partlySent(new Error("x"))).toBeUndefined();
    expect(partlySent(markPartlySent(new Error("x"), []))).toBeUndefined();
    const cause = Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
    const err = markPartlySent(new Error("Discord did not take part 2 of 3", { cause }), ["m1"], "B\nC");
    expect(partlySent(err)).toEqual({ sentIds: ["m1"], unsentText: "B\nC" });
    // Still a network failure to whoever asks, but one that is not simply tried again
    expect(isNetworkError(err)).toBe(true);
  });

  it("owes only the rest of an interim text, and counts the parts that arrived as the turn's", async () => {
    const { ProgressTracker } = await import("../progress/progress.js");
    const { markPartlySent } = await import("../util/net-error.js");
    const posted: string[] = [];
    let refuse = true;
    const channel: any = {
      type: "discord",
      send: async (m: any) => (posted.push(m.text), `m${posted.length}`),
      sendMessages: async (m: any) => {
        if (refuse && m.text.includes("PART-A")) {
          refuse = false;
          posted.push("PART-A");
          throw markPartlySent(new Error("Discord did not take part 2 of 2"), ["a1"], "PART-B");
        }
        posted.push(m.text);
        return [`m${posted.length}`];
      },
      editMessage: async () => {},
      deleteMessage: async () => {},
    };
    const tracker = new ProgressTracker(channel, "chat");
    tracker.postInterim("PART-A\nPART-B");
    await tracker.finish("FINAL");
    const final = posted.filter((t) => t.includes("FINAL"));
    expect(final).toHaveLength(1);
    expect(final[0]).toContain("PART-B");
    expect(final[0]).not.toContain("PART-A");
    expect(tracker.getInterimMessageIds()).toContain("a1");
  });
});
