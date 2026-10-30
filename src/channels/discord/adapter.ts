import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import {
  Client,
  GatewayIntentBits,
  Partials,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  REST,
  Routes,
  SlashCommandBuilder,
  type Message,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
} from "discord.js";
import type { Logger } from "pino";
import type {
  ChannelAdapter,
  OutboundMessage,
  MessageHandler,
  CommandHandler,
  InlineButton,
  InboundMessage,
  Attachment,
  HistoryMessage,
} from "../types.js";
import type { MessageStore } from "../../sessions/message-store.js";
import { prepareDiscordText } from "./formatter.js";

export function extractEmbedText(embeds?: readonly any[]): string {
  if (!embeds || embeds.length === 0) return "";
  const parts: string[] = [];
  for (const emb of embeds) {
    if (!emb) continue;
    const embParts: string[] = [];
    if (emb.author?.name) {
      embParts.push(emb.author.url ? `${emb.author.name} (${emb.author.url})` : emb.author.name);
    }
    if (emb.title) {
      embParts.push(emb.url ? `${emb.title} (${emb.url})` : emb.title);
    } else if (emb.url) {
      embParts.push(emb.url);
    }
    if (emb.description) embParts.push(emb.description);
    if (emb.fields && emb.fields.length > 0) {
      for (const field of emb.fields) {
        if (field.name || field.value) {
          embParts.push(`${field.name}: ${field.value}`);
        }
      }
    }
    if (emb.footer?.text) {
      embParts.push(emb.footer.text);
    }
    if (embParts.length === 0 && (emb.image?.url || emb.thumbnail?.url)) {
      embParts.push(`[Embed Image: ${emb.image?.url || emb.thumbnail?.url}]`);
    }
    if (embParts.length > 0) {
      parts.push(embParts.join("\n\n"));
    }
  }
  return parts.join("\n\n").trim();
}

export function extractDiscordAttachments(attachments?: any): Attachment[] {
  const result: Attachment[] = [];
  if (!attachments) return result;
  const list = typeof attachments.values === "function"
    ? Array.from(attachments.values())
    : Array.isArray(attachments)
      ? attachments
      : [];
  for (const att of list as any[]) {
    if (!att || !att.url) continue;
    const isPhoto = att.contentType?.startsWith("image/") || /\.(png|jpe?g|webp|gif)$/i.test(att.name || "");
    const isAudio = att.contentType?.startsWith("audio/") || /\.(mp3|ogg|oga|wav|m4a|aac|flac)$/i.test(att.name || "");
    const isVoice = att.waveform !== null && att.waveform !== undefined;
    result.push({
      type: isPhoto ? "photo" : (isVoice ? "voice" : (isAudio ? "audio" : "document")),
      fileId: att.url,
      fileName: att.name || undefined,
      mimeType: att.contentType ?? undefined,
    });
  }
  return result;
}

export function extractSnapshotDetails(snapshots?: any): { text: string; attachments: Attachment[] } {
  if (!snapshots) return { text: "", attachments: [] };
  const list = typeof snapshots.values === "function"
    ? Array.from(snapshots.values())
    : Array.isArray(snapshots)
      ? snapshots
      : [];
  if (list.length === 0) return { text: "", attachments: [] };

  const texts: string[] = [];
  const attachments: Attachment[] = [];

  for (const snap of list as any[]) {
    const authorName =
      snap.member?.displayName ||
      snap.author?.displayName ||
      snap.author?.globalName ||
      snap.author?.username;
    let timeStr = "";
    const rawTs = snap.createdTimestamp ?? snap.createdAt ?? snap.timestamp;
    if (rawTs) {
      const dt = rawTs instanceof Date ? rawTs : new Date(typeof rawTs === "number" && rawTs < 1e12 ? rawTs * 1000 : rawTs);
      if (!isNaN(dt.getTime())) {
        const pad = (n: number) => String(n).padStart(2, "0");
        timeStr = `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())} ${pad(dt.getHours())}:${pad(dt.getMinutes())}`;
      }
    }
    const headerParts = [authorName, timeStr].filter(Boolean);
    const header = headerParts.length > 0 ? `[${headerParts.join(" | ")}]` : "";

    let snapText = (snap.content || "").trim();
    const embedText = snap.embeds ? extractEmbedText(snap.embeds) : "";
    if (embedText) {
      snapText = snapText ? `${snapText}\n\n${embedText}` : embedText;
    }
    const snapAttachments = extractDiscordAttachments(snap.attachments);
    attachments.push(...snapAttachments);

    if (snapText) {
      texts.push(header ? `${header}\n${snapText}` : snapText);
    } else if (snapAttachments.length > 0) {
      const attDesc = snapAttachments.map((a) => `[${a.type}: ${a.fileName || a.type}]`).join(" ");
      texts.push(header ? `${header}\n${attDesc}` : attDesc);
    }
  }

  return {
    text: texts.join("\n\n---\n\n").trim(),
    attachments,
  };
}

