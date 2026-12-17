export interface InboundMessage {
  channelType: "telegram" | "discord" | string;
  chatId: string;
  senderId: string;
  senderName: string;
  messageId: string;
  text: string;
  isGroup: boolean;
  timestamp: number;
  // Forum topic of a Telegram group, which is a conversation of its own
  threadId?: string;
  replyToMessageId?: string;
  replyText?: string;
  replySenderName?: string;
  replyIsQuote?: boolean;
  attachments?: Attachment[];
  replyAttachments?: Attachment[];
  raw: unknown;
}

export interface Attachment {
  type: "photo" | "document" | "audio" | "voice" | "video";
  fileId: string;
  fileName?: string;
  mimeType?: string;
  localPath?: string;
}

export interface OutboundAttachment {
  type: "file" | "photo";
  path: string;
  caption?: string;
}

export interface OutboundMessage {
  chatId: string;
  text: string;
  parseMode?: "MarkdownV2" | "HTML";
  plainFallback?: string;
  replyToMessageId?: string;
  attachments?: OutboundAttachment[];
  // Buttons below the text; pressing one sends its label as a message
  buttons?: string[];
  // A status message (the progress card) that is edited and deleted while a turn runs: not chat history
  transient?: boolean;
  // Arrives without a sound; status messages always do
  silent?: boolean;
  // A turn's answer: keeps trying for minutes when the network is down
  important?: boolean;
  // The text as a Telegram rich message, for what `text` cannot show (tables, foldable parts, great length).
  // `text` is sent instead when Telegram does not take it.
  rich?: string;
}

/** A reply while it is being written, shown in place of the progress card (see ChannelAdapter.sendDraft). */
export interface DraftContent {
  text: string;
  parseMode?: "HTML";
  plainFallback?: string;
  rich?: string;
}

export interface InlineButton {
  text: string;
  data: string;
}

export type MessageHandler = (msg: InboundMessage) => Promise<void>;
export type CommandHandler = (msg: InboundMessage) => Promise<void>;

export interface HistoryMessage {
  id: string;
  ts: number;
  sender: string;
  senderId: string;
  text: string;
  media?: string[];
  replyToId?: string;
  replyToSender?: string;
  replyToText?: string;
  // Telegram forum topic (see InboundMessage.threadId)
  threadId?: string;
}

export interface ChannelAdapter {
  readonly type: string;
  username?: string;
  // The bot's own user id on the platform, once connected
  readonly botUserId?: string;
  start(): Promise<void>;
  stop(): Promise<void>;
  send(msg: OutboundMessage): Promise<string>;
  /** Like send, but returns the ids of every chat message it produced (a long text is split into several). */
  sendMessages?(msg: OutboundMessage): Promise<string[]>;
  sendWithButtons?(chatId: string, text: string, buttons: InlineButton[][]): Promise<string>;
  /** Rejects if the message could not be edited (it was deleted, say), so that the caller can send a new one. */
  editMessage(
    chatId: string,
    messageId: string,
    text: string,
    buttons?: string[],
    parseMode?: "MarkdownV2" | "HTML",
    plainFallback?: string,
    // The message stays a status message (see OutboundMessage.transient); otherwise it now holds a reply
    opts?: { transient?: boolean },
  ): Promise<void>;
  deleteMessage?(chatId: string, messageId: string): Promise<void>;
  /** Sets the bot's reaction on a message, replacing its previous one; null clears it. Never throws. */
  setReaction?(chatId: string, messageId: string, emoji: string | null): Promise<void>;
  sendPhoto?(chatId: string, filePath: string, caption?: string): Promise<string>;
  sendDocument?(chatId: string, filePath: string, caption?: string): Promise<string>;
  sendFile?(chatId: string, filePath: string, caption?: string): Promise<void>;
  downloadFile?(fileId: string, destDir: string, fileName?: string): Promise<string>;
  fetchHistory?(chatId: string, limit?: number): Promise<HistoryMessage[]>;
  setMessageStore?(store: any, botName?: string): void;
  onMessage(handler: MessageHandler): void;
  onCommand(command: string, handler: CommandHandler): void;
  onCallback?(prefix: string, handler: (ctx: any) => Promise<void>): void;
  sendTyping(chatId: string): Promise<void>;
  /** Whether the chat can show a reply as it is being written. */
  canDraft?(chatId: string): boolean;
  /** Shows or updates a draft, which is gone once a message is sent. Rejects if the chat cannot show it. */
  sendDraft?(chatId: string, draftId: number, content: DraftContent): Promise<void>;
  /** Names a topic after its task, if whoever opened it gave it no name. */
  nameThread?(chatId: string, threadId: string, title: string): Promise<void>;
  /** Called when the user presses the stop button of a draft. */
  onStopDraft?(handler: (chat: { chatId: string; threadId?: string; senderId: string }) => void): void;
  /** Runs something whose messages to the chat go to one of its forum topics. */
  inThread?<T>(chatId: string, threadId: string | undefined, run: () => T): T;
}
