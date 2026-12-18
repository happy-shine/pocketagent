import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import { createWriteStream, existsSync, mkdirSync, rmSync } from "node:fs";
import { basename } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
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
  MessageFlags,
  MessageReferenceType,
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
import { downloadPath } from "../../util/file-name.js";
import { markPartlySent, retryNetwork } from "../../util/net-error.js";
import { prepareDiscordText } from "./formatter.js";

// A suggested answer that looks like a bot menu's "model:opus" is marked as text
const SAY_PREFIX = "say:";

/** Buttons that answer with their own label; Discord allows five in a row, five rows, and no two with the same id. */
function choiceRows(labels: string[]): ActionRowBuilder<ButtonBuilder>[] {
  const ids = new Map(labels.map((label) => [(label.includes(":") ? SAY_PREFIX + label : label).slice(0, 100), label]));
  const buttons = [...ids].slice(0, 25).map(([id, label]) =>
    new ButtonBuilder().setCustomId(id).setLabel(label.slice(0, 80)).setStyle(ButtonStyle.Secondary));
  const rows: ActionRowBuilder<ButtonBuilder>[] = [];
  for (let i = 0; i < buttons.length; i += 5) {
    rows.push(new ActionRowBuilder<ButtonBuilder>().addComponents(buttons.slice(i, i + 5)));
  }
  return rows;
}

/**
 * Splits a message into a command and its arguments. Without a slash, only what can hardly be anything else is one:
 * the bare word, or a setting with its value ("engine codex", "jobs stop 3"). "help me fix this" is a message.
 */
