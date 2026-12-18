import type { Logger } from "pino";
import type { ChannelAdapter } from "../channels/types.js";
import { keepEnd } from "../channels/telegram/formatter.js";
import { formatTelegramReply } from "../channels/telegram/rich.js";
import { appendText } from "../engines/text-blocks.js";
import { isNetworkError, partlySent } from "../util/net-error.js";

const TICK_INTERVAL = 3000;
const FLUSH_MIN = 3000;
const FLUSH_MAX = 15000;
const FLUSH_TAU = 120000;
// Interim text blocks arriving within this window are posted together as one message
export const INTERIM_COALESCE_MS = 3000;
// Telegram allows 40 drafts in 30 s per chat, and drops one that is not renewed within 30 s
const DRAFT_TICK = 400;
const DRAFT_INTERVAL = 1200;
const DRAFT_KEEPALIVE = 15_000;
// Discord takes about 5 edits in 5 s per channel. New content shows at that pace; otherwise the card only beats.
const DISCORD_TICK = 300;
const DISCORD_INTERVAL = 1200;
const DISCORD_IDLE_INTERVAL = 2500;
// "Bot is typing…" fades after 10 s
const TYPING_INTERVAL = 8000;
// How much of a reply being written fits on a card, with room for markup
const CARD_CHARS = { telegram: 3500, other: 1700 };
// What one Telegram message holds
const TELEGRAM_CHARS = 4096;
const SILENT_MARK = "[SILENT]";

// Turns shown per chat right now: they share its rate limits
const shownTurns = new Map<string, number>();
let lastDraftId = Date.now() % 1_000_000_000;

function getFlushInterval(elapsedMs: number): number {
  return FLUSH_MIN + (FLUSH_MAX - FLUSH_MIN) * (1 - Math.exp(-elapsedMs / FLUSH_TAU));
}

const GLYPH_FRAMES = ["·", "✢", "✶", "✻", "✽", "✽", "✻", "✶", "✢", "·"];

const TOOL_ICONS: Record<string, string> = {
  Read: "↓",
  Write: "↑",
  Edit: "δ",
  Bash: "$",
  Glob: "⊕",
  Grep: "⊕",
  Agent: "◇",
  WebSearch: "⊙",
  WebFetch: "⊙",
};

const SPINNER_VERBS = [
  "Accomplishing", "Architecting", "Baking", "Brewing", "Calculating",
  "Channeling", "Choreographing", "Churning", "Composing", "Computing",
  "Crafting", "Creating", "Deliberating", "Generating", "Ideating",
  "Imagining", "Kneading", "Orchestrating", "Pondering", "Processing",
  "Synthesizing", "Thinking", "Tinkering", "Vibing", "Working",
];

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** Unfinished reply text as the reader may see it: without button markup or a [SILENT] line, complete or begun. */
function readable(text: string): string {
  const shown = text
    .replace(/\[button:[^\]]*(?:\]|$)/gi, "")
    .replace(/<<[^<>\n]+(?:>>|>?$)/g, "")
    .trimEnd();
  const lines = shown.split("\n");
  const last = lines[lines.length - 1].trim();
  if (last && SILENT_MARK.startsWith(last)) lines.pop();
  return lines.join("\n").trim();
}

/** The last part of a text that outgrew its message, starting at a line and reopening a code block cut in two. */
function tail(text: string, max: number): string {
  if (text.length <= max) return text;
  let from = text.length - max;
  const line = text.indexOf("\n", from);
  if (line >= 0 && line < text.length - max / 2) from = line + 1;
  const inCode = (text.slice(0, from).match(/```/g)?.length ?? 0) % 2 === 1;
  return `…\n${inCode ? "```\n" : ""}${text.slice(from)}`;
}

/** A reply still being written may stop inside a code block, whose lines would be read as Markdown if left open. */
function closeCode(text: string): string {
  return (text.match(/```/g)?.length ?? 0) % 2 === 1 ? `${text}\n\`\`\`` : text;
}

function randomVerb(): string {
  return SPINNER_VERBS[Math.floor(Math.random() * SPINNER_VERBS.length)];
}

export interface ProgressOptions {
  // Show the reply while it is being written (on by default)
  stream?: boolean;
  // Send replies a normal Telegram message cannot show as rich messages (on by default)
  rich?: boolean;
  log?: Logger;
}

/**
 * Shows a turn in the chat: what the agent is doing and the reply as it is written, then the reply itself.
 * A private Telegram chat has drafts for that; elsewhere a message (the card) is edited. None of it makes a sound:
 * the reply comes as a new message, which does.
 */
