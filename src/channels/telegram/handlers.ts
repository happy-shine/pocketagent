import type { Bot, Context } from "grammy";
import type { InboundMessage, MessageHandler, CommandHandler, Attachment } from "../types.js";
import type { Logger } from "pino";
import type { MessageStore } from "../../sessions/message-store.js";
import { richMessageText } from "./rich.js";

interface MediaBuffer {
  startedAt: number;
  flush: () => void;
  messages: Array<{ msg: InboundMessage; attachments: Attachment[] }>;
  timer: ReturnType<typeof setTimeout>;
  text: string | null;
}
type MediaBuffers = Map<string, MediaBuffer>;

function videoAttachment(video: { file_id: string; file_name?: string; mime_type?: string }): Attachment {
  return { type: "video", fileId: video.file_id, fileName: video.file_name, mimeType: video.mime_type };
}

// Items of an album arrive one by one; it is complete when none has come for a while
const MEDIA_GROUP_WAIT_MS = 500;
const MEDIA_GROUP_MAX_WAIT_MS = 5000;
// Callback data of reply buttons whose label does not fit there (see choiceKeyboard)
const PICK_PREFIX = "pick";

/**
 * Buttons that answer with their own label. Callback data is limited to 64 bytes, about 21 Chinese characters, so a
 * longer label is looked up from the pressed button; likewise one that looks like a bot menu's "model:opus".
 */
export function choiceKeyboard(labels: string[]): Array<Array<{ text: string; callback_data: string }>> {
  const buttons = labels.map((text, i) => ({
    text,
    callback_data: Buffer.byteLength(text) > 64 || text.includes(":") ? `${PICK_PREFIX}:${i}` : text,
  }));
  // Side by side, long labels would be cut to a few characters on a phone
  return labels.join("").length > 40 ? buttons.map((b) => [b]) : [buttons];
}

const callbackHandlers = new Map<string, (ctx: Context) => Promise<void>>();

export function onCallback(prefix: string, handler: (ctx: Context) => Promise<void>): void {
  callbackHandlers.set(prefix, handler);
}

let messageStore: MessageStore | undefined;

export function setMessageStore(store: MessageStore): void {
  messageStore = store;
}

function recordGroupMessage(msg: InboundMessage, text: string, media?: string[]): void {
  if (!messageStore) return;
  messageStore.append(msg.chatId, {
    id: msg.messageId,
    ts: msg.timestamp,
    sender: msg.senderName,
    senderId: msg.senderId,
    text,
    media,
    replyToId: msg.replyToMessageId,
    replyToSender: msg.replySenderName,
    replyToText: msg.replyText,
    threadId: msg.threadId,
  });
}

