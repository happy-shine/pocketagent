import { Bot, type Context, GrammyError, InputFile } from "grammy";
import type { Logger } from "pino";
import type { ChannelAdapter, DraftContent, InboundMessage, OutboundMessage, MessageHandler, CommandHandler, InlineButton } from "../types.js";
import type { MessageStore } from "../../sessions/message-store.js";
import { createBot } from "./bot.js";
import { choiceKeyboard, registerHandlers } from "./handlers.js";
import { keepEnd, splitHtml, splitMessage, stripHtml } from "./formatter.js";
import { downloadPath } from "../../util/file-name.js";
import { markPartlySent, retryNetwork } from "../../util/net-error.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";

const POLLING_RETRY_MS = 15_000;
// grammY ends polling with one more request, which has no answer while the network is down
const STOP_TIMEOUT_MS = 5000;
const MAX_MESSAGE = 4096;
const MAX_CAPTION = 1024;

function isParseError(err: unknown): boolean {
  return err instanceof Error && err.message.includes("can't parse entities");
}

function isNotModified(err: unknown): boolean {
  return err instanceof Error && err.message.includes("message is not modified");
}

const DRAFT_TIMEOUT_MS = 5000;

/** Telegram got the request and did not like its content. */
function isRefused(err: unknown): boolean {
  return err instanceof GrammyError && err.error_code === 400;
}

type ParseMode = "MarkdownV2" | "HTML";

/**
 * A status message is one message, or the parts after the first would stay in the chat when it is edited or deleted.
 * Of a text too long for that the end is shown, where the news is; as plain text, since a cut may fall inside a tag.
 */
function statusText(text: string, parseMode?: ParseMode, plainFallback?: string): { text: string; parseMode?: ParseMode; plainFallback?: string } {
  const plain = plainFallback && keepEnd(plainFallback);
  if (text.length <= MAX_MESSAGE) return { text, parseMode, plainFallback: plain };
  return { text: plain ?? keepEnd(parseMode === "HTML" ? stripHtml(text) : text) };
}

export class TelegramAdapter implements ChannelAdapter {
  readonly type = "telegram";
  private bot: Bot;
  private log: Logger;
  private token: string;
  private messageHandler?: MessageHandler;
  private commandHandlers = new Map<string, CommandHandler>();
  private callbackHandlers = new Map<string, (ctx: Context) => Promise<void>>();
  private stopped = false;
  private messageStore?: MessageStore;
  // Progress cards in the chat, which are not part of its history
  private transientIds = new Set<string>();
  private botName: string;
  private outboundCallback?: (chatId: string, text: string, messageId: string) => void;
  private triggerWordsResolver?: (chatId: string) => string[];
  private buttonAccess?: (msg: InboundMessage) => boolean;
  username?: string;
  // Forum topic of the message being handled, which everything sent to the chat meanwhile goes to. Without it Telegram
  // posts to the group's General topic.
  private topic = new AsyncLocalStorage<{ chatId: string; threadId?: string }>();
  // Topics whose creator gave them no name
  private unnamedTopics = new Set<string>();

  constructor(token: string, log: Logger) {
    this.token = token;
    this.log = log.child({ module: "telegram" });
    this.bot = createBot(token, this.log);
    this.botName = "PocketAgent";
    this.bot.api.config.use(async (prev, method, payload, signal) => {
      const topic = this.topic.getStore();
      if (topic?.threadId && method.startsWith("send") && "chat_id" in payload && String(payload.chat_id) === topic.chatId && !("message_thread_id" in payload)) {
        const res = await prev(method, { ...payload, message_thread_id: Number(topic.threadId) }, signal);
        // The topic was deleted meanwhile
        if (res.ok || !/message thread not found/i.test(res.description)) return res;
      }
      return prev(method, payload, signal);
    });
    this.bot.on("message:forum_topic_created", (ctx) => {
      const { chat, message_thread_id: threadId, forum_topic_created: created } = ctx.message;
      if (threadId && created.is_name_implicit) this.unnamedTopics.add(`${chat.id}:${threadId}`);
    });
  }