export class ProgressTracker {
  private channel: ChannelAdapter;
  private chatId: string;
  private replyToMessageId?: string;

  private messageId: string | null = null;
  private completed: string[] = [];
  private currentLabel = "";
  // Empty while thinking: the glyph in front of the line stands for that
  private currentIcon = "";
  private phaseStart = Date.now();
  private globalStart = Date.now();
  private glyphIdx = 0;
  private verb = randomVerb();
  private lastFlush = 0;
  private flushing = false;
  private flushTimer?: ReturnType<typeof setInterval>;
  private done = false;
  private buffer = "";
  private pendingFlush: Promise<void> = Promise.resolve();
  // The progress update being sent right now, if any
  private flushInFlight: Promise<void> = Promise.resolve();
  // Interim text waiting for its coalescing window to close
  private interimBlocks: string[] = [];
  private interimTimer?: ReturnType<typeof setTimeout>;
  private interimQueue: Promise<void> = Promise.resolve();
  private interimIds: string[] = [];
  private interimPosts = 0;
  // Interim text that could not be posted; it goes out with the final reply instead
  private unsentInterim: string[] = [];
  // Set while an interim message is posted, so the progress message is not sent or edited in between
  private holdProgress = false;
  private lastInterim = "";
  // The messages that last interim text was posted as
  private lastInterimIds: string[] = [];
  private stream: boolean;
  private rich: boolean;
  private log?: Logger;
  // Set while the chat shows the turn as a draft instead of a card
  private draftId?: number;
  // Text of the reply so far, and the part of its last block that the engine may still take back
  private live = "";
  private preview = "";
  private writing = false;
  private lastShown = "";
  // Set when there is something the chat has not seen yet
  private dirty = true;
  private typingTimer?: ReturnType<typeof setInterval>;

  constructor(channel: ChannelAdapter, chatId: string, replyToMessageId?: string, opts: ProgressOptions = {}) {
    this.channel = channel;
    this.chatId = chatId;
    this.replyToMessageId = replyToMessageId;
    this.stream = opts.stream ?? true;
    this.rich = opts.rich ?? true;
    this.log = opts.log;
  }

  start(): void {
    const key = this.limitKey();
    shownTurns.set(key, (shownTurns.get(key) ?? 0) + 1);
    if (this.stream && this.channel.sendDraft && this.channel.canDraft?.(this.chatId)) {
      this.draftId = ++lastDraftId;
      this.tick();
    }
    if (this.isDiscord()) {
      // A reply that comes at once needs no card
      this.lastFlush = Date.now() - 200;
      this.typing();
      this.typingTimer = setInterval(() => this.typing(), TYPING_INTERVAL);
    }
    this.startTimer(this.draftId ? DRAFT_TICK : this.isDiscord() ? DISCORD_TICK : TICK_INTERVAL);
  }

  private isDiscord(): boolean {
    return this.channel.type === "discord";
  }

  /** Discord drops the typing notice when the bot posts a message, so it is sent again after each one. */
  private typing(): void {
    if (this.done) return;
    void Promise.resolve(this.channel.sendTyping?.(this.chatId)).catch(() => {});
  }

  private limitKey(): string {
    return `${this.channel.type}:${this.chatId}`;
  }

  private startTimer(every: number): void {
    clearInterval(this.flushTimer);
    this.flushTimer = setInterval(() => this.tick(), every);
  }

  private tick(): void {
    this.pendingFlush = this.flush().catch(() => {});
  }

  stop(): void {
    clearInterval(this.typingTimer);
    this.typingTimer = undefined;
    if (this.flushTimer) {
      clearInterval(this.flushTimer);
      this.flushTimer = undefined;
      const key = this.limitKey();
      const left = (shownTurns.get(key) ?? 1) - 1;
      if (left > 0) shownTurns.set(key, left);
      else shownTurns.delete(key);
    }
    // Text the agent already wrote still reaches the chat
    void this.flushInterim();
  }

  thinking(): void {
    this.dirty ||= this.writing || !this.isThinking();
    this.writing = false;
    // Reasoning in several blocks is one phase
    if (this.isThinking()) return;
    if (this.currentLabel && !this.currentLabel.startsWith("Thinking")) {
      const dur = ((Date.now() - this.phaseStart) / 1000).toFixed(1);
      this.completed.push(`${this.step()} (${dur}s)`);
    }
    this.currentLabel = `${this.verb}…`;
    this.currentIcon = "";
    this.phaseStart = Date.now();
  }