export class DiscordAdapter implements ChannelAdapter {
  readonly type = "discord";
  private token: string;
  private log: Logger;
  private client?: Client;
  // Reaction this bot last put on a message, so the next one can replace it
  private ownReactions = new Map<string, string>();
  private messageHandler?: MessageHandler;
  private commandHandlers = new Map<string, CommandHandler>();
  private callbackHandlers = new Map<string, (ctx: any) => Promise<void>>();
  private activeSlashInteractions = new Map<string, ChatInputCommandInteraction>();
  // A button click arrives with the interaction's id, which is not a message; replies to it go to the message that
  // carried the buttons instead, or Discord shows them as replying to a message that cannot be loaded
  private buttonMessageIds = new Map<string, string>();
  private stopped = false;
  private messageStore?: MessageStore;
  private botName = "PocketAgent";
  private outboundCallback?: (chatId: string, text: string, messageId: string) => void;
  private recentMessagesCache = new Map<string, { id: string; sender: string; text: string }>();
  private forwarderBotIds = new Set<string>();
  private triggerWordsResolver?: (guildOrChannelId: string) => string[];
  username?: string;

  constructor(token: string, log: Logger) {
    this.token = token;
    this.log = log.child({ module: "discord" });
  }

  setTriggerWordsResolver(resolver: (guildOrChannelId: string) => string[]): void {
    this.triggerWordsResolver = resolver;
  }

  setForwarderBotIds(ids: string[] | Set<string>): void {
    this.forwarderBotIds = new Set(ids);
  }

  setMessageStore(store: MessageStore, botName?: string): void {
    this.messageStore = store;
    if (botName) this.botName = botName;
  }

  private cacheMessage(msg: any): void {
    if (!msg || !msg.id) return;
    let text = msg.content || msg.text || "";
    if (!text && msg.embeds && msg.embeds.length > 0) {
      text = msg.embeds.map((e: any) => e.title || e.description || "").filter(Boolean).join(" ");
    }
    const sender = msg.author?.displayName || msg.author?.username || msg.sender || "Unknown";
    this.recentMessagesCache.set(msg.id, { id: msg.id, sender, text });
    if (this.recentMessagesCache.size > 500) {
      const oldestKey = this.recentMessagesCache.keys().next().value;
      if (oldestKey) this.recentMessagesCache.delete(oldestKey);
    }
  }

  private recordOutbound(_chatId: string, _messageId: string, _text: string): void {
    // Discord uses cloud-only context retrieval; no local database writes needed
  }

  async fetchHistory(channelId: string, limit = 100): Promise<HistoryMessage[]> {
    if (!this.client || !this.client.isReady()) {
      return [];
    }

    try {
      const channel = await this.client.channels.fetch(channelId).catch(() => null);
      if (!channel || !channel.isTextBased()) {
        return [];
      }

      const fetched = await (channel as any).messages.fetch({ limit: Math.min(limit, 100) });
      const sorted = Array.from(fetched.values()).reverse();

      // Build quick lookup map from this batch
      const batchMap = new Map<string, any>();
      for (const m of fetched.values()) {
        batchMap.set(m.id, m);
        this.cacheMessage(m);
      }

      return sorted.map((msg: any) => {
        let content = msg.content || "";
        if (!content && msg.embeds?.length > 0) {
          content = extractEmbedText(msg.embeds);
        }

        const attachments = extractDiscordAttachments(msg.attachments);
        if (msg.messageSnapshots && msg.messageSnapshots.size > 0) {
          const snap = extractSnapshotDetails(msg.messageSnapshots);
          if (snap.text) {
            content = content ? `${content}\n\n[转发消息]:\n${snap.text}` : `[转发消息]:\n${snap.text}`;
          }
          attachments.push(...snap.attachments);
        }
        const media = attachments.map((a) => `${a.type}:${a.fileId}:${a.fileName ?? ""}`);

        let replyToId: string | undefined;
        let replyToSender: string | undefined;
        let replyToText: string | undefined;

        const replyId = msg.reference?.messageId;
        if (replyId) {
          replyToId = replyId;
          const refFromBatch = batchMap.get(replyId);
          if (refFromBatch) {
            replyToSender = refFromBatch.author?.displayName || refFromBatch.author?.username;
            replyToText = refFromBatch.content || "";
            if (!replyToText && refFromBatch.embeds?.length > 0) {
              replyToText = refFromBatch.embeds.map((e: any) => e.title || e.description || "").filter(Boolean).join(" ");
            }
          } else if (msg.referencedMessage) {
            replyToSender = msg.referencedMessage.author?.displayName || msg.referencedMessage.author?.username;
            replyToText = msg.referencedMessage.content || "";
          } else {
            const cached = this.recentMessagesCache.get(replyId);
            if (cached) {
              replyToSender = cached.sender;
              replyToText = cached.text;
            }
          }
        }

        return {
          id: msg.id,
          ts: Math.floor(msg.createdTimestamp / 1000),
          sender: msg.author.displayName || msg.author.username,
          senderId: msg.author.id,
          text: content,
          media: media.length > 0 ? media : undefined,
          replyToId,
          replyToSender,
          replyToText,
        };
      });
    } catch (err) {
      this.log.error({ error: err, channelId }, "Failed to fetch Discord history from cloud");
      return [];
    }
  }