export function registerHandlers(
  bot: Bot,
  messageHandler: MessageHandler | undefined,
  commandHandlers: Map<string, CommandHandler>,
  log: Logger,
  adapterCallbackHandlers?: Map<string, (ctx: Context) => Promise<void>>,
  getTriggerWords?: (chatId: string) => string[],
): void {
  const mediaGroupBuffers: MediaBuffers = new Map();
  for (const [cmd, handler] of commandHandlers) {
    bot.command(cmd, (ctx) => {
      const msg = contextToInbound(ctx);
      if (!msg) return;
      msg.text = (ctx.message?.text ?? "").replace(/^\S+\s*/, "").trim();
      handler(msg).catch((err: unknown) => {
        log.error({ error: err instanceof Error ? err.message : String(err), cmd }, "Command handler failed");
      });
    });
  }

  bot.on("message:text", (ctx) => {
    // The bot's own commands were handled above; "/etc/hosts is wrong" is a message
    const addressee = /^\/\w+@(\w+)/.exec(ctx.message.text)?.[1];
    if (addressee && addressee.toLowerCase() !== ctx.me?.username?.toLowerCase()) return;
    if (!messageHandler) return;
    const msg = contextToInbound(ctx);
    if (!msg) return;

    if (msg.isGroup) {
      recordGroupMessage(msg, ctx.message.text);

      const triggers = getTriggerWords?.(msg.chatId);
      const result = checkGroupMention(ctx, msg, ctx.message.text, triggers);
      if (result === null || (!result && !msg.replyAttachments?.length)) return;
      msg.text = result;
    }

    messageHandler(msg).catch((err: unknown) => {
      log.error({ error: err instanceof Error ? err.message : String(err) }, "Message handler failed");
    });
  });

  function handleVisual(ctx: Context, attachment: Attachment) {
    if (!messageHandler) return;
    const msg = contextToInbound(ctx);
    if (!msg || !ctx.message) return;

    const caption = ctx.message.caption ?? "";
    const mediaGroupId = ctx.message.media_group_id;
    let triggerText: string | null = caption;

    if (msg.isGroup) {
      const label = attachment.type === "video" ? "[Video]" : "[Photo]";
      recordGroupMessage(msg, caption ? `${label} ${caption}` : label, [`${attachment.type}:${attachment.fileId}`]);

      triggerText = checkGroupMention(ctx, msg, caption, getTriggerWords?.(msg.chatId));
      if (triggerText === null && !mediaGroupId) return;
    }
    msg.text = triggerText ?? "";
    if (mediaGroupId) {
      bufferMediaGroup(mediaGroupBuffers, mediaGroupId, msg, [attachment], triggerText, messageHandler, log);
    } else {
      msg.attachments = [attachment];
      messageHandler(msg).catch((err: unknown) => {
        log.error({ error: err instanceof Error ? err.message : String(err) }, "Visual media handler failed");
      });
    }
  }

  bot.on("message:photo", (ctx) => {
    const photos = ctx.message.photo;
    handleVisual(ctx, { type: "photo", fileId: photos[photos.length - 1].file_id });
  });

  bot.on("message:video", (ctx) => {
    handleVisual(ctx, videoAttachment(ctx.message.video));
  });

  bot.on("callback_query:data", async (ctx) => {
    let data = ctx.callbackQuery.data;
    if (!data) return;
    // Fails for a press from a while ago, which still counts
    const answer = () => ctx.answerCallbackQuery().catch((err: unknown) => {
      log.debug({ error: err instanceof Error ? err.message : String(err) }, "Could not answer callback query");
    });

    const prefix = data.split(":")[0];
    // The bot's own menus always send "<menu>:<value>"; a bare "model" is a reply button with that label
    const systemHandler = data.includes(":") ? adapterCallbackHandlers?.get(prefix) ?? callbackHandlers.get(prefix) : undefined;
    if (systemHandler) {
      await answer();
      // Not awaited: updates are handled one at a time, and a slow menu (model discovery, a rate-limited edit)
      // would hold up every chat of the bot, /stop included
      systemHandler(ctx).catch((err: unknown) => {
        log.error({ error: err instanceof Error ? err.message : String(err) }, "Menu button handler failed");
      });
      return;
    }

    if (!messageHandler) return;
    await answer();

    const orig = ctx.callbackQuery.message;
    if (prefix === PICK_PREFIX) {
      const keyboard = orig && "reply_markup" in orig ? orig.reply_markup?.inline_keyboard : undefined;
      const picked = keyboard?.flat().find((b) => "callback_data" in b && b.callback_data === data);
      if (!picked) return;
      data = picked.text;
    }

    const removeButtons = () => ctx.editMessageReplyMarkup({ reply_markup: { inline_keyboard: [] } });
    try {
      if (orig && "text" in orig && orig.text) {
        // With its entities, or the reply would lose its formatting (code, links, bold)
        await ctx.editMessageText(orig.text + `\n\n→ ${data}`, {
          entities: orig.entities,
          reply_markup: { inline_keyboard: [] },
        }).catch(removeButtons); // a reply close to the length limit has no room for the choice
      } else if (orig) {
        // A rich message has no text to add the choice to
        await removeButtons();
      }
    } catch {}

    const chat = ctx.callbackQuery.message?.chat;
    const from = ctx.callbackQuery.from;
    if (!chat) return;

    const msg: InboundMessage = {
      channelType: "telegram",
      chatId: String(chat.id),
      senderId: String(from.id),
      senderName: [from.first_name, from.last_name].filter(Boolean).join(" ") || "Unknown",
      messageId: String(ctx.callbackQuery.message?.message_id ?? ""),
      text: data,
      isGroup: chat.type === "group" || chat.type === "supergroup",
      timestamp: Math.floor(Date.now() / 1000),
      threadId: orig && "is_topic_message" in orig && orig.is_topic_message && orig.message_thread_id
        ? String(orig.message_thread_id)
        : undefined,
      raw: ctx.callbackQuery,
    };

    messageHandler(msg).catch((err: unknown) => {
      log.error({ error: err instanceof Error ? err.message : String(err) }, "Callback handler failed");
    });
  });

  bot.on("message:document", (ctx) => {
    if (!messageHandler) return;
    const msg = contextToInbound(ctx);
    if (!msg) return;
    let triggered = true;

    const caption = ctx.message.caption ?? "";

    if (msg.isGroup) {
      const doc = ctx.message.document;
      const fileName = doc?.file_name;
      recordGroupMessage(
        msg,
        caption ? `[File: ${fileName ?? "document"}] ${caption}` : `[File: ${fileName ?? "document"}]`,
        doc ? [`document:${doc.file_id}:${fileName ?? ""}`] : undefined,
      );

      const triggers = getTriggerWords?.(msg.chatId);
      const result = checkGroupMention(ctx, msg, caption, triggers);
      const mediaGroupId = ctx.message.media_group_id;
      if (result === null && !mediaGroupId) return;
      triggered = result !== null;
      msg.text = result ?? "";
    } else {
      msg.text = caption;
    }

    const doc = ctx.message.document;
    const attachment: Attachment = {
      type: "document",
      fileId: doc.file_id,
      fileName: doc.file_name,
      mimeType: doc.mime_type,
    };

    const mediaGroupId = ctx.message.media_group_id;
    if (mediaGroupId) {
      bufferMediaGroup(mediaGroupBuffers, mediaGroupId, msg, [attachment], triggered ? msg.text : null, messageHandler, log);
    } else {
      msg.attachments = [attachment];
      messageHandler(msg).catch((err: unknown) => {
        log.error({ error: err instanceof Error ? err.message : String(err) }, "Document handler failed");
      });
    }
  });

  bot.on("message:voice", (ctx) => {
    if (!messageHandler) return;
    const msg = contextToInbound(ctx);
    if (!msg) return;

    const caption = ctx.message.caption ?? "";

    if (msg.isGroup) {
      const voice = ctx.message.voice;
      recordGroupMessage(msg, caption ? `[Voice] ${caption}` : "[Voice]", [`voice:${voice.file_id}`]);

      const triggers = getTriggerWords?.(msg.chatId);
      const result = checkGroupMention(ctx, msg, caption, triggers);
      if (result === null) return;
      msg.text = result;
    } else {
      msg.text = caption;
    }

    const voice = ctx.message.voice;
    const attachment: Attachment = {
      type: "voice",
      fileId: voice.file_id,
      fileName: `voice_${voice.file_unique_id}.oga`,
      mimeType: voice.mime_type ?? "audio/ogg",
    };

    msg.attachments = [attachment];
    messageHandler(msg).catch((err: unknown) => {
      log.error({ error: err instanceof Error ? err.message : String(err) }, "Voice handler failed");
    });
  });

  bot.on("message:audio", (ctx) => {
    if (!messageHandler) return;
    const msg = contextToInbound(ctx);
    if (!msg) return;
    let triggered = true;

    const caption = ctx.message.caption ?? "";
    const audio = ctx.message.audio;
    const fileName = audio.file_name ?? `audio_${audio.file_unique_id}.mp3`;

    if (msg.isGroup) {
      recordGroupMessage(msg, caption ? `[Audio: ${fileName}] ${caption}` : `[Audio: ${fileName}]`, [`audio:${audio.file_id}:${fileName}`]);

      const triggers = getTriggerWords?.(msg.chatId);
      const result = checkGroupMention(ctx, msg, caption, triggers);
      const mediaGroupId = ctx.message.media_group_id;
      if (result === null && !mediaGroupId) return;
      triggered = result !== null;
      msg.text = result ?? "";
    } else {
      msg.text = caption;
    }

    const attachment: Attachment = {
      type: "audio",
      fileId: audio.file_id,
      fileName,
      mimeType: audio.mime_type ?? "audio/mpeg",
    };

    const mediaGroupId = ctx.message.media_group_id;
    if (mediaGroupId) {
      bufferMediaGroup(mediaGroupBuffers, mediaGroupId, msg, [attachment], triggered ? msg.text : null, messageHandler, log);
    } else {
      msg.attachments = [attachment];
      messageHandler(msg).catch((err: unknown) => {
        log.error({ error: err instanceof Error ? err.message : String(err) }, "Audio handler failed");
      });
    }
  });
}