  private isThinking(): boolean {
    return Boolean(this.currentLabel) && !this.currentIcon;
  }

  private step(): string {
    return `${this.currentIcon} ${this.currentLabel}`.trim();
  }

  toolStart(name: string, detail?: string): void {
    this.dirty = true;
    this.writing = false;
    this.preview = "";
    if (this.currentLabel) {
      const dur = ((Date.now() - this.phaseStart) / 1000).toFixed(1);
      this.completed.push(`${this.step()} (${dur}s)`);
    }
    this.currentIcon = TOOL_ICONS[name] ?? "⚙";
    let shortDetail = "";
    if (detail) {
      try {
        const parsed = JSON.parse(detail);
        if (parsed.CommandLine) shortDetail = parsed.CommandLine;
        else if (parsed.path) shortDetail = parsed.path;
        else if (parsed.query) shortDetail = parsed.query;
        else shortDetail = detail;
      } catch {
        shortDetail = detail;
      }
      shortDetail = shortDetail.replace(/\s+/g, " ").trim();
      if (shortDetail.length > 60) shortDetail = shortDetail.slice(0, 60) + "…";
    }
    this.currentLabel = shortDetail ? `${name}: ${shortDetail}` : name;
    this.phaseStart = Date.now();
  }

  appendText(text: string, newBlock = false): void {
    this.buffer = appendText(this.buffer, text, newBlock);
    this.live = appendText(this.live, text, newBlock);
    this.preview = "";
    this.writing = true;
    this.dirty = true;
  }

  /** The text block being written, as far as it is known; appendText follows once it is complete. */
  previewText(text: string): void {
    this.preview = text;
    this.writing = true;
    this.dirty = true;
  }

  /** The text so far is not part of the reply: it was posted on its own, or dropped. */
  clearLive(): void {
    this.live = "";
    this.preview = "";
  }

  /**
   * Posts text the agent wrote before a tool call as its own chat message, replying to the triggering message.
   * Blocks arriving within INTERIM_COALESCE_MS are joined into one message. Each post moves the progress message
   * below it, so the spinner stays at the bottom of the chat and the final answer lands after the interim text.
   */
  postInterim(text: string): void {
    this.interimPosts += 1;
    this.interimBlocks.push(text);
    if (!this.interimTimer) {
      this.interimTimer = setTimeout(() => {
        this.interimTimer = undefined;
        void this.flushInterim();
      }, INTERIM_COALESCE_MS);
    }
  }

  /** Posts the interim text waiting to be coalesced now; resolves once every interim post has been sent. */
  flushInterim(): Promise<void> {
    if (this.interimTimer) {
      clearTimeout(this.interimTimer);
      this.interimTimer = undefined;
    }
    const text = this.interimBlocks.join("\n\n").trim();
    this.interimBlocks = [];
    if (text) {
      this.interimQueue = this.interimQueue.then(() => this.sendInterim(text)).catch((err: unknown) => {
        // The caller no longer has this text. Of one that went out in several messages, those that arrived belong
        // to the turn, and only the rest is owed (all of it where the adapter cannot say what the rest is).
        const partial = partlySent(err);
        if (partial) this.interimIds.push(...partial.sentIds);
        this.unsentInterim.push(partial?.unsentText ?? text);
        this.log?.warn({ error: err, chatId: this.chatId }, "Could not post interim text, keeping it for the final reply");
      });
    }
    return this.interimQueue;
  }

  /** `text` after the interim text that never reached the chat, which is then no longer waiting. */
  private withUnsentInterim(text: string): string {
    return [...this.unsentInterim.splice(0), text].filter((t) => t.trim()).join("\n\n");
  }

  /** Whether any interim text was handed over to be posted this turn. */
  hasInterim(): boolean {
    return this.interimPosts > 0;
  }

  /** Ids of the interim messages posted so far; replies to them are about this turn. */
  getInterimMessageIds(): readonly string[] {
    return this.interimIds;
  }

  /**
   * Called when an external message has been sent to the chat (e.g. via /api/send-message),
   * so the existing progress card is removed and the next update posts a fresh progress card below it.
   */
  async repostBelow(): Promise<void> {
    // A draft is gone once a message arrives
    this.lastShown = "";
    this.lastFlush = 0;
    await this.removeCard();
  }