  /** Runs a request again while the network is down; the messages of a stopped bot are given up. */
  private retry<T>(what: string, run: () => Promise<T>, persistent = false): Promise<T> {
    return retryNetwork(run, {
      persistent,
      stopped: () => this.stopped,
      onRetry: (err, waitMs) => this.log.warn({ error: err, waitMs }, `Network error, will retry ${what}`),
    });
  }

  inThread<T>(chatId: string, threadId: string | undefined, run: () => T): T {
    return this.inTopic(chatId, threadId, run);
  }

  async nameThread(chatId: string, threadId: string, title: string): Promise<void> {
    if (!this.unnamedTopics.delete(`${chatId}:${threadId}`)) return;
    await this.bot.api.editForumTopic(chatId, Number(threadId), { name: title });
  }

  private inTopic<T>(chatId: string, threadId: string | undefined, run: () => T): T {
    // Also without a topic: a task started from one may report to the chat itself
    return this.topic.run({ chatId, threadId }, run);
  }

  get botUserId(): string {
    return this.token.split(":")[0];
  }

  setTriggerWordsResolver(resolver: (chatId: string) => string[]): void {
    this.triggerWordsResolver = resolver;
  }

  /** Whose presses of a reply's buttons count; everyone's unless set. To be called before start(). */
  setButtonAccess(allowed: (msg: InboundMessage) => boolean): void {
    this.buttonAccess = allowed;
  }

  setMessageStore(store: MessageStore, botName?: string): void {
    this.messageStore = store;
    if (botName) this.botName = botName;
  }

  private recordOutbound(chatId: string, messageId: string, text: string, replyToId?: string): void {
    if (!this.messageStore) return;
    if (!chatId.startsWith("-")) return;
    // A reply lands in the forum topic of the message it answers
    const replied = replyToId ? this.messageStore.find(chatId, replyToId) : undefined;
    const topic = this.topic.getStore();
    this.messageStore.append(chatId, {
      id: messageId,
      ts: Math.floor(Date.now() / 1000),
      sender: this.botName,
      senderId: this.botUserId,
      text,
      replyToId,
      replyToSender: replied?.sender,
      replyToText: replied?.text,
      threadId: replied?.threadId ?? (topic?.chatId === chatId ? topic.threadId : undefined),
    });
  }

  onMessage(handler: MessageHandler): void {
    this.messageHandler = (msg) => this.inTopic(msg.chatId, msg.threadId, () => handler(msg));
  }

  onOutbound(cb: (chatId: string, text: string, messageId: string) => void): void {
    this.outboundCallback = cb;
  }

  notifyOutbound(chatId: string, text: string, messageId: string): void {
    this.outboundCallback?.(chatId, text, messageId);
  }

  onCommand(command: string, handler: CommandHandler): void {
    this.commandHandlers.set(command, (msg) => this.inTopic(msg.chatId, msg.threadId, () => handler(msg)));
  }

  onCallback(prefix: string, handler: (ctx: Context) => Promise<void>): void {
    this.callbackHandlers.set(prefix, (ctx) => {
      const msg = ctx.callbackQuery?.message;
      const threadId = msg && "is_topic_message" in msg && msg.is_topic_message ? msg.message_thread_id : undefined;
      return this.inTopic(String(msg?.chat.id), threadId ? String(threadId) : undefined, () => handler(ctx));
    });
  }

  onStopDraft(handler: (chat: { chatId: string; threadId?: string; senderId: string }) => void): void {
    this.bot.on("stopped_message_generation", (ctx) => {
      const { chat, message_thread_id: threadId } = ctx.update.stopped_message_generation;
      // Drafts only exist in private chats, whose id is the user's
      handler({ chatId: String(chat.id), threadId: threadId ? String(threadId) : undefined, senderId: String(chat.id) });
    });
  }

  canDraft(chatId: string): boolean {
    return /^\d+$/.test(chatId);
  }