  onOutbound(cb: (chatId: string, text: string, messageId: string) => void): void {
    this.outboundCallback = cb;
  }

  advanceCursorForSession(sessionId: string, messageId: string): void {
    this.messageStore?.advanceCursor(sessionId, messageId);
  }

  onMessage(handler: MessageHandler): void {
    this.messageHandler = handler;
  }

  onCommand(command: string, handler: CommandHandler): void {
    this.commandHandlers.set(command, handler);
  }

  onCallback(prefix: string, handler: (ctx: any) => Promise<void>): void {
    this.callbackHandlers.set(prefix, handler);
  }

  async start(): Promise<void> {
    const baseIntents = [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.DirectMessages,
    ];
    const fullIntents = [
      ...baseIntents,
      GatewayIntentBits.MessageContent,
    ];

    const createClient = (intents: GatewayIntentBits[]) => {
      return new Client({
        intents,
        partials: [Partials.Channel, Partials.Message],
      });
    };

    let client = createClient(fullIntents);

    try {
      await client.login(this.token);
    } catch (err: any) {
      if (err?.message?.includes("disallowed intents") || err?.code === "DisallowedIntents") {
        this.log.warn(
          "Discord login failed with MessageContent intent. Falling back to basic intents. (Note: Enable 'MESSAGE CONTENT INTENT' in Discord Developer Portal -> Bot -> Privileged Gateway Intents so bot can read channel messages)"
        );
        client.destroy();
        client = createClient(baseIntents);
        await client.login(this.token);
      } else {
        throw err;
      }
    }

    this.client = client;
    this.username = client.user?.tag || client.user?.username;
    this.log.info({ username: this.username }, "Discord bot connected successfully");

    this.registerSlashCommands().catch((err) => {
      this.log.warn({ error: err }, "Failed to register Discord slash commands");
    });

    client.on("messageCreate", async (message: Message) => {
      this.cacheMessage(message);

      // Ignore bot's own messages to avoid infinite feedback loops
      if (client.user && message.author.id === client.user.id) return;

      let text = message.content.trim();
      const isMentioned = client.user && (
        message.mentions.has(client.user, { ignoreRepliedUser: true }) ||
        text.includes(client.user.id)
      );
      if (client.user && isMentioned) {
        text = text.replace(new RegExp(`<@!?${client.user.id}>`, "g"), "").trim();
      }

      const inboundAttachments: Attachment[] = extractDiscordAttachments(message.attachments);

      // Extract forwarded message snapshots if present (Discord native forward feature)
      if ((message as any).messageSnapshots && (message as any).messageSnapshots.size > 0) {
        const snap = extractSnapshotDetails((message as any).messageSnapshots);
        if (snap.text) {
          text = text ? `${text}\n\n[转发消息]:\n${snap.text}` : `[转发消息]:\n${snap.text}`;
        }
        if (snap.attachments.length > 0) {
          inboundAttachments.push(...snap.attachments);
        }
      }

      let replyText: string | undefined;
      let replySenderName: string | undefined;
      let isReplyToBot = false;
      let isReplyToWebhook = false;
      const replyAttachments: Attachment[] = [];

      if (message.reference?.messageId) {
        try {
          const refMsg = await message.channel.messages.fetch(message.reference.messageId).catch(() => null);
          if (refMsg) {
            isReplyToBot = client.user ? refMsg.author?.id === client.user.id : false;
            // Webhook messages have refMsg.webhookId, or designated forwarder bot IDs
            isReplyToWebhook = Boolean(refMsg.webhookId || (refMsg.author?.id && this.forwarderBotIds.has(refMsg.author.id)));
            replySenderName = refMsg.author?.displayName || refMsg.author?.username || undefined;
            replyText = refMsg.content || undefined;

            // Extract embed contents if text is empty (e.g. VIP highlight embed card)
            if (!replyText && refMsg.embeds && refMsg.embeds.length > 0) {
              const embedText = extractEmbedText(refMsg.embeds);
              if (embedText) {
                replyText = embedText;
              }
            }

            // Extract forwarded content if refMsg has messageSnapshots
            if ((refMsg as any).messageSnapshots && (refMsg as any).messageSnapshots.size > 0) {
              const snap = extractSnapshotDetails((refMsg as any).messageSnapshots);
              if (snap.text) {
                replyText = replyText ? `${replyText}\n\n[转发消息]:\n${snap.text}` : `[转发消息]:\n${snap.text}`;
              }
              if (snap.attachments.length > 0) {
                replyAttachments.push(...snap.attachments);
              }
            }

            if (refMsg.attachments && refMsg.attachments.size > 0) {
              replyAttachments.push(...extractDiscordAttachments(refMsg.attachments));
            }

            if (!replyText && replyAttachments.length > 0) {
              const firstType = replyAttachments[0]?.type;
              if (firstType === "photo") {
                replyText = "[Photo]";
              } else if (firstType === "voice") {
                replyText = "[Voice]";
              } else if (firstType === "audio") {
                replyText = replyAttachments[0]?.fileName ? `[Audio: ${replyAttachments[0].fileName}]` : "[Audio]";
              } else {
                replyText = `[File: ${replyAttachments[0]?.fileName || "Document"}]`;
              }
            }
          }
        } catch {
          // Ignore reference fetch errors
        }

        // Fallback to MessageStore if reply text couldn't be retrieved via Discord API
        if (!replyText && this.messageStore) {
          const stored = this.messageStore.getRecent(message.channelId, 50).find((m) => m.id === message.reference?.messageId);
          if (stored) {
            replyText = stored.text;
            if (!replySenderName) replySenderName = stored.sender;
          }
        }
      }

      // Note: Discord conversation history is retrieved directly from Discord Cloud via fetchHistory,
      // without persisting to a local JSONL message database.

      // Incoming messages from bots are ignored unless they explicitly mention this bot OR directly reply to this bot
      if (message.author.bot && !isMentioned && !isReplyToBot) {
        return;
      }

      // If user replied with empty text (or just @bot mention in a reply), provide a default intent
      if (!text && (isReplyToBot || isReplyToWebhook || isMentioned || !message.guildId) && replyText) {
        text = "请针对被引用的这条消息进行分析和解读。";
      }

      const triggerWords = this.triggerWordsResolver?.(message.channelId || message.guildId || "");
      const matchedTrigger = triggerWords?.some((word) => {
        const trimmed = word.trim();
        return trimmed.length > 0 && text.toLowerCase().includes(trimmed.toLowerCase());
      }) ?? false;

      // In guild channels, respond only if:
      // 1) In Direct Message (DM), OR
      // 2) Bot is explicitly mentioned, OR
      // 3) Message is a reply specifically to the bot's message or a webhook/bot message, OR
      // 4) Message matches any configured trigger word, OR
      // 5) Message starts with command slash '/'
      const isDM = !message.guildId;
      if (!isDM && !isMentioned && !isReplyToBot && !isReplyToWebhook && !matchedTrigger && !text.startsWith("/")) {
        return;
      }

      if (!text && inboundAttachments.length === 0) {
        return;
      }

      const inbound: InboundMessage = {
        channelType: "discord",
        chatId: message.channelId,
        senderId: message.author.id,
        senderName: message.author.displayName || message.author.username,
        messageId: message.id,
        text,
        isGroup: Boolean(message.guildId),
        timestamp: Math.floor(message.createdTimestamp / 1000),
        replyToMessageId: message.reference?.messageId,
        replyText,
        replySenderName,
        replyAttachments: replyAttachments.length > 0 ? replyAttachments : undefined,
        attachments: inboundAttachments.length > 0 ? inboundAttachments : undefined,
        raw: message,
      };

      const cmdText = text.startsWith("/") ? text.slice(1).trim() : text;
      const parts = cmdText.split(/\s+/);
      const cmd = parts[0]?.toLowerCase();
      const args = cmdText.slice(cmd.length).trim();
      const handler = this.commandHandlers.get(cmd);
      if (handler && (text.startsWith("/") || isMentioned || isDM)) {
        inbound.text = args;
        try {
          await handler(inbound);
        } catch (err) {
          this.log.error({ error: err instanceof Error ? err.message : String(err), cmd }, "Discord command handler failed");
        }
        return;
      }

      if (this.messageHandler) {
        try {
          await this.messageHandler(inbound);
        } catch (err) {
          this.log.error({ error: err instanceof Error ? err.message : String(err) }, "Discord message handler failed");
        }
      }
    });

    client.on("interactionCreate", async (interaction) => {
      if (interaction.isChatInputCommand()) {
        const cmd = interaction.commandName.toLowerCase();
        const handler = this.commandHandlers.get(cmd);
        if (!handler) {
          await interaction.reply({ content: `Unknown command: /${cmd}`, ephemeral: true }).catch(() => {});
          return;
        }

        let textArg = "";
        const sub = interaction.options.getSubcommand(false);
        if (sub) textArg += sub + " ";
        const options = interaction.options.data;
        if (options && options.length > 0) {
          textArg += options.map((o) => String(o.value ?? "")).filter(Boolean).join(" ");
        }
        textArg = textArg.trim();

        await interaction.deferReply().catch(() => {});

        const inbound: InboundMessage = {
          channelType: "discord",
          chatId: interaction.channelId,
          senderId: interaction.user.id,
          senderName: interaction.user.displayName || interaction.user.username,
          messageId: interaction.id,
          text: textArg,
          isGroup: Boolean(interaction.guildId),
          timestamp: Math.floor(interaction.createdTimestamp / 1000),
          raw: interaction,
        };

        this.activeSlashInteractions.set(interaction.channelId, interaction);
        setTimeout(() => {
          if (this.activeSlashInteractions.get(interaction.channelId) === interaction) {
            this.activeSlashInteractions.delete(interaction.channelId);
          }
        }, 600000);

        try {
          await handler(inbound);
        } catch (err) {
          this.log.error({ error: err instanceof Error ? err.message : String(err), cmd }, "Discord slash command failed");
        } finally {
          if (this.activeSlashInteractions.get(interaction.channelId) === interaction) {
            this.activeSlashInteractions.delete(interaction.channelId);
            await interaction.deleteReply().catch(() => {});
          }
        }
        return;
      }

      if (!interaction.isButton()) return;
      const btnInteraction = interaction as ButtonInteraction;
      const customId = btnInteraction.customId;

      let matchedHandler: ((ctx: any) => Promise<void>) | undefined;
      for (const [prefix, handler] of this.callbackHandlers) {
        // Callback data is "<prefix>:<args>"; a bare prefix match would also catch AI-suggested buttons like "switch"
        if (customId === prefix || customId.startsWith(`${prefix}:`)) {
          matchedHandler = handler;
          break;
        }
      }

      if (matchedHandler) {
        const ctx = {
          data: customId,
          chatId: btnInteraction.channelId,
          senderId: btnInteraction.user.id,
          senderName: btnInteraction.user.displayName || btnInteraction.user.username,
          isGroup: Boolean(btnInteraction.guildId),
          editMessageText: async (newText: string) => {
            await btnInteraction.update({
              content: newText,
              components: [],
            });
          },
        };

        try {
          await matchedHandler(ctx);
        } catch (err) {
          this.log.error({ error: err instanceof Error ? err.message : String(err), customId }, "Discord button interaction failed");
        }
      } else {
        // If no callback handler matched, it's an interactive user button (e.g. from an AI prompt)
        const prevContent = btnInteraction.message?.content || "";
        await btnInteraction.update({
          content: prevContent ? `${prevContent}\n\n→ **${customId}**` : `→ **${customId}**`,
          components: [],
        }).catch(async () => {
          await btnInteraction.deferUpdate().catch(() => {});
        });
        if (btnInteraction.message?.id) {
          this.buttonMessageIds.set(btnInteraction.id, btnInteraction.message.id);
          if (this.buttonMessageIds.size > 500) {
            this.buttonMessageIds.delete(this.buttonMessageIds.keys().next().value!);
          }
        }
        const inbound: InboundMessage = {
          channelType: "discord",
          chatId: btnInteraction.channelId,
          senderId: btnInteraction.user.id,
          senderName: btnInteraction.user.displayName || btnInteraction.user.username,
          messageId: btnInteraction.id,
          text: customId,
          isGroup: Boolean(btnInteraction.guildId),
          timestamp: Math.floor(btnInteraction.createdTimestamp / 1000),
          replyToMessageId: btnInteraction.message?.id,
          raw: btnInteraction,
        };
        if (this.messageHandler) {
          try {
            await this.messageHandler(inbound);
          } catch (err) {
            this.log.error({ error: err instanceof Error ? err.message : String(err), customId }, "Discord button message handler failed");
          }
        }
      }
    });
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    if (this.client) {
      await this.client.destroy();
      this.client = undefined;
    }
    this.log.info("Discord adapter stopped");
  }