  private async removeCard(): Promise<void> {
    if (!this.messageId) return;
    const progressId = this.messageId;
    this.messageId = null;
    await this.channel.deleteMessage?.(this.chatId, progressId).catch(() => {});
  }

  private async sendInterim(text: string, silent = true): Promise<void> {
    this.holdProgress = true;
    try {
      await this.flushInFlight;
      const message = {
        chatId: this.chatId,
        replyToMessageId: this.replyToMessageId,
        ...this.format(text),
        ...(silent ? { silent } : { important: true }),
      };
      // A long text arrives as several messages, all of which belong to the turn
      const ids = (this.channel.sendMessages ? await this.channel.sendMessages(message) : [await this.channel.send(message)])
        .filter(Boolean);
      this.interimIds.push(...ids);
      this.lastInterim = text;
      this.lastInterimIds = ids;
      // The next update posts the progress message again, below the interim text
      await this.repostBelow();
    } finally {
      this.holdProgress = false;
    }
  }

  /** Text in the platform's format: Telegram gets HTML from the agent's Markdown, Discord renders Markdown itself. */
  private format(text: string): { text: string; parseMode?: "HTML"; plainFallback?: string; rich?: string } {
    return this.channel.type === "telegram" ? formatTelegramReply(text, { rich: this.rich }) : { text };
  }

  getBuffer(): string {
    return this.buffer;
  }

  getMessageId(): string | null {
    return this.messageId;
  }

  /** Ends without posting an answer: stops the updates and removes the progress message. */
  async discard(): Promise<void> {
    await this.flushInterim();
    await this.settle();
    await this.removeCard();
  }

  /**
   * Ends a turn whose interim text was all it had to say. That came without a sound, so its last part is posted
   * again with one.
   */
  async finishWithInterim(): Promise<void> {
    let text = this.interimBlocks.join("\n\n").trim();
    this.interimBlocks = [];
    await this.flushInterim();
    await this.settle();
    let posted: string[] = [];
    if (this.unsentInterim.length) {
      text = this.withUnsentInterim(text);
    } else if (!text) {
      text = this.lastInterim;
      posted = this.lastInterimIds;
    }
    if (text) {
      try {
        await this.sendInterim(text, false);
      } catch (err) {
        // Nothing but the sound is missing when the text is in the chat already
        if (posted.length === 0) throw err;
        this.log?.warn({ error: err, chatId: this.chatId }, "Could not post the closing text again with a sound; it stays as it was posted");
        for (const id of partlySent(err)?.sentIds ?? []) await this.channel.deleteMessage?.(this.chatId, id).catch(() => {});
        posted = [];
      }
      for (const id of posted) await this.channel.deleteMessage?.(this.chatId, id).catch(() => {});
    }
    await this.removeCard();
  }

  private async settle(): Promise<void> {
    this.done = true;
    this.stop();
    await this.pendingFlush;
    // Skipped ticks resolve at once; an update sent by an earlier one may still be on its way
    await this.flushInFlight;
  }