  async sendDraft(chatId: string, draftId: number, content: DraftContent): Promise<void> {
    const api = this.bot.api;
    const options = { can_stop: true, keep_on_stop: true };
    // The answer waits for a draft on its way
    const signal = AbortSignal.timeout(DRAFT_TIMEOUT_MS) as unknown as Parameters<typeof api.sendMessageDraft>[4];
    if (content.rich) {
      try {
        await api.sendRichMessageDraft(Number(chatId), draftId, { html: content.rich }, options, signal);
        return;
      } catch (err) {
        if (!isRefused(err)) throw err;
      }
    }
    const plain = (content.plainFallback ?? (content.parseMode ? stripHtml(content.text) : content.text));
    if (content.text.length <= 4096) {
      try {
        await api.sendMessageDraft(Number(chatId), draftId, content.text, content.parseMode ? { parse_mode: content.parseMode, ...options } : options, signal);
        return;
      } catch (err) {
        if (!isParseError(err)) throw err;
      }
    }
    // Half a reply may hold half a tag; of a long one, the end is what is new
    await api.sendMessageDraft(Number(chatId), draftId, plain.slice(-4000), options, signal);
  }

  getCallbackHandler(prefix: string): ((ctx: Context) => Promise<void>) | undefined {
    return this.callbackHandlers.get(prefix);
  }

  async start(): Promise<void> {
    registerHandlers(
      this.bot,
      this.messageHandler,
      this.commandHandlers,
      this.log,
      this.callbackHandlers,
      this.triggerWordsResolver,
      this.buttonAccess,
    );

    const commands = [
      { command: "engine", description: "Switch CLI engine (Claude / Codex / Antigravity)" },
      { command: "model", description: "Switch model for active engine" },
      { command: "effort", description: "Set reasoning depth for active engine" },
      { command: "status", description: "Show session & engine status" },
      { command: "new", description: "Start a new session" },
      { command: "sessions", description: "List or switch sessions" },
      { command: "title", description: "Set session title" },
      { command: "btw", description: "Quick side question without interrupting" },
      { command: "queue", description: "Run a message after the current task" },
      { command: "stop", description: "Interrupt current task" },
      { command: "cron", description: "List and manage scheduled tasks" },
      { command: "jobs", description: "List background jobs, stop them or view logs" },
      { command: "memory", description: "Show what the agent remembers" },
      { command: "help", description: "Show help" },
    ];

    const scopes = [
      undefined,
      { type: "all_group_chats" as const },
      { type: "all_private_chats" as const },
      { type: "all_chat_administrators" as const },
    ];

    for (const scope of scopes) {
      try {
        if (scope) {
          await this.bot.api.setMyCommands(commands, { scope });
        } else {
          await this.bot.api.setMyCommands(commands);
        }
      } catch (err) {
        this.log.warn({ error: err, scope }, "Failed to set Telegram bot commands for scope");
      }
    }

    let me;
    for (let attempt = 1; attempt <= 5; attempt++) {
      try {
        me = await this.bot.api.getMe();
        break;
      } catch (err) {
        this.log.warn(
          { attempt, error: err instanceof Error ? err.message : String(err) },
          `Connecting to Telegram API attempt ${attempt}/5 failed, retrying in 1.5s...`
        );
        if (attempt === 5) throw err;
        await new Promise((r) => setTimeout(r, 1500));
      }
    }
    this.username = me!.username;
    this.log.info({ username: this.username }, "Telegram bot started");

    void this.poll();
  }