  async send(msg: OutboundMessage): Promise<string> {
    return (await this.deliver(msg)).primary;
  }

  async sendMessages(msg: OutboundMessage): Promise<string[]> {
    return (await this.deliver(msg)).ids;
  }

  /** Sends a message; `primary` is the id send() has always returned, `ids` those of every message posted. */
  private async deliver(msg: OutboundMessage): Promise<{ primary: string; ids: string[] }> {
    if (!this.client) return { primary: "", ids: [] };
    const ids: string[] = [];

    const chunks = prepareDiscordText(msg.text);
    const firstChunk = chunks[0] || msg.text;
    const files = msg.attachments?.map((a) => {
      const fileName = a.caption && /\.[a-z0-9]+$/i.test(a.caption) ? a.caption : basename(a.path);
      return {
        attachment: a.path,
        name: fileName,
        description: a.caption,
      };
    }) ?? [];

    const slashInteraction = this.activeSlashInteractions.get(msg.chatId);
    if (slashInteraction) {
      this.activeSlashInteractions.delete(msg.chatId);
      const payload: any = { content: firstChunk };
      if (files.length > 0) payload.files = files;
      const res = await slashInteraction.editReply(payload).catch(() => null);
      const resId = (res as any)?.id ?? "";
      if (resId) {
        ids.push(resId);
        this.recordOutbound(msg.chatId, resId, firstChunk);
        this.outboundCallback?.(msg.chatId, firstChunk, resId);
      }
      if (chunks.length > 1) {
        const channel = await this.client.channels.fetch(msg.chatId).catch(() => null);
        if (channel && channel.isTextBased()) {
          for (let i = 1; i < chunks.length; i++) {
            const followUp = await (channel as any).send({ content: chunks[i] }).catch(() => null);
            if (followUp?.id) {
              ids.push(followUp.id);
              this.recordOutbound(msg.chatId, followUp.id, chunks[i]);
              this.outboundCallback?.(msg.chatId, chunks[i], followUp.id);
            }
          }
        }
      }
      return { primary: resId, ids };
    }

    const channel = await this.client.channels.fetch(msg.chatId).catch(() => null);
    if (!channel || !channel.isTextBased()) return { primary: "", ids };

    let lastMsg: Message | undefined;
    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i];
      const isFirst = i === 0;
      const isLast = i === chunks.length - 1;
      const payload: any = { content: chunk };
      if (isFirst && msg.replyToMessageId) {
        const target = this.buttonMessageIds.get(msg.replyToMessageId) ?? msg.replyToMessageId;
        payload.reply = { messageReference: target, failIfNotExists: false };
      }
      if (isLast && files.length > 0) {
        payload.files = files;
      }
      lastMsg = await (channel as any).send(payload).catch((err: any) => {
        this.log.error({ error: err?.message, chatId: msg.chatId }, "Failed to send message to Discord channel");
        return undefined;
      });
      if (lastMsg) {
        ids.push(lastMsg.id);
        this.recordOutbound(msg.chatId, lastMsg.id, chunk);
        this.outboundCallback?.(msg.chatId, chunk, lastMsg.id);
      }
    }
    return { primary: lastMsg?.id ?? "", ids };
  }

  async sendWithButtons(chatId: string, text: string, buttons: InlineButton[][]): Promise<string> {
    if (!this.client) return "";

    const rows: ActionRowBuilder<ButtonBuilder>[] = [];
    for (const buttonRow of buttons.slice(0, 5)) {
      const row = new ActionRowBuilder<ButtonBuilder>();
      for (const btn of buttonRow.slice(0, 5)) {
        row.addComponents(
          new ButtonBuilder()
            .setCustomId(btn.data)
            .setLabel(btn.text.slice(0, 80))
            .setStyle(ButtonStyle.Primary)
        );
      }
      if (row.components.length > 0) {
        rows.push(row);
      }
    }

    const chunks = prepareDiscordText(text);
    const mainText = chunks[0] || text;

    const slashInteraction = this.activeSlashInteractions.get(chatId);
    if (slashInteraction) {
      this.activeSlashInteractions.delete(chatId);
      const res = await slashInteraction.editReply({
        content: mainText,
        components: rows,
      }).catch(() => null);
      const resId = (res as any)?.id ?? "";
      if (resId) {
        this.recordOutbound(chatId, resId, mainText);
        this.outboundCallback?.(chatId, mainText, resId);
      }
      if (chunks.length > 1) {
        const channel = await this.client.channels.fetch(chatId).catch(() => null);
        if (channel && channel.isTextBased()) {
          for (let i = 1; i < chunks.length; i++) {
            const followUp = await (channel as any).send({ content: chunks[i] }).catch(() => null);
            if (followUp?.id) {
              this.recordOutbound(chatId, followUp.id, chunks[i]);
              this.outboundCallback?.(chatId, chunks[i], followUp.id);
            }
          }
        }
      }
      return resId;
    }

    const channel = await this.client.channels.fetch(chatId).catch(() => null);
    if (!channel || !channel.isTextBased()) return "";

    const sent = await (channel as any).send({
      content: mainText,
      components: rows,
    }).catch((err: any) => {
      this.log.error({ error: err?.message, chatId }, "Failed to send Discord message with buttons");
      return null;
    });

    if (sent?.id) {
      this.recordOutbound(chatId, sent.id, mainText);
      this.outboundCallback?.(chatId, mainText, sent.id);
    }

    if (chunks.length > 1) {
      for (let i = 1; i < chunks.length; i++) {
        const followUp = await (channel as any).send({ content: chunks[i] }).catch(() => null);
        if (followUp?.id) {
          this.recordOutbound(chatId, followUp.id, chunks[i]);
          this.outboundCallback?.(chatId, chunks[i], followUp.id);
        }
      }
    }

    return sent?.id ?? "";
  }

  async editMessage(chatId: string, messageId: string, text: string, buttons?: string[]): Promise<void> {
    if (!this.client) return;
    const channel = await this.client.channels.fetch(chatId).catch(() => null);
    if (!channel || !channel.isTextBased()) return;
    const msg = await (channel as any).messages.fetch(messageId).catch(() => null);
    if (msg) {
      const chunks = prepareDiscordText(text);
      const firstChunk = chunks[0] || text;
      const payload: any = { content: firstChunk };
      if (buttons && buttons.length > 0) {
        const row = new ActionRowBuilder<ButtonBuilder>();
        for (const btn of buttons.slice(0, 5)) {
          row.addComponents(
            new ButtonBuilder()
              .setCustomId(btn)
              .setLabel(btn.slice(0, 80))
              .setStyle(ButtonStyle.Secondary)
          );
        }
        payload.components = [row];
      }
      await msg.edit(payload).catch((err: any) => {
        this.log.error({ error: err?.message, chatId, messageId }, "Failed to edit Discord message");
      });
      this.recordOutbound(chatId, messageId, firstChunk);
      this.outboundCallback?.(chatId, firstChunk, messageId);

      if (chunks.length > 1) {
        for (let i = 1; i < chunks.length; i++) {
          const followUp = await (channel as any).send({ content: chunks[i] }).catch((err: any) => {
            this.log.error({ error: err?.message, chatId }, "Failed to send follow-up Discord chunk");
            return null;
          });
          if (followUp?.id) {
            this.recordOutbound(chatId, followUp.id, chunks[i]);
            this.outboundCallback?.(chatId, chunks[i], followUp.id);
          }
        }
      }
    }
  }

  async setReaction(chatId: string, messageId: string, emoji: string | null): Promise<void> {
    if (!this.client?.user) return;
    try {
      const channel = await this.client.channels.fetch(chatId).catch(() => null);
      if (!channel || !channel.isTextBased()) return;
      const msg = await (channel as any).messages.fetch(messageId).catch(() => null);
      if (!msg) return;
      const prev = this.ownReactions.get(messageId);
      if (prev && prev !== emoji) {
        await msg.reactions.resolve(prev)?.users.remove(this.client.user.id).catch(() => {});
      }
      this.ownReactions.delete(messageId);
      if (!emoji) return;
      if (prev !== emoji) await msg.react(emoji);
      this.ownReactions.set(messageId, emoji);
      // Only recent messages get their reaction changed again
      if (this.ownReactions.size > 500) {
        this.ownReactions.delete(this.ownReactions.keys().next().value!);
      }
    } catch (err) {
      this.log.debug({ error: err instanceof Error ? err.message : String(err), chatId, messageId }, "Failed to set reaction");
    }
  }

  async deleteMessage(chatId: string, messageId: string): Promise<void> {
    if (!this.client) return;
    try {
      const channel = await this.client.channels.fetch(chatId).catch(() => null);
      if (channel && channel.isTextBased()) {
        const msg = await (channel as any).messages.fetch(messageId).catch(() => null);
        if (msg) await msg.delete().catch(() => {});
      }
    } catch {
      // Ignore delete errors
    }
  }

  async sendPhoto(chatId: string, filePath: string, caption?: string): Promise<string> {
    if (!existsSync(filePath)) throw new Error(`File not found: ${filePath}`);
    const channel = await this.client?.channels.fetch(chatId).catch(() => null);
    if (!channel || !channel.isTextBased()) throw new Error("Channel not found or not text-based");
    const sent = await (channel as any).send({
      content: caption || undefined,
      files: [{ attachment: filePath, name: basename(filePath) }],
    });
    this.recordOutbound(chatId, sent.id, `[Photo] ${caption ?? ""}`);
    return sent.id;
  }

  async sendDocument(chatId: string, filePath: string, caption?: string): Promise<string> {
    if (!existsSync(filePath)) throw new Error(`File not found: ${filePath}`);
    const channel = await this.client?.channels.fetch(chatId).catch(() => null);
    if (!channel || !channel.isTextBased()) throw new Error("Channel not found or not text-based");
    const sent = await (channel as any).send({
      content: caption || undefined,
      files: [{ attachment: filePath, name: basename(filePath) }],
    });
    this.recordOutbound(chatId, sent.id, `[Document] ${caption ?? ""}`);
    return sent.id;
  }

  async sendFile(chatId: string, filePath: string, caption?: string): Promise<void> {
    await this.sendDocument(chatId, filePath, caption);
  }

  async downloadFile(fileId: string, destDir: string, fileName?: string): Promise<string> {
    const resp = await fetch(fileId);
    if (!resp.ok) throw new Error(`Failed to download Discord file: ${resp.status}`);
    const buffer = Buffer.from(await resp.arrayBuffer());
    const ext = fileName && fileName.includes(".") ? fileName.slice(fileName.lastIndexOf(".")) : "";
    const ts = Date.now();
    const idSuffix = fileId.slice(-8).replace(/[^a-zA-Z0-9]/g, "");
    const baseName = fileName
      ? fileName.replace(/(\.[^.]+)$/, `_${ts}$1`).replace(/^([^.]+)$/, `$1_${ts}`)
      : `${ts}_${idSuffix}${ext}`;
    const localPath = join(destDir, baseName);
    mkdirSync(destDir, { recursive: true });
    writeFileSync(localPath, buffer);
    return localPath;
  }

  async sendTyping(chatId: string): Promise<void> {
    if (!this.client) return;
    const channel = await this.client.channels.fetch(chatId).catch(() => null);
    if (channel && channel.isTextBased()) {
      await (channel as any).sendTyping().catch(() => {});
    }
  }

  private async registerSlashCommands(): Promise<void> {
    if (!this.client?.user) return;
    const rest = new REST().setToken(this.token);
    const slashCommands = [
      new SlashCommandBuilder()
        .setName("engine")
        .setDescription("Switch active CLI engine (claude, codex, agy, grok)")
        .addStringOption((opt) => opt.setName("name").setDescription("Engine name (claude, codex, agy, grok)").setRequired(false)),
      new SlashCommandBuilder()
        .setName("model")
        .setDescription("Choose or view models supported by current engine")
        .addStringOption((opt) => opt.setName("name").setDescription("Model name or id").setRequired(false)),
      new SlashCommandBuilder()
        .setName("effort")
        .setDescription("Set reasoning effort depth (low, medium, high)")
        .addStringOption((opt) => opt.setName("level").setDescription("Effort level").setRequired(false)),
      new SlashCommandBuilder()
        .setName("status")
        .setDescription("View current session, engine, model & status"),
      new SlashCommandBuilder()
        .setName("new")
        .setDescription("Start a fresh session in a new workspace")
        .addStringOption((opt) => opt.setName("title").setDescription("Session title or engine").setRequired(false)),
      new SlashCommandBuilder()
        .setName("sessions")
        .setDescription("List and switch sessions")
        .addIntegerOption((opt) => opt.setName("number").setDescription("Session number to switch to").setRequired(false)),
      new SlashCommandBuilder()
        .setName("title")
        .setDescription("Set session title")
        .addStringOption((opt) => opt.setName("text").setDescription("New session title").setRequired(false)),
      new SlashCommandBuilder()
        .setName("btw")
        .setDescription("Ask a quick side question without modifying workspace files")
        .addStringOption((opt) => opt.setName("question").setDescription("Your question").setRequired(true)),
      new SlashCommandBuilder()
        .setName("queue")
        .setDescription("Run a message after the current task instead of adding it to the task")
        .addStringOption((opt) => opt.setName("message").setDescription("Your message").setRequired(true)),
      new SlashCommandBuilder()
        .setName("stop")
        .setDescription("Interrupt current running task"),
      new SlashCommandBuilder()
        .setName("cron")
        .setDescription("List and manage scheduled tasks")
        .addStringOption((opt) => opt.setName("args").setDescription("list | add <schedule> | <prompt> | run|pause|resume|rm <number>").setRequired(false)),
      new SlashCommandBuilder()
        .setName("jobs")
        .setDescription("List background jobs (long commands the agent handed off) and stop them or view their logs")
        .addStringOption((opt) => opt.setName("args").setDescription("stop|log <number>").setRequired(false)),
      new SlashCommandBuilder()
        .setName("memory")
        .setDescription("Show what the agent remembers across sessions and engines"),
      new SlashCommandBuilder()
        .setName("help")
        .setDescription("Show command help message"),
    ];

    const body = slashCommands.map((c) => c.toJSON());
    const userId = this.client.user.id;

    try {
      await rest.put(Routes.applicationCommands(userId), { body });
      for (const [guildId] of this.client.guilds.cache) {
        await rest.put(Routes.applicationGuildCommands(userId, guildId), { body: [] }).catch(() => {});
      }
      this.log.info("Discord slash commands registered successfully");
    } catch (err) {
      this.log.warn({ error: err }, "Failed to register Discord slash commands");
    }
  }
}