  /**
   * Posts the final answer as a new message and removes the progress message: an edit would notify nobody.
   * A footer is one line of plain text set small under the reply: Discord subtext, and italics on Telegram, which
   * has no small text. Rejects if the answer could not be delivered.
   */
  async finish(
    finalText: string,
    buttons?: string[],
    opts: { mention?: { id: string; name: string }; footer?: string } = {},
  ): Promise<void> {
    await this.flushInterim();
    await this.settle();

    finalText = this.withUnsentInterim(finalText);
    const { mention } = opts;
    const footer = opts.footer?.replace(/\s+/g, " ").trim();
    const content = this.channel.type === "telegram"
      ? formatTelegramReply(finalText, { rich: this.rich, footer, mention })
      : { text: `${mention ? `<@${mention.id}>\n` : ""}${finalText}${footer ? `\n-# ${footer}` : ""}` };
    await this.channel.send({
      chatId: this.chatId,
      ...content,
      buttons,
      replyToMessageId: this.replyToMessageId,
      important: true,
    });
    await this.removeCard();
  }

  private async flush(): Promise<void> {
    if (this.flushing || this.done || this.holdProgress) return;
    const now = Date.now();
    const share = shownTurns.get(this.limitKey()) ?? 1;
    const interval = share * (this.draftId
      ? DRAFT_INTERVAL
      : this.isDiscord()
        ? this.dirty ? DISCORD_INTERVAL : DISCORD_IDLE_INTERVAL
        : getFlushInterval(now - this.globalStart));
    if (now - this.lastFlush < interval) return;

    this.flushing = true;
    const work = this.draftId ? this.sendDraft(this.draftId) : this.sendProgress();
    this.flushInFlight = work;
    await work;
  }

  /** The reply being written; text waiting to be posted on its own stays in view until it is. */
  private replySoFar(): string {
    if (!this.stream) return "";
    return readable([...this.interimBlocks, appendText(this.live, this.preview, true)].filter((t) => t.trim()).join("\n\n"));
  }

  private async sendDraft(draftId: number): Promise<void> {
    try {
      const reply = this.replySoFar();
      const status = reply && this.writing ? "" : this.statusLines(reply ? 0 : 3).join("\n");
      const shown = `${reply}\n${status}`;
      if (shown === this.lastShown && Date.now() - this.lastFlush < DRAFT_KEEPALIVE) return;
      const content = reply ? this.format(closeCode(reply)) : { text: "" };
      if (status) {
        const html = escapeHtml(status);
        content.text += reply ? `\n\n${html}` : html;
        content.parseMode = "HTML";
        content.plainFallback = reply ? `${content.plainFallback}\n\n${status}` : status;
        if (content.rich) content.rich += `<p>${html.replace(/\n/g, "<br>")}</p>`;
      }
      await this.channel.sendDraft!(this.chatId, draftId, content);
      this.lastShown = shown;
      this.lastFlush = Date.now();
    } catch (err) {
      const wait = (err as { parameters?: { retry_after?: number } })?.parameters?.retry_after;
      if (wait || isNetworkError(err)) {
        this.lastFlush = Date.now() + (wait ?? 3) * 1000;
      } else if (!this.done) {
        // This chat takes no drafts
        this.draftId = undefined;
        this.lastFlush = 0;
        this.startTimer(TICK_INTERVAL);
      }
    } finally {
      this.flushing = false;
    }
  }

  private async sendProgress(): Promise<void> {
    const startedAt = Date.now();
    this.dirty = false;
    try {
      const card = this.renderCard();
      if (!this.messageId) {
        this.messageId = (await this.channel.send({
          chatId: this.chatId,
          replyToMessageId: this.replyToMessageId,
          transient: true,
          ...card,
        })) || null;
        if (this.typingTimer) this.typing();
      } else if (card.text !== this.lastShown) {
        await this.channel.editMessage(this.chatId, this.messageId, card.text, undefined, card.parseMode, card.plainFallback, { transient: true });
      }
      this.lastShown = card.text;
      this.lastFlush = Date.now();
    } catch {
      // Ignore transient edit errors
    } finally {
      // discord.js itself waits when Discord asks to slow down, so there the pace counts from the start
      if (this.isDiscord()) this.lastFlush = startedAt;
      this.flushing = false;
    }
  }

  private renderCard(): { text: string; parseMode?: "HTML"; plainFallback?: string } {
    const glyph = GLYPH_FRAMES[this.glyphIdx++ % GLYPH_FRAMES.length];
    const reply = this.replySoFar();
    if (!reply) return { text: this.statusLines(3, glyph).join("\n").slice(0, 1000) };

    const telegram = this.channel.type === "telegram";
    const end = this.writing ? "▍" : `\n\n${this.statusLines(0, glyph).join("\n")}`;
    const part = closeCode(tail(reply, telegram ? CARD_CHARS.telegram : CARD_CHARS.other));
    if (!telegram) return { text: `${part}${end}` };
    const { text, plainFallback } = formatTelegramReply(part);
    // Markup and the padding of table rows can make the card longer than a message, which would then be split
    const plain = keepEnd(`${plainFallback}${end}`, TELEGRAM_CHARS);
    const html = `${text}${escapeHtml(end)}`;
    if (html.length > TELEGRAM_CHARS) return { text: plain };
    return { text: html, parseMode: "HTML", plainFallback: plain };
  }

  /** The last steps taken and the current one with its duration, or a moving glyph on a card that is edited rarely. */
  private statusLines(steps: number, glyph?: string): string[] {
    const lines = steps ? this.completed.slice(-steps).map((c) => `✓ ${c}`) : [];
    const seconds = Math.floor((Date.now() - this.phaseStart) / 5000) * 5;
    const time = (glyph && !this.isDiscord()) || seconds < 10 ? "" : ` (${seconds}s)`;
    const current = this.step() || "Thinking…";
    lines.push(`${glyph ?? "⋯"} ${current}${time}`);
    return lines;
  }
}