  /** Receives messages until the bot is stopped. grammY gives up when another program polls with the same token. */
  private async poll(): Promise<void> {
    while (!this.stopped) {
      try {
        await this.bot.start({ onStart: () => this.log.info("Telegram polling started") });
        return;
      } catch (err) {
        if (this.stopped) return;
        const error = err instanceof Error ? err.message : String(err);
        if ((err as { error_code?: number }).error_code === 401) {
          this.log.error({ error }, "Telegram no longer accepts the bot token; the bot receives no messages until it is replaced");
          return;
        }
        this.log.error({ error }, `Telegram polling failed, trying again in ${POLLING_RETRY_MS / 1000} s. Is the token used by another program?`);
        await new Promise((r) => setTimeout(r, POLLING_RETRY_MS));
      }
    }
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      this.bot.stop().catch((err: unknown) => this.log.warn({ error: err }, "Telegram polling did not end cleanly")),
      new Promise((resolve) => { timer = setTimeout(resolve, STOP_TIMEOUT_MS); }),
    ]);
    clearTimeout(timer);
    this.log.info("Telegram bot stopped");
  }

  async send(msg: OutboundMessage): Promise<string> {
    return (await this.sendMessages(msg)).at(-1) ?? "";
  }

  async sendMessages(msg: OutboundMessage): Promise<string[]> {
    const status = msg.transient ? statusText(msg.text, msg.parseMode, msg.plainFallback) : undefined;
    const parseMode = status ? status.parseMode : msg.parseMode;
    const plainFallback = status ? status.plainFallback : msg.plainFallback;
    // Telegram rejects empty messages; file-only sends carry their text as the attachment caption
    const chunks = !msg.text ? [] : status ? [status.text] : this.split(msg.text, parseMode);
    const ids: string[] = [];
    const rich = msg.rich ? await this.sendRich(msg) : undefined;
    if (rich) {
      ids.push(rich);
      chunks.length = 0;
    }

    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i];
      const isFirst = i === 0;
      let sent;
      try {
        sent = await this.sendChunk(msg.chatId, chunk, {
          parseMode,
          replyToMessageId: isFirst ? msg.replyToMessageId : undefined,
          // plainFallback covers the whole text, so it only stands in for a single-chunk message
          plainFallback: chunks.length === 1 ? plainFallback : undefined,
          keyboard: i === chunks.length - 1 && msg.buttons?.length ? choiceKeyboard(msg.buttons) : undefined,
          // One sound per reply
          silent: msg.silent || msg.transient || !isFirst,
          // A status message is out of date by the time the network is back
          retry: msg.transient ? "never" : msg.important ? "long" : "short",
        });
      } catch (err) {
        this.log.error({ error: err, chunk }, "Failed to send message chunk");
        // What is left is in Telegram's format, not the one the caller wrote, so only what arrived is passed on
        throw err instanceof Error ? markPartlySent(err, ids) : err;
      }
      const id = String(sent.message_id);
      ids.push(id);
      if (msg.transient) {
        this.transientIds.add(id);
        // Cards a turn never finished (the gateway stopped mid-turn) are not remembered forever
        if (this.transientIds.size > 200) this.transientIds.delete(this.transientIds.keys().next().value!);
      } else {
        this.recordOutbound(msg.chatId, id, chunk, isFirst ? msg.replyToMessageId : undefined);
      }
      this.outboundCallback?.(msg.chatId, chunk, id);
    }

    for (const att of msg.attachments ?? []) {
      ids.push(...await this.sendAttachment(msg.chatId, att.path, att.type, att.caption));
    }

    return ids;
  }

  /**
   * Sends a file, and after it as a message a caption too long to go with it, which would have Telegram refuse
   * the file. Returns the ids of what was sent, the file's first.
   */
  private async sendAttachment(chatId: string, path: string, type: "photo" | "file", caption?: string): Promise<string[]> {
    if (!existsSync(path)) throw new Error(`File not found: ${path}`);
    const apart = caption !== undefined && caption.length > MAX_CAPTION;
    const options = { caption: apart ? undefined : caption };
    const asDocument = () => this.retry("sending a file", () => this.bot.api.sendDocument(chatId, new InputFile(path), options));
    let sent;
    if (type === "file") {
      sent = await asDocument();
    } else {
      try {
        // A GIF sent as a photo arrives as a still
        sent = /\.gif$/i.test(path)
          ? await this.retry("sending an animation", () => this.bot.api.sendAnimation(chatId, new InputFile(path), options))
          : await this.retry("sending a photo", () => this.bot.api.sendPhoto(chatId, new InputFile(path), options));
      } catch (err) {
        if (!isRefused(err)) throw err;
        // Too large for a photo, or too long and narrow: a file has no such limits
        this.log.warn({ error: err, path }, "Telegram did not take a picture as a photo, sending it as a file");
        sent = await asDocument();
      }
    }
    const ids = [String(sent.message_id)];
    if (apart) {
      for (const chunk of splitMessage(caption)) ids.push(String((await this.sendChunk(chatId, chunk, {})).message_id));
    }
    return ids;
  }

  /** Sends a reply as a rich message; undefined if Telegram does not take it, so that it goes out as a normal one. */
  private async sendRich(msg: OutboundMessage): Promise<string | undefined> {
    try {
      const sent = await this.retry(
        "sending a reply",
        () => this.bot.api.sendRichMessage(msg.chatId, { html: msg.rich! }, {
          ...(msg.silent ? { disable_notification: true } : {}),
          ...(msg.replyToMessageId
            ? { reply_parameters: { message_id: Number(msg.replyToMessageId), allow_sending_without_reply: true } }
            : {}),
          ...(msg.buttons?.length ? { reply_markup: { inline_keyboard: choiceKeyboard(msg.buttons) } } : {}),
        }),
        msg.important,
      );
      const id = String(sent.message_id);
      this.recordOutbound(msg.chatId, id, msg.text, msg.replyToMessageId);
      this.outboundCallback?.(msg.chatId, msg.text, id);
      return id;
    } catch (err) {
      if (!isRefused(err)) throw err;
      this.log.warn({ error: err }, "Telegram did not take a rich message, sending a normal one");
      return undefined;
    }
  }

  private split(text: string, parseMode?: "MarkdownV2" | "HTML"): string[] {
    return parseMode === "HTML" ? splitHtml(text) : splitMessage(text);
  }

  /** Sends one message, as plain text if Telegram cannot parse its markup. */
  private async sendChunk(
    chatId: string,
    text: string,
    opts: {
      parseMode?: "MarkdownV2" | "HTML";
      replyToMessageId?: string;
      plainFallback?: string;
      keyboard?: Array<Array<{ text: string; callback_data: string }>>;
      silent?: boolean;
      retry?: "never" | "short" | "long";
    },
  ) {
    const send = (body: string, options: object) => {
      const run = () => this.bot.api.sendMessage(chatId, body, options);
      return opts.retry === "never" ? run() : this.retry("sending a message", run, opts.retry === "long");
    };
    const common = {
      ...(opts.silent ? { disable_notification: true } : {}),
      ...(opts.replyToMessageId
        ? { reply_parameters: { message_id: Number(opts.replyToMessageId), allow_sending_without_reply: true } }
        : {}),
      ...(opts.keyboard ? { reply_markup: { inline_keyboard: opts.keyboard } } : {}),
    };
    try {
      return await send(text, { ...(opts.parseMode ? { parse_mode: opts.parseMode } : {}), ...common });
    } catch (err) {
      if (!opts.parseMode || !isParseError(err)) throw err;
      this.log.warn({ parseMode: opts.parseMode }, "parse failed in send, falling back to plain text");
      return send((opts.plainFallback ?? stripHtml(text)).slice(0, 4096), common);
    }
  }

  async sendWithButtons(
    chatId: string,
    text: string,
    buttonGrid: InlineButton[][],
    replyToMessageId?: string,
    parseMode?: "MarkdownV2" | "HTML",
    plainFallback?: string,
  ): Promise<string> {
    const keyboard = buttonGrid.map((row) =>
      row.map((btn) => ({ text: btn.text, callback_data: btn.data })),
    );
    // The buttons go below the end of a long text
    const chunks = this.split(text, parseMode);
    let id = "";
    for (let i = 0; i < chunks.length; i++) {
      const replyTo = i === 0 ? replyToMessageId : undefined;
      const sent = await this.sendChunk(chatId, chunks[i], {
        parseMode,
        replyToMessageId: replyTo,
        plainFallback: chunks.length === 1 ? plainFallback : undefined,
        keyboard: i === chunks.length - 1 ? keyboard : undefined,
      });
      id = String(sent.message_id);
      this.recordOutbound(chatId, id, chunks[i], replyTo);
    }
    return id;
  }

  /**
   * Edits a status message (the progress card), which stays one message: replies are sent as new ones, so nothing
   * else is ever edited. Rejects if the message could not be edited, so that the caller can send a new one.
   */
  async editMessage(
    chatId: string,
    messageId: string,
    text: string,
    _buttons?: string[],
    parseMode?: ParseMode,
    plainFallback?: string,
  ): Promise<void> {
    const status = statusText(text, parseMode, plainFallback);
    const edit = async (content: string, mode?: ParseMode) => {
      try {
        await this.bot.api.editMessageText(chatId, Number(messageId), content, mode ? { parse_mode: mode } : {});
      } catch (err) {
        if (!isNotModified(err)) throw err;
      }
    };

    try {
      await edit(status.text, status.parseMode);
    } catch (err) {
      if (!status.parseMode || !isParseError(err)) throw err;
      this.log.warn({ parseMode: status.parseMode }, "parse failed in editMessage, falling back to plain text");
      await edit(status.plainFallback ?? keepEnd(stripHtml(status.text)));
    }
  }

  async setReaction(chatId: string, messageId: string, emoji: string | null): Promise<void> {
    try {
      // Telegram allows a fixed set of reaction emoji; setting a list replaces the bot's previous reaction
      const reaction = emoji ? [{ type: "emoji" as const, emoji: emoji as any }] : [];
      await this.bot.api.setMessageReaction(chatId, Number(messageId), reaction);
    } catch (err) {
      this.log.debug({ error: err instanceof Error ? err.message : String(err), chatId, messageId }, "Failed to set reaction");
    }
  }

  async deleteMessage(chatId: string, messageId: string): Promise<void> {
    try {
      // Without another try, a progress card would outlive its turn because the network was away for a moment
      await this.retry("deleting a message", () => this.bot.api.deleteMessage(chatId, Number(messageId)));
    } catch {
      // Ignore delete errors
      return;
    }
    if (this.transientIds.delete(messageId)) return;
    if (chatId.startsWith("-")) this.messageStore?.remove(chatId, messageId);
  }

  async sendPhoto(chatId: string, filePath: string, caption?: string): Promise<string> {
    const [msgId] = await this.sendAttachment(chatId, filePath, "photo", caption);
    this.recordOutbound(chatId, msgId, `[Photo] ${caption ?? ""}`);
    return msgId;
  }

  async sendDocument(chatId: string, filePath: string, caption?: string): Promise<string> {
    const [msgId] = await this.sendAttachment(chatId, filePath, "file", caption);
    this.recordOutbound(chatId, msgId, `[Document] ${caption ?? ""}`);
    return msgId;
  }

  async downloadFile(fileId: string, destDir: string, fileName?: string): Promise<string> {
    const file = await this.retry("downloading a file", () => this.bot.api.getFile(fileId));
    const filePath = file.file_path;
    if (!filePath) throw new Error("Telegram returned no file_path");

    const url = `https://api.telegram.org/file/bot${this.token}/${filePath}`;
    const buffer = await this.retry("downloading a file", async () => {
      const resp = await fetch(url);
      if (!resp.ok) throw new Error(`Failed to download: ${resp.status}`);
      return Buffer.from(await resp.arrayBuffer());
    });
    const localPath = downloadPath(destDir, fileName ?? filePath);

    mkdirSync(destDir, { recursive: true });
    writeFileSync(localPath, buffer);
    return localPath;
  }

  async sendFile(chatId: string, filePath: string, caption?: string): Promise<void> {
    await this.sendDocument(chatId, filePath, caption);
  }

  async sendTyping(chatId: string): Promise<void> {
    try {
      await this.bot.api.sendChatAction(chatId, "typing");
    } catch {
      // Ignore
    }
  }
}
