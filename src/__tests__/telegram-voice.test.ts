import { describe, it, expect, vi } from "vitest";
import { registerHandlers, contextToInbound } from "../channels/telegram/handlers.js";
import type { Context } from "grammy";
import type { InboundMessage } from "../channels/types.js";

describe("telegram voice & audio handling", () => {
  it("contextToInbound correctly parses voice and audio messages and replies", () => {
    const mockCtx = {
      message: {
        message_id: 101,
        date: 1727527614,
        chat: { id: 123456, type: "private" },
        from: { id: 789, first_name: "Test", last_name: "User" },
        voice: {
          file_id: "voice_file_123",
          file_unique_id: "uniq_v_1",
          duration: 5,
          mime_type: "audio/ogg",
        },
        reply_to_message: {
          message_id: 100,
          from: { id: 999, first_name: "Bot" },
          voice: {
            file_id: "replied_voice_file",
            file_unique_id: "uniq_v_0",
            mime_type: "audio/ogg",
          },
        },
      },
    } as unknown as Context;

    const inbound = contextToInbound(mockCtx);
    expect(inbound).not.toBeNull();
    expect(inbound?.channelType).toBe("telegram");
    expect(inbound?.chatId).toBe("123456");
    expect(inbound?.senderId).toBe("789");
    expect(inbound?.senderName).toBe("Test User");
    expect(inbound?.messageId).toBe("101");
    expect(inbound?.text).toBe("");
    expect(inbound?.isGroup).toBe(false);
    expect(inbound?.replyToMessageId).toBe("100");
    expect(inbound?.replyText).toBe("[Voice]");
    expect(inbound?.replyAttachments).toEqual([
      {
        type: "voice",
        fileId: "replied_voice_file",
        fileName: "voice_uniq_v_0.oga",
        mimeType: "audio/ogg",
      },
    ]);
  });

  it("contextToInbound correctly parses audio reply", () => {
    const mockCtx = {
      message: {
        message_id: 102,
        date: 1727527620,
        chat: { id: 123456, type: "private" },
        from: { id: 789, first_name: "Test" },
        reply_to_message: {
          message_id: 101,
          from: { id: 999, first_name: "Bot" },
          audio: {
            file_id: "audio_file_456",
            file_name: "song.mp3",
            mime_type: "audio/mpeg",
          },
        },
      },
    } as unknown as Context;

    const inbound = contextToInbound(mockCtx);
    expect(inbound?.replyText).toBe("[Audio: song.mp3]");
    expect(inbound?.replyAttachments).toEqual([
      {
        type: "audio",
        fileId: "audio_file_456",
        fileName: "song.mp3",
        mimeType: "audio/mpeg",
      },
    ]);
  });

  it("contextToInbound correctly parses video reply", () => {
    const mockCtx = {
      message: {
        message_id: 103,
        date: 1727527625,
        chat: { id: -1003691068764, type: "supergroup" },
        from: { id: 1498462969, first_name: "ronronner", last_name: "ruan" },
        text: "@atri65535_bot 这个",
        reply_to_message: {
          message_id: 102,
          from: { id: 1498462969, first_name: "ronronner", last_name: "ruan" },
          caption: "萝卜这个锁锁住了怎么打开",
          video: {
            file_id: "video_file_789",
            file_unique_id: "uniq_vid_1",
            file_name: "lock.mp4",
            mime_type: "video/mp4",
          },
        },
      },
    } as unknown as Context;

    const inbound = contextToInbound(mockCtx);
    expect(inbound?.replyText).toBe("萝卜这个锁锁住了怎么打开");
    expect(inbound?.replyAttachments).toEqual([
      {
        type: "video",
        fileId: "video_file_789",
        fileName: "lock.mp4",
        mimeType: "video/mp4",
      },
    ]);
  });

  it("registers message:voice and message:audio handlers and invokes messageHandler", async () => {
    const registeredEvents: Record<string, (ctx: Context) => Promise<void>> = {};
    const mockBot = {
      command: vi.fn(),
      on: vi.fn((event: string, handler: (ctx: Context) => Promise<void>) => {
        registeredEvents[event] = handler;
      }),
    };

    let receivedMsg: InboundMessage | undefined;
    const messageHandler = async (msg: InboundMessage) => {
      receivedMsg = msg;
    };

    const mockLogger = {
      error: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      debug: vi.fn(),
    };

    registerHandlers(
      mockBot as any,
      messageHandler,
      new Map(),
      mockLogger as any,
    );

    expect(registeredEvents["message:voice"]).toBeDefined();
    expect(registeredEvents["message:audio"]).toBeDefined();
    expect(registeredEvents["message:video"]).toBeDefined();
    expect(registeredEvents["message:video_note"]).toBeDefined();

    // Simulate incoming voice message
    const voiceCtx = {
      message: {
        message_id: 201,
        date: 1727527650,
        chat: { id: 123456, type: "private" },
        from: { id: 789, first_name: "Shine" },
        voice: {
          file_id: "tg_voice_abc",
          file_unique_id: "uniq_voice_999",
          duration: 5,
          mime_type: "audio/ogg",
        },
      },
      me: { id: 999, username: "AtriBot" },
    } as unknown as Context;

    await registeredEvents["message:voice"](voiceCtx);

    expect(receivedMsg).toBeDefined();
    expect(receivedMsg?.channelType).toBe("telegram");
    expect(receivedMsg?.chatId).toBe("123456");
    expect(receivedMsg?.attachments).toEqual([
      {
        type: "voice",
        fileId: "tg_voice_abc",
        fileName: "voice_uniq_voice_999.oga",
        mimeType: "audio/ogg",
      },
    ]);

    // Simulate incoming audio message
    const audioCtx = {
      message: {
        message_id: 202,
        date: 1727527660,
        chat: { id: 123456, type: "private" },
        from: { id: 789, first_name: "Shine" },
        caption: "check this audio",
        audio: {
          file_id: "tg_audio_def",
          file_unique_id: "uniq_audio_888",
          file_name: "speech.mp3",
          duration: 12,
          mime_type: "audio/mpeg",
        },
      },
      me: { id: 999, username: "AtriBot" },
    } as unknown as Context;

    await registeredEvents["message:audio"](audioCtx);

    expect(receivedMsg?.chatId).toBe("123456");
    expect(receivedMsg?.text).toBe("check this audio");
    expect(receivedMsg?.attachments).toEqual([
      {
        type: "audio",
        fileId: "tg_audio_def",
        fileName: "speech.mp3",
        mimeType: "audio/mpeg",
      },
    ]);

    // Simulate incoming group video message with trigger word
    const videoCtx = {
      message: {
        message_id: 203,
        date: 1727527670,
        chat: { id: -1003691068764, type: "supergroup" },
        from: { id: 1498462969, first_name: "ronronner" },
        caption: "萝卜这个锁锁住了怎么打开",
        video: {
          file_id: "tg_video_xyz",
          file_unique_id: "uniq_vid_777",
          duration: 8,
          mime_type: "video/mp4",
        },
      },
      me: { id: 999, username: "atri65535_bot" },
    } as unknown as Context;

    registerHandlers(
      mockBot as any,
      messageHandler,
      new Map(),
      mockLogger as any,
      undefined,
      () => ["萝卜", "山田"],
    );

    await registeredEvents["message:video"](videoCtx);

    expect(receivedMsg?.chatId).toBe("-1003691068764");
    expect(receivedMsg?.text).toBe("萝卜这个锁锁住了怎么打开");
    expect(receivedMsg?.attachments).toEqual([
      {
        type: "video",
        fileId: "tg_video_xyz",
        fileName: "video_uniq_vid_777.mp4",
        mimeType: "video/mp4",
      },
    ]);
  });
});