/**
 * The message a message answers. In a forum topic Telegram fills `reply_to_message` of every message that answers
 * nothing with the service message that opened the topic; that is not a reply.
 */
function repliedMessage<T extends { reply_to_message?: { forum_topic_created?: unknown } }>(
  msg: T | undefined,
): T["reply_to_message"] | undefined {
  const reply = msg?.reply_to_message;
  return reply?.forum_topic_created ? undefined : reply;
}

export function checkGroupMention(
  ctx: Context,
  _msg: InboundMessage,
  text: string,
  triggerWords?: string[],
): string | null {
  const botUsername = ctx.me?.username;
  const isReplyToBot = repliedMessage(ctx.message)?.from?.id === ctx.me?.id;
  // Not @mybot2 when the bot is @mybot
  const mention = new RegExp(`@${botUsername}(?!\\w)`, "gi");
  const isMentioned = Boolean(botUsername) && mention.test(text);
  const matchedTrigger = triggerWords?.some((word) => {
    const trimmed = word.trim();
    return trimmed.length > 0 && text.toLowerCase().includes(trimmed.toLowerCase());
  });

  if (!isMentioned && !isReplyToBot && !matchedTrigger) return null;

  return isMentioned ? text.replace(mention, "").trim() : text;
}

function bufferMediaGroup(
  mediaGroupBuffers: MediaBuffers,
  mediaGroupId: string,
  msg: InboundMessage,
  attachments: Attachment[],
  text: string | null,
  handler: MessageHandler,
  log: Logger,
): void {
  const key = JSON.stringify([msg.chatId, mediaGroupId]);
  const existing = mediaGroupBuffers.get(key);

  if (existing) {
    existing.messages.push({ msg, attachments });
    if (text !== null && !existing.text) existing.text = text;
    clearTimeout(existing.timer);
    const left = existing.startedAt + MEDIA_GROUP_MAX_WAIT_MS - Date.now();
    existing.timer = setTimeout(existing.flush, Math.max(0, Math.min(MEDIA_GROUP_WAIT_MS, left)));
    return;
  }

  const buffer: MediaBuffer = {
    startedAt: Date.now(),
    messages: [{ msg, attachments }],
    text,
    flush: () => {
      mediaGroupBuffers.delete(key);
      const buf = buffer;
      if (buf.messages.length === 0) return;

      const base = buf.messages[0].msg;
      if (buf.text === null) return;
      base.text = buf.text;
      base.attachments = buf.messages.flatMap((m) => m.attachments);

      handler(base).catch((err: unknown) => {
        log.error({ error: err instanceof Error ? err.message : String(err) }, "Media group handler failed");
      });
    },
    timer: setTimeout(() => buffer.flush(), MEDIA_GROUP_WAIT_MS),
  };

  mediaGroupBuffers.set(key, buffer);
}

