import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { MessageStore } from "../sessions/message-store.js";
import { registerHandlers, setMessageStore } from "../channels/telegram/handlers.js";

const log = pino({ level: "silent" });
let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "pa-delivery-")); });
afterEach(() => { vi.useRealTimers(); rmSync(dir, { recursive: true, force: true }); });

describe("Telegram videos", () => {
  const video = { file_id: "vid", file_name: "clip.mp4", mime_type: "video/mp4" };
  const attachment = { type: "video", fileId: "vid", fileName: "clip.mp4", mimeType: "video/mp4" };
  function setup() {
    const events: Record<string, (ctx: any) => void> = {};
    const handler = vi.fn(async (_msg: any) => {});
    const store = new MessageStore(dir);
    setMessageStore(store);
    registerHandlers({ command() {}, on(k: string, f: any) { events[k] = f; } } as any,
      handler, new Map(), log, undefined, () => ["helper"]);
    let id = 0;
    const send = (kind: string, fields: object) => events["message:" + kind]({
      me: { id: 99, username: "testbot" },
      message: { message_id: ++id, date: Math.floor(Date.now() / 1000), chat: { id: 42, type: "supergroup" },
        from: { id: 1, first_name: "U" }, ...fields },
    });
    return { handler, store, send };
  }
  it("records unaddressed clips and delivers captioned requests", () => {
    const { send, store, handler } = setup();
    send("video", { video });
    expect(handler).not.toHaveBeenCalled();
    expect(store.getRecent("42")[0].media).toEqual(["video:vid"]);
    send("video", { video, caption: "helper describe" });
    expect(handler.mock.calls[0][0]).toMatchObject({ text: "helper describe", attachments: [attachment] });
  });
  it.each(["helper describe", "@testbot"])("keeps the quoted clip for %s", (text) => {
    const { send, handler } = setup();
    send("text", { text, reply_to_message: { message_id: 7, video } });
    expect(handler.mock.calls[0][0]).toMatchObject({ replyAttachments: [attachment], replyText: "[Video]" });
  });
  it("keeps uncaptained album items only when addressed", async () => {
    vi.useFakeTimers();
    const { send, handler } = setup();
    send("video", { video, media_group_id: "silent" });
    send("photo", { photo: [{ file_id: "pic" }], media_group_id: "mixed" });
    send("video", { video, media_group_id: "mixed", caption: "@testbot" });
    await vi.advanceTimersByTimeAsync(600);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler.mock.calls[0][0].attachments).toEqual([{ type: "photo", fileId: "pic" }, attachment]);
  });
});

describe("album isolation", () => {
  it("does not combine identical album IDs across bots or chats", async () => {
    vi.useFakeTimers();
    const setup = () => {
      const events: Record<string, (ctx: any) => void> = {};
      const handler = vi.fn(async () => {});
      registerHandlers({ command() {}, on(k: string, f: any) { events[k] = f; } } as any, handler, new Map(), log);
      return { events, handler };
    };
    const a = setup(), b = setup();
    const ctx = (chat: number, file: string) => ({ message: { message_id: 1, date: 1, chat: { id: chat, type: "private" },
      from: { id: chat, first_name: "U" }, media_group_id: "shared", photo: [{ file_id: file }] } });
    a.events["message:photo"](ctx(1, "a1")); a.events["message:photo"](ctx(2, "a2"));
    b.events["message:photo"](ctx(1, "b1"));
    await vi.advanceTimersByTimeAsync(600);
    expect(a.handler.mock.calls.map((c: any) => c[0].attachments[0].fileId)).toEqual(["a1", "a2"]);
    expect(b.handler.mock.calls.map((c: any) => c[0].attachments[0].fileId)).toEqual(["b1"]);
  });
});