export function parseDiscordCommand(text: string, isCommand: (name: string) => boolean): { name: string; args: string } | null {
  const slash = text.startsWith("/");
  const body = slash ? text.slice(1).trim() : text;
  const word = body.split(/\s+/)[0] ?? "";
  const name = word.toLowerCase();
  const args = body.slice(word.length).trim();
  if (!isCommand(name)) return null;
  if (slash || !args) return { name, args };
  if (/^(engine|cli|new)$/.test(name) && /^(claude|codex|agy|grok)$/i.test(args)) return { name, args };
  if (/^(model|effort|thinking)$/.test(name) && /^[\w.:-]+$/.test(args)) return { name, args };
  if (name === "sessions" && /^\d+$/.test(args)) return { name, args };
  if (/^(cron|jobs)$/.test(name) && /^[a-z]+(\s+#?\d+)?$/i.test(args)) return { name, args };
  return null;
}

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

/** How long a message is tried again while the network is down. */
type Retry = "never" | "short" | "long";

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

// Where Discord keeps uploaded files; nothing else is fetched, whatever address a caller hands in
const ATTACHMENT_HOSTS = new Set(["cdn.discordapp.com", "media.discordapp.net"]);
const MAX_DOWNLOAD_BYTES = 100 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 5 * 60_000;
const megabytes = (bytes: number): string => `${Math.ceil(bytes / (1024 * 1024))} MB`;

/** Close codes after which discord.js stops reconnecting, and what to do about each. */
function closeReason(code: number): string {
  if (code === 4004) {
    return "Discord rejected the bot token (close code 4004): it was reset or is wrong. " +
      "Put the current token into the bot's config and restart the bot.";
  }
  if (code === 4014) {
    return "Discord closed the connection because an intent the bot uses is switched off (close code 4014). " +
      "Enable MESSAGE CONTENT INTENT in the Discord Developer Portal -> Bot -> Privileged Gateway Intents, then restart the bot.";
  }
  return `Discord closed the connection for good (close code ${code}). Restart the bot.`;
}

export class DiscordAdapter implements ChannelAdapter {
  readonly type = "discord";
  private token: string;
  private log: Logger;
  private client?: Client;
  // Reaction this bot last put on a message, so the next one can replace it
  private ownReactions = new Map<string, string>();
  // The change being made to each message's reaction; the next one waits for it
  private reactionQueue = new Map<string, Promise<void>>();
  private messageHandler?: MessageHandler;
  private commandHandlers = new Map<string, CommandHandler>();
  private callbackHandlers = new Map<string, (ctx: any) => Promise<void>>();
  // Slash command being handled; the first message sent to its channel meanwhile becomes the answer to it
  private slash = new AsyncLocalStorage<{ chatId: string; interaction: ChatInputCommandInteraction; answered: boolean }>();
  // A button click arrives with the interaction's id, which is not a message; replies to it go to the message that
  // carried the buttons instead, or Discord shows them as replying to a message that cannot be loaded
  private buttonMessageIds = new Map<string, string>();
  // Messages whose suggested answer was already picked: two clicks at once must not start two turns
  private answeredButtonMessages = new Set<string>();
  private buttonGuard?: (msg: InboundMessage) => boolean | Promise<boolean>;
  private downloadLimit = MAX_DOWNLOAD_BYTES;
  /** Called when Discord closed the connection and it will not come back by itself (token reset, intent switched off). */
  onFatal?: (reason: string) => void;
  private stopped = false;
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

  get botUserId(): string | undefined {
    return this.client?.user?.id;
  }

  setTriggerWordsResolver(resolver: (guildOrChannelId: string) => string[]): void {
    this.triggerWordsResolver = resolver;
  }

  setForwarderBotIds(ids: string[] | Set<string>): void {
    this.forwarderBotIds = new Set(ids);
  }

  /**
   * Asked before a click on a suggested answer changes anything. On false the clicker is told so and the message
   * keeps its buttons; without a guard every click counts, and whoever handles the message decides.
   */
  setButtonGuard(guard: (msg: InboundMessage) => boolean | Promise<boolean>): void {
    this.buttonGuard = guard;
  }

  setMessageStore(_store: MessageStore, botName?: string): void {
    // Discord history comes from Discord itself (fetchHistory), so nothing is stored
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
      const created = new Client({
        intents,
        partials: [Partials.Channel, Partials.Message],
        // An agent quoting "@everyone" or a role must not ping the whole server
        allowedMentions: { parse: ["users"], repliedUser: true },
      });
      this.watchConnection(created);
      return created;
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
      // "X pinned a message" and the like: no text, but a reference to a message, which would read as a reply to it
      if (message.system) return;

      let text = message.content.trim();
      // Of the roles the bot holds, only the one Discord made for it stands for the bot: pinging @Members is not
      // talking to it
      const ownRoleId = message.guild?.members.me?.roles.botRole?.id;
      const ownRoleMentioned = Boolean(ownRoleId && message.mentions.roles?.has(ownRoleId));
      const isMentioned = client.user && (
        message.mentions.has(client.user, { ignoreRepliedUser: true, ignoreEveryone: true, ignoreRoles: true }) ||
        ownRoleMentioned ||
        text.includes(client.user.id)
      );
      if (client.user && isMentioned) {
        text = text.replace(new RegExp(`<@!?${client.user.id}>`, "g"), "");
        if (ownRoleMentioned) text = text.replaceAll(`<@&${ownRoleId}>`, "");
        text = text.trim();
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

      // A forward points at a message of another channel, and its text is already in the snapshot: it is not a reply
      const repliedToId = message.reference?.type === MessageReferenceType.Forward ? undefined : message.reference?.messageId;
      if (repliedToId) {
        try {
          const refMsg = await message.channel.messages.fetch(repliedToId).catch(() => null);
          if (refMsg) {
            isReplyToBot = client.user ? refMsg.author?.id === client.user.id : false;
            // A webhook's message, or one of a designated forwarder bot. The answer of any bot to a slash command
            // carries a webhook id too, that of its application, and replying to one is not talking to this bot.
            const isWebhook = Boolean(refMsg.webhookId) && refMsg.webhookId !== refMsg.applicationId;
            isReplyToWebhook = isWebhook || Boolean(refMsg.author?.id && this.forwarderBotIds.has(refMsg.author.id));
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

        // Fall back to the messages seen lately if Discord would not return the one replied to
        const cached = replyText ? undefined : this.recentMessagesCache.get(repliedToId);
        if (cached) {
          replyText = cached.text || undefined;
          if (!replySenderName) replySenderName = cached.sender;
        }
      }

      // Note: Discord conversation history is retrieved directly from Discord Cloud via fetchHistory,
      // without persisting to a local JSONL message database.

      // Incoming messages from bots are ignored unless they explicitly mention this bot. A mere reply does not count:
      // the progress card of another PocketAgent bot replies to the message it works on, so two bots would keep
      // answering each other's cards.
      if (message.author.bot && !isMentioned) {
        return;
      }

      // If user replied with empty text (or just @bot mention in a reply), provide a default intent
      if (!text && (isReplyToBot || isReplyToWebhook || isMentioned || !message.guildId) && replyText) {
        text = "请针对被引用的这条消息进行分析和解读。";
      }

      // Configured per server, or for a single channel
      const triggerWords = [message.channelId, message.guildId].flatMap((id) => (id && this.triggerWordsResolver?.(id)) || []);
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
        isGroup: message.guildId !== null,
        timestamp: Math.floor(message.createdTimestamp / 1000),
        replyToMessageId: repliedToId,
        replyText,
        replySenderName,
        replyAttachments: replyAttachments.length > 0 ? replyAttachments : undefined,
        attachments: inboundAttachments.length > 0 ? inboundAttachments : undefined,
        raw: message,
      };

      const command = text.startsWith("/") || isMentioned || isDM
        ? parseDiscordCommand(text, (name) => this.commandHandlers.has(name))
        : null;
      const handler = command && this.commandHandlers.get(command.name);
      if (handler) {
        const cmd = command.name;
        inbound.text = command.args;
        try {
          await handler(inbound);
        } catch (err) {
          this.log.error({ error: err instanceof Error ? err.message : String(err), cmd }, "Discord command handler failed");
        }
        return;
      }

      // The slash alone only let it through as a possible command: "/tmp/app.log looks wrong" is chatter, and
      // "/play" is meant for another bot
      if (!isDM && !isMentioned && !isReplyToBot && !isReplyToWebhook && !matchedTrigger) return;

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
          isGroup: interaction.guildId !== null,
          timestamp: Math.floor(interaction.createdTimestamp / 1000),
          raw: interaction,
        };

        const slash = { chatId: interaction.channelId, interaction, answered: false };
        try {
          await this.slash.run(slash, () => handler(inbound));
          // No access, or nothing to say: without this it would show "thinking…" for 15 minutes
          if (!slash.answered) await interaction.deleteReply().catch(() => {});
          slash.answered = true;
        } catch (err) {
          this.log.error({ error: err instanceof Error ? err.message : String(err), cmd }, "Discord slash command failed");
        }
        return;
      }

      if (!interaction.isButton()) return;
      const btnInteraction = interaction as ButtonInteraction;
      const customId = btnInteraction.customId;

      let matchedHandler: ((ctx: any) => Promise<void>) | undefined;
      for (const [prefix, handler] of this.callbackHandlers) {
        // Callback data is "<prefix>:<args>"; a bare prefix match would also catch AI-suggested buttons like "switch"
        if (customId.startsWith(`${prefix}:`)) {
          matchedHandler = handler;
          break;
        }
      }

      if (matchedHandler) {
        // Discord shows "interaction failed" unless it hears back within 3 seconds
        await btnInteraction.deferUpdate().catch(() => {});
        const ctx = {
          data: customId,
          chatId: btnInteraction.channelId,
          senderId: btnInteraction.user.id,
          senderName: btnInteraction.user.displayName || btnInteraction.user.username,
          isGroup: btnInteraction.guildId !== null,
          editMessageText: async (newText: string) => {
            await btnInteraction.editReply({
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
        const label = customId.startsWith(SAY_PREFIX) ? customId.slice(SAY_PREFIX.length) : customId;
        const buttonMessageId = btnInteraction.message?.id;
        const inbound: InboundMessage = {
          channelType: "discord",
          chatId: btnInteraction.channelId,
          senderId: btnInteraction.user.id,
          senderName: btnInteraction.user.displayName || btnInteraction.user.username,
          messageId: btnInteraction.id,
          text: label,
          isGroup: btnInteraction.guildId !== null,
          timestamp: Math.floor(btnInteraction.createdTimestamp / 1000),
          replyToMessageId: buttonMessageId,
          raw: btnInteraction,
        };
        // Before the message is touched: someone the bot does not answer must not be able to take its buttons away
        if (this.buttonGuard) {
          const allowed = await Promise.resolve(this.buttonGuard(inbound)).catch((err) => {
            this.log.error({ error: errorText(err), customId }, "Discord button guard failed");
            return false;
          });
          if (!allowed) {
            await btnInteraction.reply({ content: "You are not allowed to use this bot here.", flags: MessageFlags.Ephemeral }).catch(() => {});
            return;
          }
        }
        if (buttonMessageId) {
          if (this.answeredButtonMessages.has(buttonMessageId)) {
            await btnInteraction.deferUpdate().catch(() => {});
            return;
          }
          this.answeredButtonMessages.add(buttonMessageId);
          if (this.answeredButtonMessages.size > 500) {
            this.answeredButtonMessages.delete(this.answeredButtonMessages.values().next().value!);
          }
        }
        const prevContent = btnInteraction.message?.content || "";
        const picked = prevContent ? `${prevContent}\n\n→ **${label}**` : `→ **${label}**`;
        // The buttons go even when the choice cannot be written under the text: left in place they stay clickable
        const removeButtons = () => btnInteraction.update({ components: [] });
        const updated = picked.length <= 2000
          ? btnInteraction.update({ content: picked, components: [] }).catch(removeButtons)
          : removeButtons();
        await updated.catch(async () => {
          await btnInteraction.deferUpdate().catch(() => {});
        });
        if (buttonMessageId) {
          this.buttonMessageIds.set(btnInteraction.id, buttonMessageId);
          if (this.buttonMessageIds.size > 500) {
            this.buttonMessageIds.delete(this.buttonMessageIds.keys().next().value!);
          }
        }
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

  /**
   * Logs what happens to the connection. The "error" listener is also what keeps the gateway alive: discord.js
   * turns a rejection that escapes one of its listeners into an "error" event, and Node ends the process on one
   * that nobody listens for.
   */
  private watchConnection(client: Client): void {
    client.on("error", (err) => this.log.error({ error: err }, "Discord client error"));
    client.on("warn", (message) => this.log.warn({ message }, "Discord client warning"));
    client.on("shardError", (err, shardId) => this.log.warn({ error: err, shardId }, "Discord connection error"));
    client.on("shardReconnecting", (shardId) => this.log.info({ shardId }, "Discord connection lost, reconnecting"));
    client.on("shardResume", (shardId, replayed) => this.log.info({ shardId, replayed }, "Discord connection resumed"));
    // Only sent for the close codes discord.js does not reconnect after
    client.on("shardDisconnect", (event, shardId) => this.connectionLost(client, closeReason(event.code), { shardId, code: event.code }));
    client.on("invalidated", () => this.connectionLost(client, "Discord invalidated the bot's session and will not reconnect it. Restart the bot."));
  }

  private connectionLost(client: Client, reason: string, details: object = {}): void {
    // A client that could not log in has reported that by failing start(), and one being stopped is meant to go
    if (this.client !== client || this.stopped) return;
    this.log.error(details, reason);
    try {
      this.onFatal?.(reason);
    } catch (err) {
      this.log.error({ error: errorText(err) }, "Discord onFatal handler failed");
    }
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
    if (!this.client) {
      if (msg.transient) return { primary: "", ids: [] };
      throw new Error("Discord is not connected");
    }
    const ids: string[] = [];

    const chunks = msg.transient ? prepareDiscordText(msg.text).slice(-1) : prepareDiscordText(msg.text);
    // The caption is the message's text. As the file's name, one ending like "… v2.1" would replace the real extension.
    const files = msg.attachments?.map((a) => ({ attachment: a.path, name: basename(a.path), description: a.caption })) ?? [];

    const components = msg.buttons?.length ? choiceRows(msg.buttons) : undefined;
    const retry = msg.transient ? "never" : msg.important ? "long" : "short";
    const { channel, reason: channelError, error: channelCause } = await this.fetchChannel(msg.chatId, retry);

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
      if (isLast && components) payload.components = components;
      // Status messages and all but the first part of a reply arrive without a sound
      if (msg.silent || msg.transient || !isFirst) payload.flags = MessageFlags.SuppressNotifications;
      // and those that are not the answer leave no mention badge with the person replied to
      if (msg.silent || msg.transient) payload.allowedMentions = { parse: ["users"], repliedUser: false };
      try {
        // discord.js itself tries an upload that stalls three times; ours on top would hold the caller for minutes
        lastMsg = await this.post(channel, msg.chatId, payload, payload.files && retry === "short" ? "never" : retry);
      } catch (err) {
        // A status message may get lost. Anything else must not look sent when it was not: the agent would tell the
        // user about a file or a message that never arrived. The parts after a lost one stay unsent, since without
        // it they are not the answer.
        if (msg.transient) return { primary: "", ids };
        const what = chunks.length > 1 ? `part ${i + 1} of ${chunks.length}` : "the message";
        const withFiles = payload.files ? ` with its ${files.length > 1 ? "files" : "file"}` : "";
        const posted = ids.length > 0 ? ` (the ${ids.length === 1 ? "part" : `${ids.length} parts`} before it arrived)` : "";
        // Why the channel could not be opened says whether it is worth trying again (the network), not the "no such
        // channel" that follows from it
        const failure = new Error(`Discord did not take ${what}${withFiles}: ${channelError ?? errorText(err)}${posted}`, { cause: channelCause ?? err });
        throw markPartlySent(failure, ids, chunks.slice(i).join("\n"));
      }
      ids.push(lastMsg.id);
      this.recordOutbound(msg.chatId, lastMsg.id, chunk);
      this.outboundCallback?.(msg.chatId, chunk, lastMsg.id);
    }
    return { primary: lastMsg?.id ?? "", ids };
  }

  /** The channel to post in, or null and why Discord would not give it. */
  private async fetchChannel(chatId: string, retry: Retry): Promise<{ channel: unknown; reason?: string; error?: unknown }> {
    const fetch = () => this.client!.channels.fetch(chatId);
    try {
      return { channel: await (retry === "never" ? fetch() : this.retry(chatId, fetch, retry)) };
    } catch (err) {
      this.log.warn({ error: errorText(err), chatId }, "Could not open the Discord channel");
      return { channel: null, reason: errorText(err), error: err };
    }
  }

  private retry<T>(chatId: string, run: () => Promise<T>, retry: Retry): Promise<T> {
    return retryNetwork(run, {
      persistent: retry === "long",
      stopped: () => this.stopped,
      onRetry: (err, waitMs) => this.log.warn({ error: err, chatId, waitMs }, "Network error, will send the message again"),
    });
  }

  async sendWithButtons(chatId: string, text: string, buttons: InlineButton[][]): Promise<string> {
    if (!this.client) return "";

    // Discord takes five rows of five. A menu laid out otherwise (one button per row, more than five rows) is packed
    // anew, or the buttons past that would be dropped without a word.
    const fits = buttons.length <= 5 && buttons.every((row) => row.length <= 5);
    const flat = buttons.flat().slice(0, 25);
    const layout = fits ? buttons : Array.from({ length: Math.ceil(flat.length / 5) }, (_, i) => flat.slice(i * 5, i * 5 + 5));
    const rows: ActionRowBuilder<ButtonBuilder>[] = [];
    for (const buttonRow of layout) {
      const row = new ActionRowBuilder<ButtonBuilder>();
      for (const btn of buttonRow) {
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

    const { channel } = await this.fetchChannel(chatId, "short");
    const chunks = prepareDiscordText(text);
    let id = "";
    for (let i = 0; i < chunks.length; i++) {
      // The buttons go below the end of a long text
      const sent = await this.post(channel, chatId, { content: chunks[i], ...(i === chunks.length - 1 ? { components: rows } : {}) })
        .catch(() => undefined);
      if (!sent?.id) continue;
      id = sent.id;
      this.recordOutbound(chatId, id, chunks[i]);
      this.outboundCallback?.(chatId, chunks[i], id);
    }
    return id;
  }

  /**
   * Posts one message: as the answer to the slash command being handled if it has none yet, otherwise in the channel.
   * Rejects, with the failure logged, if Discord did not take it.
   */
  private async post(
    channel: unknown,
    chatId: string,
    payload: any,
    retry: Retry = "short",
  ): Promise<Message> {
    const slash = this.slash.getStore();
    if (slash && !slash.answered && slash.chatId === chatId) {
      slash.answered = true;
      const { reply: _reply, flags: _flags, ...content } = payload;
      try {
        return (await slash.interaction.editReply(content)) as Message;
      } catch (err) {
        this.log.warn({ error: err instanceof Error ? err.message : String(err), chatId }, "Could not answer the slash command, posting in the channel");
      }
    }
    try {
      if (!(channel as any)?.isTextBased?.()) throw new Error("Channel not found or not text-based");
      // One nonce for every attempt: when only the answer to a request got lost, Discord returns the message it
      // already has instead of posting it again
      const once = { ...payload, nonce: randomBytes(12).toString("hex"), enforceNonce: true };
      const send = (): Promise<Message> => (channel as any).send(once);
      return await (retry === "never" ? send() : this.retry(chatId, send, retry));
    } catch (err) {
      this.log.error({ error: errorText(err), chatId }, "Failed to send message to Discord channel");
      throw err;
    }
  }

  /** Rejects if the message could not be edited, so that the caller can send the text as a new one. */
  async editMessage(
    chatId: string,
    messageId: string,
    text: string,
    buttons?: string[],
    _parseMode?: "MarkdownV2" | "HTML",
    _plainFallback?: string,
    opts?: { transient?: boolean },
  ): Promise<void> {
    if (!this.client) throw new Error("Discord is not connected");
    const channel = await this.client.channels.fetch(chatId);
    if (!channel || !channel.isTextBased()) throw new Error("Channel not found or not text-based");
    const msg = await (channel as any).messages.fetch(messageId);
    // A status message stays one message: a table grows when it becomes a list, and each edit would post the rest anew
    const chunks = opts?.transient ? prepareDiscordText(text).slice(-1) : prepareDiscordText(text);
    const components = buttons?.length ? choiceRows(buttons) : undefined;
    for (let i = 0; i < chunks.length; i++) {
      const payload: any = { content: chunks[i] };
      if (components && i === chunks.length - 1) payload.components = components;
      const sent = i === 0 ? await msg.edit(payload) : await this.post(channel, chatId, payload).catch(() => undefined);
      const id = i === 0 ? messageId : sent?.id;
      if (!id) continue;
      this.recordOutbound(chatId, id, chunks[i]);
      this.outboundCallback?.(chatId, chunks[i], id);
    }
  }

  /** One change at a time per message: two at once would both find no reaction to replace, and both would stay. */
  async setReaction(chatId: string, messageId: string, emoji: string | null): Promise<void> {
    const earlier = this.reactionQueue.get(messageId) ?? Promise.resolve();
    const change = earlier.then(() => this.applyReaction(chatId, messageId, emoji));
    this.reactionQueue.set(messageId, change);
    await change;
    if (this.reactionQueue.get(messageId) === change) this.reactionQueue.delete(messageId);
  }

  private async applyReaction(chatId: string, messageId: string, emoji: string | null): Promise<void> {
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

  /** Saves an attachment. `fileId` is its address on Discord's file servers; it is written straight to disk, up to a limit. */
  async downloadFile(fileId: string, destDir: string, fileName?: string): Promise<string> {
    const url = URL.canParse(fileId) ? new URL(fileId) : undefined;
    if (!url || !/^https?:$/.test(url.protocol) || !ATTACHMENT_HOSTS.has(url.hostname)) {
      throw new Error("Not a Discord attachment address");
    }
    const limit = megabytes(this.downloadLimit);
    const resp = await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
    if (!resp.ok || !resp.body) throw new Error(`Failed to download Discord file: ${resp.status}`);
    const declared = Number(resp.headers.get("content-length"));
    if (declared > this.downloadLimit) {
      await resp.body.cancel().catch(() => {});
      throw new Error(`Discord file is ${megabytes(declared)}, over the ${limit} limit for downloads`);
    }
    const localPath = downloadPath(destDir, fileName ?? url.pathname);
    mkdirSync(destDir, { recursive: true });
    let received = 0;
    const max = this.downloadLimit;
    try {
      await pipeline(
        Readable.fromWeb(resp.body as any),
        // The length a server states is not checked against what it sends
        async function* (source: AsyncIterable<Buffer>) {
          for await (const piece of source) {
            received += piece.length;
            if (received > max) throw new Error(`Discord file is over the ${limit} limit for downloads`);
            yield piece;
          }
        },
        createWriteStream(localPath),
      );
    } catch (err) {
      rmSync(localPath, { force: true });
      throw err;
    }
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