export function contextToInbound(ctx: Context): InboundMessage | null {
  const msg = ctx.message;
  if (!msg) return null;

  const chatId = String(msg.chat.id);
  const senderId = String(msg.from?.id ?? "unknown");
  const senderName = [msg.from?.first_name, msg.from?.last_name].filter(Boolean).join(" ") || "Unknown";

  const reply = repliedMessage(msg);
  let replyText: string | undefined;
  let replySenderName: string | undefined;
  let replyIsQuote = false;
  const replyAttachments: Attachment[] = [];
  if (reply) {
    replySenderName = [reply.from?.first_name, reply.from?.last_name].filter(Boolean).join(" ") || undefined;
    const quoteText = (msg as unknown as Record<string, unknown>).quote as { text?: string } | undefined;
    if (quoteText?.text) {
      replyText = quoteText.text;
      replyIsQuote = true;
    } else {
      replyText = reply.text ?? reply.caption ?? (reply.rich_message ? richMessageText(reply.rich_message) || undefined : undefined);
    }

    const r = reply as unknown as Record<string, unknown>;
    if (r.photo) {
      const photos = r.photo as Array<{ file_id: string }>;
      const largest = photos[photos.length - 1];
      if (largest) replyAttachments.push({ type: "photo", fileId: largest.file_id });
      if (!replyText) replyText = "[Photo]";
    }
    if (reply.video) {
      replyAttachments.push(videoAttachment(reply.video));
      if (!replyText) replyText = "[Video]";
    }
    if (r.document) {
      const doc = r.document as { file_id: string; file_name?: string; mime_type?: string };
      replyAttachments.push({
        type: "document",
        fileId: doc.file_id,
        fileName: doc.file_name,
        mimeType: doc.mime_type,
      });
      if (!replyText) replyText = doc.file_name ? `[File: ${doc.file_name}]` : "[Document]";
    }
    if (r.voice) {
      const v = r.voice as { file_id: string; file_unique_id?: string; mime_type?: string };
      replyAttachments.push({
        type: "voice",
        fileId: v.file_id,
        fileName: v.file_unique_id ? `voice_${v.file_unique_id}.oga` : "voice.oga",
        mimeType: v.mime_type ?? "audio/ogg",
      });
      if (!replyText) replyText = "[Voice]";
    }
    if (r.audio) {
      const a = r.audio as { file_id: string; file_unique_id?: string; file_name?: string; mime_type?: string };
      replyAttachments.push({
        type: "audio",
        fileId: a.file_id,
        fileName: a.file_name ?? (a.file_unique_id ? `audio_${a.file_unique_id}.mp3` : "audio.mp3"),
        mimeType: a.mime_type ?? "audio/mpeg",
      });
      if (!replyText) replyText = a.file_name ? `[Audio: ${a.file_name}]` : "[Audio]";
    }
  }

  return {
    channelType: "telegram",
    chatId,
    senderId,
    senderName,
    messageId: String(msg.message_id),
    text: msg.text ?? msg.caption ?? "",
    isGroup: msg.chat.type === "group" || msg.chat.type === "supergroup",
    timestamp: msg.date,
    // Replies in any supergroup carry message_thread_id too; only a forum topic is a thread of its own
    threadId: msg.is_topic_message && msg.message_thread_id ? String(msg.message_thread_id) : undefined,
    replyToMessageId: reply?.message_id ? String(reply.message_id) : undefined,
    replyText,
    replySenderName,
    replyIsQuote,
    replyAttachments: replyAttachments.length > 0 ? replyAttachments : undefined,
    raw: msg,
  };
}
