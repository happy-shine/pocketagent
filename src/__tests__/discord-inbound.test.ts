import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import pino from "pino";

/** Stands in for the connection to Discord: the adapter's own handlers get the events the test emits. */
class FakeClient extends EventEmitter {
  user = { id: "999", tag: "pocket#0001", username: "pocket" };
  async login() {
    return "token";
  }
  destroy() {}
}
vi.mock("discord.js", async (original) => ({ ...(await original<typeof import("discord.js")>()), Client: FakeClient }));

const { DiscordAdapter } = await import("../channels/discord/adapter.js");
const log = pino({ level: "silent" });

async function setup() {
  const adapter = new DiscordAdapter("t", log);
  const onMessage = vi.fn(async (_msg: any) => {});
  const onNew = vi.fn(async (_msg: any) => {});
  adapter.onMessage(onMessage);
  adapter.onCommand("new", onNew);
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
  return { post, onMessage, onNew };
}

describe("Discord messages in a server", () => {
  it("leave the bot out of talk that merely starts with a slash", async () => {
    const { post, onMessage, onNew } = await setup();
    await post({ content: "/tmp/app.log looks wrong to me" });
    await post({ content: "/play despacito" });
    expect(onMessage).not.toHaveBeenCalled();
    await post({ content: "/new" });
    expect(onNew).toHaveBeenCalledTimes(1);
    await post({ content: "<@999> /tmp/app.log looks wrong", mentions: { has: () => true } });
    expect(onMessage.mock.calls[0][0].text).toBe("/tmp/app.log looks wrong");
  });

  it("are not started by a notice such as a pinned message", async () => {
    const { post, onMessage } = await setup();
    const pinned = { id: "50", content: "the pinned text", author: { id: "5", username: "ann" }, attachments: new Map(), embeds: [] };
    await post({ system: true, content: "", reference: { messageId: "50" }, guildId: null, channel: { messages: { fetch: async () => pinned } } });
    expect(onMessage).not.toHaveBeenCalled();
    await post({ content: "hello", guildId: null });
    expect(onMessage).toHaveBeenCalledTimes(1);
  });
});
