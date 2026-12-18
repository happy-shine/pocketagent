import { AsyncResource } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Logger } from "pino";
import { checkAccess } from "../auth/access.js";
import { PairingManager } from "../auth/pairing.js";
import { TelegramAdapter } from "../channels/telegram/adapter.js";
import { DiscordAdapter } from "../channels/discord/adapter.js";
import type { ChannelAdapter, InboundMessage, InlineButton, HistoryMessage } from "../channels/types.js";
import type { GatewayConfig, ResolvedBotConfig } from "../config/types.js";
import { EngineManager } from "../engines/manager.js";
import type { EngineType, ModelInfo, EffortInfo, PeerBot } from "../engines/types.js";
import { ProgressTracker } from "../progress/progress.js";
import { appendText } from "../engines/text-blocks.js";
import { markdownToTelegramHtml, stripHtml } from "../channels/telegram/formatter.js";
import { isNetworkError } from "../util/net-error.js";
import { SessionManager } from "../sessions/manager.js";
import { conversationId, parseConversationId } from "../sessions/conversation.js";
import { sessionLabel, titleFromMessage } from "../sessions/title.js";
import { SessionStore } from "../sessions/store.js";
import type { MessageStore } from "../sessions/message-store.js";
import type { Session } from "../sessions/types.js";
import type { Scheduler } from "../scheduler/scheduler.js";
import {
  buildCronPrompt,
  cronSessionId,
  describeSchedule,
  formatTime,
  isSilentOutput,
  isSilentReply,
  parseScheduleInput,
  SILENT_TOKEN,
  scheduleTimezone,
} from "../scheduler/schedule.js";
import type { CronExecutionResult, CronJob, CronRunContext } from "../scheduler/types.js";
import type { JobManager } from "../jobs/manager.js";
import { buildJobCallbackPrompt, describeJobOutcome, formatDuration, jobDuration } from "../jobs/format.js";
import { isJobActive, type BackgroundJob, type JobCallbackState } from "../jobs/types.js";
import { buildGroupContext } from "./group-context.js";
import { formatContextUsage, sessionContextUsage } from "../sessions/context-usage.js";
import { decideFollowUp, formatMessageIds, formatSteerText, type SteerMailbox } from "../steer/steer.js";
import { listMemoryFiles, loadMemorySnapshot, type MemoryStoreSnapshot } from "../memory/store.js";
import { MemoryWriter } from "../memory/writer.js";
import { MemoryAutopilot, type SidePurpose } from "../memory/auto.js";
import { EngineTypeSchema, type MemoryConfig } from "../config/schema.js";

// Index lines /memory shows per store
const MEMORY_LINES_SHOWN = 40;

// Reactions on a message sent while a turn runs; all are in Telegram's fixed reaction set
const REACTION_STEER_PENDING = "👀";
const REACTION_STEER_DELIVERED = "👌";
const REACTION_QUEUED = "🫡";

interface TurnResponse {
  text: string;
  // Text written after the last tool call, i.e. the final answer without progress narration
  finalText: string;
  isError: boolean;
  errorMessage?: string;
}

/** The chat turn in progress, which API calls made by the CLI during it are attributed to. */
export interface TurnInfo {
  senderId: string;
  senderName: string;
  messageId: string;
  // Topic of the chat it runs in
  threadId?: string;
  sessionId: string;
  // Engine the turn runs on; /engine may move the session to another one meanwhile
  engine: EngineType;
  // Background jobs started during this turn, to cap how many one message can start
  jobsStarted: number;
  // Chat messages that belong to the turn (what started it and what joined it); a reply to one joins it too
  messageIds: Set<string>;
  tracker?: ProgressTracker;
}

// What engines report as the result of a turn that /stop ended
const INTERRUPTED = "(Interrupted)";

const CRON_STATUS_LABELS: Record<string, string> = {
  ok: "succeeded",
  silent: "nothing to report",
  error: "failed",
  timeout: "timed out",
  skipped: "skipped",
};

/** A chat message as recorded in session history, which other engines get on a handover. */
function historyTextOf(msg: InboundMessage): string {
  return msg.replyText ? `[In reply to ${msg.replySenderName ?? "Unknown"}: ${msg.replyText}]\n${msg.text}` : msg.text;
}

/**
 * Text written before a tool call, as posted on its own: without button markup or a closing `[SILENT]` line;
 * empty if nothing is left to post.
 */
function interimBody(block: string): string {
  const lines = block.trim().split("\n");
  if (lines[lines.length - 1].trim() === SILENT_TOKEN) lines.pop();
  return extractButtons(lines.join("\n")).text.trim();
}

/** A chat turn whose final answer is `[SILENT]`, so nothing more is posted. */
function isSilentTurn(response: TurnResponse): boolean {
  return isSilentReply(response.finalText) || isSilentReply(response.text);
}

/** Strips `[button: A | B]` and `<<A>>` markup from a reply and returns the button labels. */
function extractButtons(response: string): { text: string; buttons?: string[] } {
  const labels = new Set<string>();
  const add = (list: string[]) => {
    for (const label of list) if (label.trim()) labels.add(label.trim());
    return "";
  };
  // Code may hold "<<" of its own: std::cout << x, cat <<EOF
  const text = response
    .split(/(```[\s\S]*?```|`[^`\n]+`|<pre[\s>][\s\S]*?<\/pre>|<code[\s>][\s\S]*?<\/code>)/i)
    .map((part, i) =>
      i % 2 === 1
        ? part
        : part
            .replace(/\[button:\s*([^\]]+)\]/gi, (_, list: string) => add(list.split("|")))
            .replace(/<<([^\s<>](?:[^<>\n]*[^\s<>])?)>>/g, (_, label: string) => add([label])))
    .join("");
  return labels.size > 0 ? { text: text.trim(), buttons: [...labels] } : { text };
}

/** The bot's own replies use light Markdown, which Telegram only shows as such when sent as HTML. */
function withFormattedReplies(channel: ChannelAdapter): ChannelAdapter {
  if (channel.type !== "telegram") return channel;
  const format = (text: string) => {
    const html = markdownToTelegramHtml(text);
    return { html, plain: stripHtml(html) };
  };
  const formatted: ChannelAdapter = Object.create(channel);
  formatted.send = (msg) => {
    if (msg.parseMode || !msg.text) return channel.send(msg);
    const { html, plain } = format(msg.text);
    return channel.send({ ...msg, text: html, parseMode: "HTML", plainFallback: plain });
  };
  if (channel.sendWithButtons) {
    formatted.sendWithButtons = (chatId, text, buttons) => {
      const { html, plain } = format(text);
      return (channel as TelegramAdapter).sendWithButtons(chatId, html, buttons, undefined, "HTML", plain);
    };
  }
  return formatted;
}

// Sessions listed by /sessions; Telegram allows 100 buttons and Discord 25
const SESSIONS_SHOWN = 14;

export class BotInstance {
  readonly botId: string;
  name: string;
  config: ResolvedBotConfig;
  readonly telegram?: TelegramAdapter;
  readonly discord?: DiscordAdapter;
  private sessionManager: SessionManager;
  private pairingManager: PairingManager;
  private engineManager: EngineManager;
  private messageStore: MessageStore;
  private log: Logger;
  private dataDir: string;
  private allowFrom: Set<string>;
  private runtimeGroups: Record<string, { enabled: boolean; allowFrom?: string[] }>;
  // Per conversation, i.e. a chat or one of its topics (see sessions/conversation.ts)
  private chatQueues = new Map<string, Promise<void>>();
  private peerBots: PeerBot[] = [];
  private scheduler?: Scheduler;
  private jobManager?: JobManager;
  // Conversations with a turn running right now
  private busyChats = new Set<string>();
  // Turn currently running per conversation, used to attribute API calls the CLI makes during that turn
  private turnSenders = new Map<string, TurnInfo>();
  // Messages relayed into a running turn, which the session's next turn must not get again as chat context
  private steeredIds = new Map<string, Set<string>>();
  // Scheduled runs and side questions running now, in sessions of their own that the session manager does not keep;
  // engine is set for side questions (/btw), which /stop ends along with the chat's turn
  private sideRuns = new Map<string, { chatId: string; threadId?: string; channelType: string; engine?: EngineType }>();
  private steerMailbox?: SteerMailbox;
  // Background memory upkeep: recall by alias, review of finished turns, daily consolidation
  private memoryAuto?: MemoryAutopilot;

  constructor(opts: {
    botConfig: ResolvedBotConfig;
    gatewayConfig: GatewayConfig;
    engineManager: EngineManager;
    messageStore: MessageStore;
    dataDir: string;
    log: Logger;
    scheduler?: Scheduler;
    jobs?: JobManager;
    steerMailbox?: SteerMailbox;
    memorySettings?: () => MemoryConfig;
  }) {
    this.config = opts.botConfig;
    this.engineManager = opts.engineManager;
    this.scheduler = opts.scheduler;
    this.jobManager = opts.jobs;
    this.steerMailbox = opts.steerMailbox;
    this.messageStore = opts.messageStore;
    this.dataDir = opts.dataDir;
    this.log = opts.log.child({ bot: opts.botConfig.name, botId: opts.botConfig.botId });
    this.botId = opts.botConfig.botId;
    this.name = opts.botConfig.name;

    const sessionStore = new SessionStore(join(opts.dataDir, "sessions", this.botId));
    this.sessionManager = new SessionManager(sessionStore);
    this.sessionManager.loadAll();

    if (opts.memorySettings) {
      this.memoryAuto = new MemoryAutopilot({
        store: new MemoryWriter(join(opts.dataDir, "memory")),
        botId: this.botId,
        log: this.log,
        settings: opts.memorySettings,
        timezone: () => this.scheduler?.timezone() ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
        runSide: (run) => this.runMemorySide(run, opts.memorySettings!()),
        findSession: (sessionId) => this.sessionManager.findSession(sessionId),
        autoTitle: () => this.config.autoTitle,
        saveCursor: async (session, turnId) => {
          session.memoryCursor = turnId;
          await this.sessionManager.flush(conversationId(session));
        },
      });
    }

    const pairingPath = join(opts.dataDir, "credentials", this.botId, "telegram-pairing.json");
    this.pairingManager = new PairingManager(pairingPath);

    if (opts.botConfig.token) {
      this.telegram = new TelegramAdapter(opts.botConfig.token, this.log);
      this.telegram.setMessageStore(this.messageStore, this.name);
      this.telegram.setTriggerWordsResolver((chatId) => this.getTriggerWords(chatId));
    }

    if (opts.botConfig.discordToken) {
      this.discord = new DiscordAdapter(opts.botConfig.discordToken, this.log);
      this.discord.setMessageStore(this.messageStore, this.name);
      this.discord.setTriggerWordsResolver((id) => this.getDiscordTriggerWords(id));
    }

    this.allowFrom = this.loadAllowFrom();
    this.runtimeGroups = this.loadRuntimeGroups();
  }

  getTriggerWords(chatId: string): string[] {
    const botTriggers = this.config.triggerWords ?? [];
    const groupTriggers = this.config.groups[chatId]?.triggerWords ?? [];
    return Array.from(new Set([...botTriggers, ...groupTriggers]));
  }

  getDiscordTriggerWords(guildOrChannelId: string): string[] {
    const botTriggers = this.config.triggerWords ?? [];
    const guildTriggers = this.config.guilds[guildOrChannelId]?.triggerWords ?? [];
    return Array.from(new Set([...botTriggers, ...guildTriggers]));
  }

  setPeerBots(peers: PeerBot[]): void {
    this.peerBots = peers.filter((b) => b.name !== this.name);
  }

  getUsername(): string | undefined {
    return this.telegram?.username ?? this.discord?.username;
  }

  getAllowFrom(): string[] {
    return [...this.allowFrom];
  }

  getRuntimeGroups(): Record<string, { enabled: boolean; allowFrom?: string[] }> {
    return { ...this.runtimeGroups };
  }

  getSessionManager(): SessionManager {
    return this.sessionManager;
  }

  getDataDir(): string {
    return this.dataDir;
  }

  getPendingPairings() {
    return this.pairingManager.listPending();
  }

  /** The turn running in the session that asks, or else in the chat or any of its topics. */
  getTurnSender(chatId: string, sessionId?: string): TurnInfo | undefined {
    const turns = [...this.turnSenders.entries()];
    return turns.find(([, turn]) => sessionId && turn.sessionId === sessionId)?.[1]
      ?? this.turnSenders.get(chatId)
      ?? turns.find(([id]) => parseConversationId(id).chatId === chatId)?.[1];
  }

  isSessionBusy(sessionId: string): boolean {
    return [...this.turnSenders.values()].some((turn) => turn.sessionId === sessionId);
  }

  /** Removes the progress card so the next progress tick posts it below any freshly sent chat message. */
  async repostProgress(chatId: string, sessionId?: string): Promise<void> {
    const turn = this.getTurnSender(chatId, sessionId);
    if (turn?.tracker) {
      await turn.tracker.repostBelow();
    }
  }

  /** The bot's adapter for a platform; without one named, the bot's only (or Telegram) adapter. */
  getChannel(channelType?: string): ChannelAdapter | undefined {
    if (channelType === "telegram") return this.telegram;
    if (channelType === "discord") return this.discord;
    return this.telegram ?? this.discord;
  }

  /**
   * The chat that API calls from a CLI session belong to, and the run going on in it now (an object that
   * stays the same for one turn), or undefined if the session is not this bot's.
   */
  resolveApiSession(sessionId: string): { chatId: string; threadId?: string; channelType: string; turn?: object } | undefined {
    const side = this.sideRuns.get(sessionId);
    if (side) return { chatId: side.chatId, threadId: side.threadId, channelType: side.channelType, turn: side };
    const session = this.sessionManager.findSession(sessionId);
    if (!session) return undefined;
    const turn = this.turnSenders.get(conversationId(session));
    return { chatId: session.chatId, threadId: session.threadId, channelType: session.channelType, turn: turn?.sessionId === sessionId ? turn : undefined };
  }

  /** Working directory of a chat session, where background jobs run unless told otherwise. */
  getSessionWorkspace(sessionId: string): string | undefined {
    const session = this.sessionManager.findSession(sessionId);
    if (!session) return undefined;
    const live = this.engineManager.getWorkspaceDir(session.sessionId, session.activeEngine);
    if (live) return live;
    const safeChatId = session.chatId.replace(/[^a-zA-Z0-9_-]/g, "_");
    return join(this.dataDir, "workspaces", this.botId, `${safeChatId}_${session.workspaceId ?? session.sessionId}`);
  }

  /** Chat details as recorded on its sessions; undefined if the bot has never talked in that chat. */
  getChatInfo(chatId: string): { channelType: string; isGroup: boolean } | undefined {
    const session = this.sessionManager.getActiveSession(chatId)
      ?? this.sessionManager.getAllChats().find((c) => parseConversationId(c.chatId).chatId === chatId)?.sessions[0];
    if (!session) return undefined;
    return { channelType: session.channelType, isGroup: Boolean(session.isGroup) };
  }

  /**
   * Scheduled tasks run unattended with full permissions, so in groups only users the bot explicitly
   * trusts (paired / allowlisted, or listed on the group) may manage them. In DMs, chat access suffices.
   */
  canManageCron(senderId: string | undefined, chatId: string, isGroup: boolean): boolean {
    if (!senderId) return false;
    const allowFrom = this.loadAllowFrom();
    const groups = this.loadRuntimeGroups();
    const access = checkAccess({
      senderId,
      chatId,
      isGroup,
      dmPolicy: this.config.dmPolicy,
      groupPolicy: this.config.groupPolicy,
      allowFrom: [...allowFrom],
      groups,
    });
    if (!access.allowed) return false;
    if (!isGroup) return true;
    return allowFrom.has(senderId) || Boolean(groups[chatId]?.allowFrom?.includes(senderId));
  }

  approvePairing(code: string): { senderId: string; chatId?: string } | null {
    const res = this.pairingManager.approve(code);
    if (res) {
      this.savePairedUsers([...new Set([...this.loadPairedUsers(), res.senderId])]);
      if (res.chatId && res.chatId !== res.senderId) {
        this.savePairedGroups({ ...this.loadPairedGroups(), [res.chatId]: { enabled: true } });
      }
      this.allowFrom = this.loadAllowFrom();
      this.runtimeGroups = this.loadRuntimeGroups();
    }
    return res;
  }

  updateConfig(newConfig: ResolvedBotConfig): void {
    this.revokeRemoved(this.config, newConfig);
    this.config = newConfig;
    this.name = newConfig.name;
    this.allowFrom = this.loadAllowFrom();
    this.runtimeGroups = this.loadRuntimeGroups();
    this.log.info({ bot: this.name }, "Bot configuration hot-reloaded");
  }

  /**
   * Approved pairings are kept in the credentials folder and copied to config.yaml. Taking a user or group out of
   * config.yaml has to end their access, so they are dropped from the credentials folder as well.
   */
  private revokeRemoved(before: ResolvedBotConfig, after: ResolvedBotConfig): void {
    const users = before.allowFrom.filter((id) => !after.allowFrom.includes(id));
    const paired = this.loadPairedUsers();
    if (paired.some((id) => users.includes(id))) {
      this.savePairedUsers(paired.filter((id) => !users.includes(id)));
      this.log.info({ users }, "Removed users who are no longer in the config");
    }
    const groups = Object.keys(before.groups).filter((id) => !after.groups[id]);
    const pairedGroups = this.loadPairedGroups();
    if (groups.some((id) => pairedGroups[id])) {
      for (const id of groups) delete pairedGroups[id];
      this.savePairedGroups(pairedGroups);
      this.log.info({ groups }, "Removed groups that are no longer in the config");
    }
  }

  /** Users allowed by the config or by an approved pairing. */
  private loadAllowFrom(): Set<string> {
    return new Set([...(this.config.allowFrom ?? []), ...this.loadPairedUsers()]);
  }

  /** Groups allowed by the config or by an approved pairing; what the config says about a group wins. */
  private loadRuntimeGroups(): Record<string, { enabled: boolean; allowFrom?: string[] }> {
    return { ...this.loadPairedGroups(), ...(this.config.groups ?? {}) };
  }

  private loadPairedUsers(): string[] {
    return this.readCredentials("telegram-allowFrom.json").allowFrom ?? [];
  }

  private savePairedUsers(allowFrom: string[]): void {
    this.writeCredentials("telegram-allowFrom.json", { allowFrom });
  }

  private loadPairedGroups(): Record<string, { enabled: boolean; allowFrom?: string[] }> {
    return this.readCredentials("telegram-groups.json").groups ?? {};
  }

  private savePairedGroups(groups: Record<string, { enabled: boolean; allowFrom?: string[] }>): void {
    this.writeCredentials("telegram-groups.json", { groups });
  }

  private readCredentials(file: string): any {
    try {
      return JSON.parse(readFileSync(join(this.dataDir, "credentials", this.botId, file), "utf-8")) ?? {};
    } catch {
      return {};
    }
  }

  private writeCredentials(file: string, data: unknown): void {
    const dir = join(this.dataDir, "credentials", this.botId);
    mkdirSync(dir, { recursive: true });
    const tmp = join(dir, `${file}.tmp`);
    writeFileSync(tmp, JSON.stringify(data, null, 2));
    renameSync(tmp, join(dir, file));
  }

  async start(): Promise<void> {
    if (this.telegram) {
      this.registerCommands(this.telegram);
      this.registerCallbacks(this.telegram, "telegram");
      this.telegram.onMessage((msg) => this.handleMessage(msg, this.telegram!));
      // The stop button of a reply being written
      this.telegram.onStopDraft(({ chatId, threadId, senderId }) => {
        if (!this.checkAccess({ senderId, chatId, isGroup: false }).allowed) return;
        void this.telegram!.inThread(chatId, threadId, () => this.stopTurn({ chatId, threadId }, this.telegram!))
          .catch((err) => this.log.error({ error: err }, "Could not stop the turn"));
      });
      await this.telegram.start();
    }

    if (this.discord) {
      this.registerCommands(this.discord);
      this.registerCallbacks(this.discord, "discord");
      this.discord.onMessage((msg) => this.handleMessage(msg, this.discord!));
      await this.discord.start();
    }
  }

  async stop(): Promise<void> {
    this.memoryAuto?.stop();
    if (this.telegram) await this.telegram.stop();
    if (this.discord) await this.discord.stop();
    await this.sessionManager.flushAll();
  }

  private registerCommands(adapter: ChannelAdapter): void {
    const channel = withFormattedReplies(adapter);
    channel.onCommand("engine", (msg) => this.handleEngine(msg, channel));
    channel.onCommand("cli", (msg) => this.handleEngine(msg, channel));
    channel.onCommand("model", (msg) => this.handleModel(msg, channel));
    channel.onCommand("effort", (msg) => this.handleEffort(msg, channel));
    channel.onCommand("thinking", (msg) => this.handleEffort(msg, channel));
    channel.onCommand("status", (msg) => this.handleStatus(msg, channel));
    channel.onCommand("new", (msg) => this.handleNew(msg, channel));
    channel.onCommand("sessions", (msg) => this.handleSessions(msg, channel));
    channel.onCommand("title", (msg) => this.handleTitle(msg, channel));
    channel.onCommand("btw", (msg) => this.handleBtw(msg, adapter));
    channel.onCommand("stop", (msg) => this.handleStop(msg, channel));
    channel.onCommand("queue", (msg) => this.handleMessage(msg, adapter, { queue: true }));
    channel.onCommand("cron", (msg) => this.handleCron(msg, channel));
    channel.onCommand("jobs", (msg) => this.handleJobs(msg, channel));
    channel.onCommand("memory", (msg) => this.handleMemory(msg, channel));
    channel.onCommand("help", (msg) => this.handleHelp(msg, channel));
    // Sent by Telegram's Start button: a new user gets the pairing code, others the help
    channel.onCommand("start", (msg) =>
      this.checkAccess(msg).allowed ? this.handleHelp(msg, channel) : this.handleMessage(msg, channel));
  }

  private registerCallbacks(channel: ChannelAdapter, channelType: string): void {
    if (!channel.onCallback) return;
    // Everyone in a group sees the bot's buttons, so a press needs the same access as a message
    const on = (prefix: string, handler: (ctx: any) => Promise<void>) =>
      channel.onCallback!(prefix, async (ctx) => {
        const chat = ctx.callbackQuery?.message?.chat;
        const chatId = String(ctx.chatId ?? chat?.id ?? "");
        const senderId = String(ctx.from?.id ?? ctx.senderId ?? "");
        const isGroup: boolean = ctx.isGroup ?? (chat ? chat.type !== "private" : Boolean(this.getChatInfo(chatId)?.isGroup));
        if (!this.checkAccess({ senderId, chatId, isGroup }).allowed) {
          this.log.info({ chatId, senderId, button: prefix }, "Ignored a button press without access");
          return;
        }
        await handler(ctx);
      });

    // The conversation whose menu was used
    const pressedIn = (ctx: any): string => {
      const message = ctx.callbackQuery?.message;
      const chatId = String(ctx.chatId ?? message?.chat?.id ?? "");
      return conversationId({ chatId, threadId: message?.is_topic_message && message.message_thread_id ? String(message.message_thread_id) : undefined });
    };

    // Engine picker callback
    on("engine", async (ctx) => {
      const data: string = ctx.data ?? ctx.callbackQuery?.data ?? "";
      // A client can send any callback data, not only what the bot's buttons hold
      const engine = EngineTypeSchema.safeParse(data.split(":")[1]).data;
      const chatId = pressedIn(ctx);
      if (!engine || !chatId) return;

      const session = this.sessionManager.resolve({
        chatId,
        channelType,
        defaultEngine: this.config.engine,
      });

      this.sessionManager.setEngine(session.sessionId, engine);
      await this.sessionManager.flush(chatId);
      this.triggerBioSync();

      try {
        await ctx.editMessageText(`Active engine switched to *${engine.toUpperCase()}*\nContext from previous turns is preserved.`, {
          parse_mode: "Markdown",
          reply_markup: { inline_keyboard: [] },
        });
      } catch {}
    });

    // Model picker callback
    on("model", async (ctx) => {
      const data: string = ctx.data ?? ctx.callbackQuery?.data ?? "";
      const model = data.slice("model:".length);
      const chatId = pressedIn(ctx);
      if (!model || !chatId) return;

      const session = this.sessionManager.resolve({
        chatId,
        channelType,
        defaultEngine: this.config.engine,
      });

      this.sessionManager.setModel(session.sessionId, model);

      let effortAdjustNote = "";
      try {
        const caps = await this.engineManager.getCapabilities(session.activeEngine);
        const m = caps.models.find((mod) => mod.id.toLowerCase() === model.toLowerCase());
        if (m && m.supportedEfforts && m.supportedEfforts.length > 0) {
          const currentEffort = session.engineEfforts?.[session.activeEngine] || session.effort;
          const isSupported = currentEffort && m.supportedEfforts.some((e) => e.id.toLowerCase() === currentEffort.toLowerCase());
          if (!isSupported) {
            const fallbackEffort = m.defaultEffort || m.supportedEfforts.find((e) => e.isDefault)?.id || m.supportedEfforts[0].id;
            this.sessionManager.setEffort(session.sessionId, fallbackEffort);
            effortAdjustNote = ` (Reasoning effort: \`${fallbackEffort}\`)`;
          }
        }
      } catch {}

      await this.sessionManager.flush(chatId);
      this.triggerBioSync();

      try {
        await ctx.editMessageText(`Model set to: \`${model}\` (${session.activeEngine.toUpperCase()})${effortAdjustNote}`, {
          parse_mode: "Markdown",
          reply_markup: { inline_keyboard: [] },
        });
      } catch {}
    });

    // Effort picker callback
    on("effort", async (ctx) => {
      const data: string = ctx.data ?? ctx.callbackQuery?.data ?? "";
      const effort = data.slice("effort:".length);
      const chatId = pressedIn(ctx);
      if (!effort || !chatId) return;

      const session = this.sessionManager.resolve({
        chatId,
        channelType,
        defaultEngine: this.config.engine,
      });

      this.sessionManager.setEffort(session.sessionId, effort);
      await this.sessionManager.flush(chatId);
      this.triggerBioSync();

      const activeModel = session.engineModels?.[session.activeEngine] || session.model || "default";
      try {
        await ctx.editMessageText(`Reasoning effort set to: *${effort}* for *${session.activeEngine.toUpperCase()}* (\`${activeModel}\`)`, {
          parse_mode: "Markdown",
          reply_markup: { inline_keyboard: [] },
        });
      } catch {}
    });

    // Sessions switcher callback
    on("sw", async (ctx) => {
      const data: string = ctx.data ?? ctx.callbackQuery?.data ?? "";
      const idx = Number(data.split(":")[1]);
      const chatId = pressedIn(ctx);
      if (isNaN(idx) || !chatId) return;

      const target = this.sessionManager.switchTo(chatId, idx);
      if (target) {
        await this.sessionManager.flush(chatId);
        try {
          await ctx.editMessageText(
            `Switched to Session #${target.sessionNum} [${target.activeEngine.toUpperCase()}] (${sessionLabel(target)})`,
            { reply_markup: { inline_keyboard: [] } },
          );
        } catch {}
      }
    });

    // Scheduled task buttons: cron:<run|pause|resume>:<jobId>
    on("cron", async (ctx) => {
      const data: string = ctx.data ?? ctx.callbackQuery?.data ?? "";
      const [, action, jobId] = data.split(":");
      const chatId = String(ctx.chatId ?? ctx.callbackQuery?.message?.chat?.id ?? "");
      const senderId = String(ctx.from?.id ?? ctx.senderId ?? "");
      const job = jobId ? this.scheduler?.get(jobId) : undefined;
      if (!job || job.botId !== this.botId || job.chatId !== chatId) return;

      const reply = !this.canManageCron(senderId, chatId, job.isGroup)
        ? "Only authorized users can manage scheduled tasks in this chat."
        : this.applyCronAction(job, action);
      try {
        await ctx.editMessageText(reply, { reply_markup: { inline_keyboard: [] } });
      } catch {}
    });

    // Background job buttons: job:<stop|log>:<jobId>
    on("job", async (ctx) => {
      const data: string = ctx.data ?? ctx.callbackQuery?.data ?? "";
      const [, action, jobId] = data.split(":");
      const chatId = String(ctx.chatId ?? ctx.callbackQuery?.message?.chat?.id ?? "");
      const senderId = String(ctx.from?.id ?? ctx.senderId ?? "");
      const senderName = String(ctx.from?.first_name ?? ctx.from?.username ?? ctx.senderName ?? senderId);
      const job = jobId ? this.jobManager?.get(jobId) : undefined;
      if (!job || job.botId !== this.botId || job.chatId !== chatId) return;

      if (action === "log") {
        await this.postJobLog(job, channel);
      } else if (action === "stop") {
        const reply = this.stopJob(job, senderId, senderName);
        try {
          await ctx.editMessageText(reply, { reply_markup: { inline_keyboard: [] } });
        } catch {}
      }
    });
  }

  private async handleEngine(msg: InboundMessage, channel: ChannelAdapter): Promise<void> {
    const access = this.checkAccess(msg);
    if (!access.allowed) return;

    const session = this.sessionManager.resolve({
      chatId: conversationId(msg),
      channelType: msg.channelType,
      defaultEngine: this.config.engine,
    });

    const input = msg.text.trim().toLowerCase();
    if (["claude", "codex", "agy", "grok"].includes(input)) {
      this.sessionManager.setEngine(session.sessionId, input as EngineType);
      await this.sessionManager.flush(conversationId(msg));
      this.triggerBioSync();
      await channel.send({
        chatId: msg.chatId,
        text: `Engine switched to *${input.toUpperCase()}*. Historical context is retained for handover.`,
      });
      return;
    }

    if (channel.sendWithButtons) {
      const cur = session.activeEngine;
      const mark = (engine: EngineType, label: string) => (cur === engine ? `${label} [Active]` : label);
      const buttons: InlineButton[][] = [
        [{ text: mark("claude", "Claude Code"), data: "engine:claude" }],
        [{ text: mark("codex", "OpenAI Codex"), data: "engine:codex" }],
        [{ text: mark("agy", "Google Antigravity"), data: "engine:agy" }],
        [{ text: mark("grok", "xAI Grok"), data: "engine:grok" }],
      ];
      await channel.sendWithButtons(
        msg.chatId,
        `Current engine: *${session.activeEngine.toUpperCase()}*\nSelect CLI Engine to run for this session:`,
        buttons,
      );
    } else {
      await channel.send({
        chatId: msg.chatId,
        text: `Current engine: *${session.activeEngine.toUpperCase()}*\nSwitch engine using: \`/engine claude\`, \`/engine codex\`, \`/engine agy\`, or \`/engine grok\``,
      });
    }
  }

  private async handleModel(msg: InboundMessage, channel: ChannelAdapter): Promise<void> {
    const access = this.checkAccess(msg);
    if (!access.allowed) return;

    const session = this.sessionManager.resolve({
      chatId: conversationId(msg),
      channelType: msg.channelType,
      defaultEngine: this.config.engine,
    });

    const input = msg.text.trim();
    if (input) {
      let resolvedModel = input;
      let matchedModel: ModelInfo | undefined;
      try {
        const caps = await this.engineManager.getCapabilities(session.activeEngine);
        const lowerInput = input.toLowerCase();
        matchedModel = caps.models.find(
          (m) =>
            m.id.toLowerCase() === lowerInput ||
            m.id.toLowerCase().includes(lowerInput) ||
            m.label.toLowerCase().includes(lowerInput),
        );
        if (matchedModel) {
          resolvedModel = matchedModel.id;
        }
      } catch {}

      this.sessionManager.setModel(session.sessionId, resolvedModel);

      let effortAdjustNote = "";
      if (matchedModel?.supportedEfforts && matchedModel.supportedEfforts.length > 0) {
        const currentEffort = session.engineEfforts?.[session.activeEngine] || session.effort;
        const isSupported =
          currentEffort &&
          matchedModel.supportedEfforts.some(
            (e) => e.id.toLowerCase() === currentEffort.toLowerCase(),
          );
        if (!isSupported) {
          const fallbackEffort =
            matchedModel.defaultEffort ||
            matchedModel.supportedEfforts.find((e) => e.isDefault)?.id ||
            matchedModel.supportedEfforts[0].id;
          this.sessionManager.setEffort(session.sessionId, fallbackEffort);
          effortAdjustNote = `\nReasoning effort: \`${fallbackEffort}\``;
        }
      }

      await this.sessionManager.flush(conversationId(msg));
      this.triggerBioSync();
      await channel.send({
        chatId: msg.chatId,
        text: `Model for ${session.activeEngine.toUpperCase()} set to: \`${resolvedModel}\`${effortAdjustNote}`,
      });
      return;
    }

    // Dynamic discovery for active engine
    try {
      const caps = await this.engineManager.getCapabilities(session.activeEngine);
      const activeModelId = session.engineModels?.[session.activeEngine] || session.model;
      const rows: InlineButton[][] = [];
      let currentRow: InlineButton[] = [];

      for (const m of caps.models) {
        const isCurrent =
          (activeModelId && m.id.toLowerCase() === activeModelId.toLowerCase()) ||
          (!activeModelId && m.isDefault);
        const label = isCurrent ? `${m.label} [Active]` : m.label;
        currentRow.push({ text: label, data: `model:${m.id}` });
        if (currentRow.length === 2) {
          rows.push(currentRow);
          currentRow = [];
        }
      }
      if (currentRow.length > 0) rows.push(currentRow);

      if (channel.sendWithButtons && rows.length > 0) {
        await channel.sendWithButtons(
          msg.chatId,
          `Available models for *${session.activeEngine.toUpperCase()}*:\n(Or type \`/model <name>\` for any custom model)`,
          rows,
        );
      } else {
        const listStr = caps.models.map((m) => `• \`${m.id}\` — ${m.label}`).join("\n");
        await channel.send({
          chatId: msg.chatId,
          text: `Available models for *${session.activeEngine.toUpperCase()}*:\n${listStr}\n\nType \`/model <id>\` to select.`,
        });
      }
    } catch (err) {
      await channel.send({
        chatId: msg.chatId,
        text: `Failed to fetch models for ${session.activeEngine}: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  private async handleEffort(msg: InboundMessage, channel: ChannelAdapter): Promise<void> {
    const access = this.checkAccess(msg);
    if (!access.allowed) return;

    const session = this.sessionManager.resolve({
      chatId: conversationId(msg),
      channelType: msg.channelType,
      defaultEngine: this.config.engine,
    });

    const caps = await this.engineManager.getCapabilities(session.activeEngine);
    if (!caps.supportsEffort) {
      await channel.send({
        chatId: msg.chatId,
        text: `Active engine (${session.activeEngine.toUpperCase()}) does not support effort level configuration.`,
      });
      return;
    }

    // Resolve active model for current engine
    const activeModelId = session.engineModels?.[session.activeEngine] || session.model;
    const activeModel =
      caps.models.find(
        (m) =>
          (activeModelId && m.id.toLowerCase() === activeModelId.toLowerCase()) ||
          (activeModelId && m.label.toLowerCase() === activeModelId.toLowerCase()),
      ) ||
      caps.models.find((m) => m.isDefault) ||
      caps.models[0];

    const modelEfforts =
      activeModel?.supportedEfforts && activeModel.supportedEfforts.length > 0
        ? activeModel.supportedEfforts
        : caps.efforts;

    if (activeModel?.supportedEfforts && activeModel.supportedEfforts.length === 0) {
      await channel.send({
        chatId: msg.chatId,
        text: `Model *${activeModel.label}* (${session.activeEngine.toUpperCase()}) does not support reasoning effort configuration.`,
      });
      return;
    }

    const currentEffort =
      session.engineEfforts?.[session.activeEngine] || session.effort || activeModel?.defaultEffort || "";

    const input = msg.text.trim().toLowerCase();
    if (input) {
      const matched = modelEfforts.find(
        (e) => e.id.toLowerCase() === input || e.label.toLowerCase() === input,
      );
      if (modelEfforts.length > 0 && !matched) {
        const validList = modelEfforts.map((e) => `\`${e.id}\``).join(", ");
        await channel.send({
          chatId: msg.chatId,
          text: `Effort level \`${input}\` is not supported by *${activeModel?.label || session.activeEngine.toUpperCase()}*.\nValid options: ${validList}`,
        });
        return;
      }
      const targetEffort = matched ? matched.id : input;
      this.sessionManager.setEffort(session.sessionId, targetEffort);
      await this.sessionManager.flush(conversationId(msg));
      this.triggerBioSync();
      await channel.send({
        chatId: msg.chatId,
        text: `Effort for *${session.activeEngine.toUpperCase()}* (${activeModel?.label || "active model"}) set to: \`${targetEffort}\``,
      });
      return;
    }

    // Layout buttons: up to 3 per row for clean presentation
    const rows: InlineButton[][] = [];
    let currentRow: InlineButton[] = [];

    for (const e of modelEfforts) {
      const isSelected = currentEffort.toLowerCase() === e.id.toLowerCase();
      const label = isSelected ? `${e.label} [Current]` : e.label;
      currentRow.push({ text: label, data: `effort:${e.id}` });
      if (currentRow.length === 3) {
        rows.push(currentRow);
        currentRow = [];
      }
    }
    if (currentRow.length > 0) {
      rows.push(currentRow);
    }

    const modelDisplay = activeModel ? ` (\`${activeModel.label}\`)` : "";
    const promptText = `Select reasoning effort for *${session.activeEngine.toUpperCase()}*${modelDisplay}:`;

    if (channel.sendWithButtons) {
      await channel.sendWithButtons(msg.chatId, promptText, rows);
    } else {
      const options = modelEfforts.map((e) => `\`/effort ${e.id}\``).join(", ");
      await channel.send({
        chatId: msg.chatId,
        text: `${promptText}\n${options}`,
      });
    }
  }

  private async handleStatus(msg: InboundMessage, channel: ChannelAdapter): Promise<void> {
    const access = this.checkAccess(msg);
    if (!access.allowed) return;

    const session = this.sessionManager.resolve({
      chatId: conversationId(msg),
      channelType: msg.channelType,
      defaultEngine: this.config.engine,
    });

    const statusText: string[] = [
      `*PocketAgent Status*`,
      `• Bot: *${this.name}*`,
      `• Active Engine: *${session.activeEngine.toUpperCase()}*`,
      `• Model: \`${session.model || "(default)"}\``,
      `• Effort: \`${session.effort || "(default)"}\``,
      `• Session: #${session.sessionNum} (${session.title || "Untitled"})`,
      `• Context Turns: ${session.turns?.length ?? 0}`,
      `• Workspace: \`${this.engineManager.getWorkspaceDir(session.sessionId, session.activeEngine) || "Shared"}\``,
    ];
    if (session.usage) {
      const u = session.usage;
      const usageParts: string[] = [];
      const context = sessionContextUsage(session, this.engineManager.getContextLimit(session.activeEngine));
      if (context) usageParts.push(formatContextUsage(context));
      if (typeof u.outputTokens === "number" && u.outputTokens > 0) {
        usageParts.push(`Out ${(u.outputTokens / 1000).toFixed(1)}k`);
      }
      if (typeof u.totalCostUsd === "number" && u.totalCostUsd > 0) {
        usageParts.push(`$${u.totalCostUsd.toFixed(2)}`);
      }
      if (usageParts.length > 0) {
        statusText.push(`• Token Usage: ${usageParts.join(" | ")}`);
      }
      if (typeof u.compactions === "number" && u.compactions > 0) {
        const preStr = u.lastCompactionPreTokens ? ` (from ${(u.lastCompactionPreTokens / 1000).toFixed(1)}k)` : "";
        const timeStr = u.lastCompactionAt
          ? ` at ${new Date(u.lastCompactionAt).toLocaleTimeString("en-US", { hour12: false, hour: "2-digit", minute: "2-digit" })}`
          : "";
        statusText.push(`• Compactions: ${u.compactions}${preStr}${timeStr}`);
      }
    }
    const jobs = this.jobManager?.counts(this.botId, msg.chatId);
    if (jobs && jobs.running + jobs.queued > 0) statusText.push(`• Background jobs: ${jobs.running} running, ${jobs.queued} queued (see /jobs)`);

    await channel.send({ chatId: msg.chatId, text: statusText.join("\n") });
  }

  /** Shows what the agent remembers about this chat and across the bot's chats. */
  private async handleMemory(msg: InboundMessage, channel: ChannelAdapter): Promise<void> {
    const access = this.checkAccess(msg);
    if (!access.allowed) return;
    const root = this.engineManager.getMemoryDir();
    if (!root) {
      await channel.send({ chatId: msg.chatId, text: "Long-term memory is turned off (`memory.enabled: false`)." });
      return;
    }
    const snapshot = loadMemorySnapshot(root, {
      botId: this.botId,
      chatId: msg.chatId,
      channelType: msg.channelType,
      isGroup: msg.isGroup,
    });
    const describe = (title: string, store: MemoryStoreSnapshot): string[] => {
      const count = listMemoryFiles(store.dir).length;
      const lines = store.index.text.trim() ? store.index.text.trim().split("\n") : [];
      const shown = lines.slice(0, MEMORY_LINES_SHOWN);
      if (lines.length > shown.length) shown.push(`_… ${lines.length - shown.length} more lines_`);
      return [`*${title}* — ${count} ${count === 1 ? "memory" : "memories"}`, ...(shown.length > 0 ? shown : ["_(empty)_"])];
    };
    const text = [
      "🧠 *Long-term memory* (shared by all engines)",
      "",
      ...describe("This chat", snapshot.chat),
      "",
      ...describe("Bot, all chats", snapshot.bot),
      "",
      "_Ask the agent to remember or forget something._",
      `Files: \`${root}\``,
    ].join("\n");
    await channel.send({ chatId: msg.chatId, text });
  }

  private async handleNew(msg: InboundMessage, channel: ChannelAdapter): Promise<void> {
    const access = this.checkAccess(msg);
    if (!access.allowed) return;

    const arg = msg.text.trim();
    let explicitEngine: EngineType | undefined;
    let title: string | undefined;

    if (arg) {
      const lower = arg.toLowerCase();
      if (["claude", "codex", "agy", "grok"].includes(lower)) {
        explicitEngine = lower as EngineType;
      } else {
        title = arg;
      }
    }

    // Resolve current session to inspect user's current engine, model, and effort preferences
    const currentSession = this.sessionManager.resolve({
      chatId: conversationId(msg),
      channelType: msg.channelType,
      defaultEngine: this.config.engine,
      defaultModel: this.config.model,
      defaultEffort: this.config.effort,
    });

    const targetEngine = explicitEngine ?? currentSession.activeEngine ?? this.config.engine;

    const session = this.sessionManager.createNew(
      conversationId(msg),
      targetEngine,
      undefined,
      undefined,
      title,
      { channelType: msg.channelType, isGroup: msg.isGroup },
    );
    await this.sessionManager.flush(conversationId(msg));

    const titleSuffix = session.title ? ` (${session.title})` : "";
    await channel.send({
      chatId: msg.chatId,
      text: `New session started: Session #${session.sessionNum} [${session.activeEngine.toUpperCase()}]${titleSuffix}`,
    });
  }

  private async handleSessions(msg: InboundMessage, channel: ChannelAdapter): Promise<void> {
    const access = this.checkAccess(msg);
    if (!access.allowed) return;

    const targetIdx = Number(msg.text.trim());
    if (!isNaN(targetIdx) && targetIdx > 0) {
      const switched = this.sessionManager.switchTo(conversationId(msg), targetIdx);
      if (switched) {
        await this.sessionManager.flush(conversationId(msg));
        await channel.send({
          chatId: msg.chatId,
          text: `Switched to Session #${switched.sessionNum} [${switched.activeEngine.toUpperCase()}] (${sessionLabel(switched)})`,
        });
        return;
      }
    }

    if (this.sessionManager.list(conversationId(msg)).length === 0) {
      await channel.send({ chatId: msg.chatId, text: "No sessions found. Send a message to start one." });
      return;
    }

    const all = this.sessionManager.list(conversationId(msg));
    const sessions = all.slice(-SESSIONS_SHOWN);
    const current = all.find((s) => s.isActive);
    if (current && !sessions.includes(current)) sessions.unshift(current);
    const lines = sessions.map((s) => {
      const activeMark = s.isActive ? "👉 " : "   ";
      return `${activeMark}#${s.sessionNum} [${s.activeEngine.toUpperCase()}] ${sessionLabel(s)}`;
    });

    if (sessions.length < all.length) {
      lines.push(`… ${all.length - sessions.length} older ones; switch with \`/sessions <number>\``);
    }

    const buttons: InlineButton[][] = [];
    let row: InlineButton[] = [];
    for (const s of sessions) {
      row.push({ text: `#${s.sessionNum} ${s.activeEngine.toUpperCase()}`, data: `sw:${s.sessionNum}` });
      if (row.length === 3) {
        buttons.push(row);
        row = [];
      }
    }
    if (row.length > 0) buttons.push(row);

    if (channel.sendWithButtons) {
      await channel.sendWithButtons(msg.chatId, `Sessions:\n${lines.join("\n")}`, buttons);
    } else {
      await channel.send({ chatId: msg.chatId, text: `Sessions:\n${lines.join("\n")}\n\nUse \`/sessions <num>\` to switch.` });
    }
  }

  private async handleTitle(msg: InboundMessage, channel: ChannelAdapter): Promise<void> {
    const access = this.checkAccess(msg);
    if (!access.allowed) return;

    const session = this.sessionManager.resolve({
      chatId: conversationId(msg),
      channelType: msg.channelType,
      defaultEngine: this.config.engine,
    });

    const title = msg.text.trim();
    if (title) {
      this.sessionManager.update(session.sessionId, { title: title.slice(0, 80), autoTitle: undefined });
      await this.sessionManager.flush(conversationId(msg));
      await channel.send({
        chatId: msg.chatId,
        text: `Session #${session.sessionNum} title set to: "${title.slice(0, 80)}"`,
      });
    } else {
      await channel.send({
        chatId: msg.chatId,
        text: session.title
          ? `Current session #${session.sessionNum} title: "${session.title}"\nUse \`/title <name>\` to rename.`
          : `Session #${session.sessionNum} has no title set. Use \`/title <name>\` to set one.`,
      });
    }
  }

  private async handleStop(msg: InboundMessage, channel: ChannelAdapter): Promise<void> {
    const access = this.checkAccess(msg);
    if (!access.allowed) return;
    await this.stopTurn(msg, channel);
  }

  private async stopTurn(where: { chatId: string; threadId?: string }, channel: ChannelAdapter): Promise<void> {
    const { chatId } = where;
    const conversation = conversationId(where);
    // The running turn, which is not in the active session or engine if the user switched either meanwhile
    const turn = this.turnSenders.get(conversation);
    const active = this.sessionManager.getActiveSession(conversation);
    const target = turn ?? (active && { sessionId: active.sessionId, engine: active.activeEngine });
    let sent = target ? this.engineManager.sendControl(target.sessionId, target.engine, { subtype: "interrupt" }) : false;
    for (const [sideId, run] of this.sideRuns) {
      if (conversationId(run) !== conversation || !run.engine) continue;
      if (this.engineManager.sendControl(sideId, run.engine, { subtype: "interrupt" })) sent = true;
    }
    const jobs = this.jobManager?.counts(this.botId, chatId);
    const hint = jobs && jobs.running + jobs.queued > 0 ? "\nBackground jobs keep running; stop them from /jobs." : "";
    await channel.send({
      chatId,
      text: (sent ? "Task interrupted." : "No active running task to stop.") + hint,
    });
  }

  private async handleBtw(msg: InboundMessage, channel: ChannelAdapter): Promise<void> {
    const access = this.checkAccess(msg);
    if (!access.allowed) return;

    const question = msg.text.trim();
    if (!question) {
      await channel.send({ chatId: msg.chatId, text: "Usage: `/btw <question>`" });
      return;
    }

    const chatSession = this.sessionManager.resolve({
      chatId: conversationId(msg),
      channelType: msg.channelType,
      defaultEngine: this.config.engine,
    });
    // A session's engine process handles one turn at a time; while a turn runs, answer from a side process
    // that gets the recent conversation as context instead of interleaving with the running turn
    const busy = this.busyChats.has(conversationId(msg)) || this.engineManager.isBusy(chatSession.sessionId, chatSession.activeEngine);
    const session = busy ? this.forkSession(chatSession, `btw-${randomBytes(4).toString("hex")}`) : chatSession;
    if (session !== chatSession) {
      this.sideRuns.set(session.sessionId, { chatId: msg.chatId, threadId: msg.threadId, channelType: msg.channelType, engine: session.activeEngine });
    }

    const run = async () => {
      const tracker = this.track(channel, msg.chatId, msg.messageId);
      tracker.start();
      try {
        const response = await this.collectResponse(session, `[Quick Side Question - Do not modify workspace files]\n${question}`, tracker);
        if (response.isError && (response.errorMessage || !response.text)) {
          throw new Error(response.errorMessage || `${session.activeEngine} engine failed without an error message`);
        }
        const { text, buttons } = extractButtons(response.text);
        await tracker.finish(text || "(No response)", buttons);
      } catch (err) {
        await tracker.discard();
        await channel.send({ chatId: msg.chatId, text: `Error: ${err instanceof Error ? err.message : String(err)}` });
      } finally {
        if (session !== chatSession) {
          this.sideRuns.delete(session.sessionId);
          this.engineManager.release(session.sessionId, session.activeEngine);
        }
      }
    };
    // In the chat's own session the question is a turn like any other: messages sent meanwhile wait for it
    if (session === chatSession) await this.enqueueTurn(conversationId(msg), run);
    else await run();
  }

  /** A one-off copy of a chat session to work beside it: same engine settings and workspace, recent turns as context. */
  private forkSession(parent: Session, sessionId: string): Session {
    const engine = parent.activeEngine;
    const model = parent.engineModels?.[engine] ?? parent.model;
    const effort = parent.engineEfforts?.[engine] ?? parent.effort;
    return {
      sessionId,
      chatId: parent.chatId,
      threadId: parent.threadId,
      channelType: parent.channelType,
      activeEngine: engine,
      model,
      effort,
      engineModels: model ? { [engine]: model } : {},
      engineEfforts: effort ? { [engine]: effort } : {},
      createdAt: Date.now(),
      lastActiveAt: Date.now(),
      title: parent.title,
      isActive: false,
      sessionNum: 0,
      isGroup: parent.isGroup,
      turns: parent.turns.map((t) => ({ ...t })),
      workspaceId: parent.workspaceId ?? parent.sessionId,
    };
  }

  private async handleCron(msg: InboundMessage, channel: ChannelAdapter): Promise<void> {
    const access = this.checkAccess(msg);
    if (!access.allowed) return;
    if (!this.scheduler) {
      await channel.send({ chatId: msg.chatId, text: "Scheduled tasks are not available." });
      return;
    }

    const input = msg.text.trim();
    const sub = input.split(/\s+/)[0]?.toLowerCase() ?? "";
    const arg = input.slice(sub.length).trim();

    if (sub === "" || sub === "list") {
      await this.sendCronList(msg.chatId, channel);
      return;
    }

    const usage = [
      "Usage:",
      "• `/cron` — list scheduled tasks in this chat",
      "• `/cron add <cron expr | YYYY-MM-DD HH:MM> | <prompt>`",
      "• `/cron run|pause|resume|rm <number>`",
      "",
      "_Tip: you can also just ask in plain words, e.g. \"every day at 8am send me an AI news digest\"._",
    ].join("\n");

    const actions: Record<string, string> = { run: "run", pause: "pause", resume: "resume", rm: "delete", del: "delete", delete: "delete" };
    if (sub !== "add" && !actions[sub]) {
      await channel.send({ chatId: msg.chatId, text: usage });
      return;
    }

    if (!this.canManageCron(msg.senderId, msg.chatId, msg.isGroup)) {
      await channel.send({ chatId: msg.chatId, text: "Only authorized users can manage scheduled tasks in this chat." });
      return;
    }

    if (sub === "add") {
      await this.handleCronAdd(msg, channel, arg, usage);
      return;
    }

    const jobs = this.scheduler.list({ botId: this.botId, chatId: msg.chatId });
    const idx = Number(arg);
    const job = Number.isInteger(idx) && idx >= 1 ? jobs[idx - 1] : jobs.find((j) => j.id === arg);
    if (!job) {
      await channel.send({ chatId: msg.chatId, text: arg ? `No scheduled task "${arg}" in this chat. Use \`/cron\` to list them.` : usage });
      return;
    }
    await channel.send({ chatId: msg.chatId, text: this.applyCronAction(job, actions[sub]) });
  }

  private async handleCronAdd(msg: InboundMessage, channel: ChannelAdapter, arg: string, usage: string): Promise<void> {
    const sep = arg.indexOf("|");
    const spec = sep >= 0 ? arg.slice(0, sep).trim() : "";
    const prompt = sep >= 0 ? arg.slice(sep + 1).trim() : "";
    if (!spec || !prompt) {
      await channel.send({ chatId: msg.chatId, text: usage });
      return;
    }

    const tz = this.scheduler!.timezone();
    const parsed = parseScheduleInput(/^\d{4}-\d{2}-\d{2}/.test(spec) ? { at: spec } : { cron: spec }, tz);
    if (!parsed.schedule) {
      await channel.send({ chatId: msg.chatId, text: `Could not create task: ${parsed.error}` });
      return;
    }

    const res = this.scheduler!.create({
      botId: this.botId,
      chatId: msg.chatId,
      threadId: msg.threadId,
      channelType: msg.channelType,
      isGroup: msg.isGroup,
      prompt,
      schedule: parsed.schedule,
      createdBy: { senderId: msg.senderId, senderName: msg.senderName, via: "command" },
    });
    if (!res.job) {
      await channel.send({ chatId: msg.chatId, text: `Could not create task: ${res.error}` });
      return;
    }
    const next = res.job.state.nextRunAt;
    const jobTz = scheduleTimezone(res.job.schedule, tz);
    await channel.send({
      chatId: msg.chatId,
      text: `Scheduled task created: *${res.job.name}*\n${describeSchedule(res.job.schedule, tz)}${next ? `\nNext run: ${formatTime(next, jobTz)}` : ""}`,
    });
  }

  private applyCronAction(job: CronJob, action: string): string {
    const scheduler = this.scheduler!;
    switch (action) {
      case "run": {
        const res = scheduler.runNow(job.id);
        return res.ok ? `Running "${job.name}" now, the result will be posted here.` : `Could not run "${job.name}": ${res.error}`;
      }
      case "pause":
        scheduler.update(job.id, { enabled: false });
        return `Paused "${job.name}".`;
      case "resume": {
        const res = scheduler.update(job.id, { enabled: true });
        const next = res.job?.state.nextRunAt;
        const tz = scheduleTimezone(job.schedule, scheduler.timezone());
        return res.job ? `Resumed "${job.name}".${next ? ` Next run: ${formatTime(next, tz)}` : ""}` : `Could not resume: ${res.error}`;
      }
      case "delete":
        scheduler.remove(job.id);
        return `Deleted "${job.name}".`;
      default:
        return "Unknown action.";
    }
  }

  private async sendCronList(chatId: string, channel: ChannelAdapter): Promise<void> {
    const scheduler = this.scheduler!;
    const jobs = scheduler.list({ botId: this.botId, chatId });
    if (jobs.length === 0) {
      await channel.send({
        chatId,
        text: "No scheduled tasks in this chat.\nAsk in plain words (e.g. \"every weekday at 9am send me an AI news digest\") or use `/cron add`.",
      });
      return;
    }

    const defaultTz = scheduler.timezone();
    const lines: string[] = [`*Scheduled tasks* (${jobs.length})`, ""];
    const buttons: InlineButton[][] = [];
    jobs.forEach((job, i) => {
      const n = i + 1;
      const tz = scheduleTimezone(job.schedule, defaultTz);
      const flag = scheduler.isRunning(job.id) ? " [running]" : job.enabled ? "" : " [paused]";
      lines.push(`*${n}. ${job.name}*${flag}`);
      lines.push(describeSchedule(job.schedule, defaultTz));
      const details: string[] = [];
      if (job.enabled && job.state.nextRunAt) details.push(`Next: ${formatTime(job.state.nextRunAt, tz)}`);
      if (job.state.lastRunAt) {
        details.push(`Last: ${CRON_STATUS_LABELS[job.state.lastStatus ?? ""] ?? job.state.lastStatus} ${formatTime(job.state.lastRunAt, tz)}`);
      }
      if (details.length > 0) lines.push(details.join(" · "));
      if (!job.enabled && job.state.pausedReason) lines.push(`Paused: ${job.state.pausedReason}`);
      lines.push("");

      buttons.push([
        { text: `Run #${n}`, data: `cron:run:${job.id}` },
        job.enabled
          ? { text: `Pause #${n}`, data: `cron:pause:${job.id}` }
          : { text: `Resume #${n}`, data: `cron:resume:${job.id}` },
      ]);
    });
    lines.push("Delete with `/cron rm <number>`.");

    const text = lines.join("\n");
    if (channel.sendWithButtons) {
      await channel.sendWithButtons(chatId, text, buttons);
    } else {
      await channel.send({ chatId, text: `${text}\nRun or pause with \`/cron run|pause|resume <number>\`.` });
    }
  }

  /** Executes one run of a scheduled task in its own session and posts the result to the task's chat. */
  async runScheduledTask(job: CronJob, run: CronRunContext): Promise<CronExecutionResult> {
    const channel: ChannelAdapter | undefined = job.channelType === "discord" ? this.discord : this.telegram;
    const execute = () => this.executeScheduledTask(job, run, channel);
    return channel?.inThread ? channel.inThread(job.chatId, job.threadId, execute) : execute();
  }

  private async executeScheduledTask(job: CronJob, run: CronRunContext, channel?: ChannelAdapter): Promise<CronExecutionResult> {
    if (!channel) {
      const reason = `Bot "${this.name}" has no ${job.channelType} connection`;
      return { status: "error", error: reason, pauseReason: reason };
    }
    if (job.createdBy.senderId && !this.canManageCron(job.createdBy.senderId, job.chatId, job.isGroup)) {
      const reason = "The task's creator is no longer authorized in this chat";
      return { status: "error", error: reason, pauseReason: reason };
    }

    const session = this.buildCronSession(job);
    const prompt = buildCronPrompt(job, run, this.scheduler?.timezone() ?? "UTC");
    const sideRun = { chatId: job.chatId, threadId: job.threadId, channelType: job.channelType };
    this.sideRuns.set(session.sessionId, sideRun);

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      this.log.warn({ jobId: job.id, timeoutMs: run.timeoutMs }, "Scheduled task timed out, terminating engine");
      this.engineManager.release(session.sessionId, session.activeEngine);
    }, run.timeoutMs);

    let response: TurnResponse;
    try {
      response = await this.collectResponse(session, prompt);
    } catch (err) {
      response = { text: "", finalText: "", isError: true, errorMessage: err instanceof Error ? err.message : String(err) };
    } finally {
      clearTimeout(timer);
      if (this.sideRuns.get(session.sessionId) === sideRun) this.sideRuns.delete(session.sessionId);
      // Every run starts from a clean context; only the workspace directory carries over
      this.engineManager.release(session.sessionId, session.activeEngine);
    }

    // A heading one level above the report's ### sections, so consecutive task messages are easy to tell apart
    // on Discord, which groups messages from the same bot; Telegram renders it as a bold line.
    const header = `## ${job.name}`;
    const deliver = (text: string) => this.track(channel, job.chatId).finish(`${header}\n\n${text}`);
    // Only the final answer is posted; narration between tool calls ("Running the query...") is dropped
    const output = extractButtons(response.finalText.trim() ? response.finalText : response.text).text.trim();

    if (timedOut) {
      const error = `Timed out after ${Math.round(run.timeoutMs / 60000)} min`;
      await deliver(output ? `${output}\n\n_(${error}, output may be incomplete)_` : error);
      return { status: "timeout", error, output };
    }
    if (response.isError) {
      // If valid output was generated and no fatal error was reported, treat as successful
      // despite any intermediate engine warnings or retried steps
      if (output && !response.errorMessage) {
        if (isSilentOutput(output)) {
          return { status: "silent", output };
        }
        await deliver(output);
        return { status: "ok", output };
      }

      const error = response.errorMessage || "Engine reported an error";
      await deliver(output ? `${output}\n\n_(Run failed: ${error})_` : `Run failed: ${error}`);
      return { status: "error", error, output };
    }
    if (isSilentOutput(output)) {
      return { status: "silent", output };
    }
    await deliver(output || "(Task completed with no output)");
    return { status: "ok", output };
  }

  async notifyChat(chatId: string, channelType: string, text: string, threadId?: string): Promise<void> {
    const channel: ChannelAdapter | undefined = channelType === "discord" ? this.discord : this.telegram;
    const send = () => channel?.send({ chatId, text });
    await (channel?.inThread ? channel.inThread(chatId, threadId, send) : send());
  }

  private async handleJobs(msg: InboundMessage, channel: ChannelAdapter): Promise<void> {
    const access = this.checkAccess(msg);
    if (!access.allowed) return;
    const manager = this.jobManager;
    if (!manager) {
      await channel.send({ chatId: msg.chatId, text: "Background jobs are not available." });
      return;
    }

    const input = msg.text.trim();
    const sub = input.split(/\s+/)[0]?.toLowerCase() ?? "";
    const arg = input.slice(sub.length).trim().replace(/^#/, "");
    if (sub === "" || sub === "list") {
      await this.sendJobList(msg.chatId, channel);
      return;
    }

    const actions: Record<string, "stop" | "log"> = { stop: "stop", cancel: "stop", kill: "stop", log: "log", logs: "log" };
    const action = actions[sub];
    if (!action || !arg) {
      await channel.send({
        chatId: msg.chatId,
        text: [
          "Usage:",
          "• `/jobs` — background jobs in this chat",
          "• `/jobs log <number>` — latest output of a job",
          "• `/jobs stop <number>` — stop a running or queued job",
          "",
          "_Background jobs are long commands (big downloads, training runs, ...) the agent hands off so the chat stays free; it continues when they finish._",
        ].join("\n"),
      });
      return;
    }
    const seq = Number(arg);
    const job = Number.isInteger(seq) ? manager.findBySeq(this.botId, msg.chatId, seq) : undefined;
    if (!job) {
      await channel.send({ chatId: msg.chatId, text: `No background job #${arg} in this chat. Use /jobs to list them.` });
      return;
    }
    if (action === "log") await this.postJobLog(job, channel);
    else await channel.send({ chatId: msg.chatId, text: this.stopJob(job, msg.senderId, msg.senderName) });
  }

  private async sendJobList(chatId: string, channel: ChannelAdapter): Promise<void> {
    const manager = this.jobManager!;
    const jobs = manager.list({ botId: this.botId, chatId });
    if (jobs.length === 0) {
      await channel.send({
        chatId,
        text: "No background jobs in this chat.\nWhen a command will run for a long time (a big download, a training run), the agent hands it off as a background job so the chat stays free, and continues once it finishes.",
      });
      return;
    }

    const active = jobs.filter(isJobActive);
    const recent = jobs.filter((j) => !isJobActive(j)).slice(-5).reverse();
    const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
    const lines: string[] = ["*Background jobs*", ""];
    for (const job of active) {
      const who = job.requester.senderName ? ` · ${job.requester.senderName}` : "";
      const state = job.status === "running" ? `running ${formatDuration(jobDuration(job) ?? 0)}` : "queued";
      lines.push(`*#${job.seq} ${job.title}* [${state}]${who}`);
      lines.push(`\`${clip(job.command.replace(/\s+/g, " "), 80)}\``);
      const last = job.status === "running" ? manager.lastLine(job.id) : undefined;
      if (last) lines.push(`Now: ${clip(last, 120)}`);
    }
    if (active.length === 0) lines.push("Nothing running right now.");
    if (recent.length > 0) {
      lines.push("", "*Recent*");
      for (const job of recent) {
        const took = jobDuration(job);
        lines.push(`#${job.seq} ${job.title} — ${describeJobOutcome(job)}${took !== undefined ? ` in ${formatDuration(took)}` : ""}`);
      }
    }

    // At most five rows, which is all Discord allows
    const buttons: InlineButton[][] = [];
    const stops = active.map((j) => ({ text: `Stop #${j.seq}`, data: `job:stop:${j.id}` }));
    const logs = [...active, ...recent].slice(0, 9).map((j) => ({ text: `Log #${j.seq}`, data: `job:log:${j.id}` }));
    for (const row of [stops, logs]) {
      for (let i = 0; i < row.length; i += 3) buttons.push(row.slice(i, i + 3));
    }

    const text = lines.join("\n");
    if (channel.sendWithButtons) {
      await channel.sendWithButtons(chatId, text, buttons.slice(0, 5));
    } else {
      await channel.send({ chatId, text: `${text}\n\nUse \`/jobs log|stop <number>\`.` });
    }
  }

  /** The requester may stop their own job; in groups, trusted users may stop anyone's. */
  private stopJob(job: BackgroundJob, senderId: string, senderName: string): string {
    const isRequester = Boolean(job.requester.senderId) && senderId === job.requester.senderId;
    if (!isRequester && !this.canManageCron(senderId, job.chatId, job.isGroup)) {
      return `Only ${job.requester.senderName ?? "the requester"} or an authorized user can stop job #${job.seq}.`;
    }
    const res = this.jobManager!.cancel(job.id, senderName);
    if (!res.ok) return `Could not stop job #${job.seq}: ${res.error}`;
    return job.status === "running" ? `Stopping job #${job.seq}: ${job.title}` : `Stopped job #${job.seq}: ${job.title}`;
  }

  private async postJobLog(job: BackgroundJob, channel: ChannelAdapter): Promise<void> {
    const tail = this.jobManager!.readLog(job.id, 30, 3000).replace(/```/g, "'''") || "(no output yet)";
    const state = isJobActive(job) ? job.status : describeJobOutcome(job);
    const md = `**Job #${job.seq} ${job.title}** (${state})\n\`\`\`\n${tail}\n\`\`\``;
    if (channel.type === "telegram") {
      const html = markdownToTelegramHtml(md);
      await channel.send({ chatId: job.chatId, text: html, parseMode: "HTML", plainFallback: stripHtml(html) });
    } else {
      await channel.send({ chatId: job.chatId, text: md });
    }
  }

  /**
   * The callback for a finished job: queues a turn in the conversation that started it, telling the agent how
   * the command ended so it can continue. The reply answers the original message and mentions the requester.
   */
  async handleJobFinished(job: BackgroundJob): Promise<JobCallbackState> {
    // Whoever stopped it already saw the confirmation
    if (job.status === "cancelled") return "skipped";
    const channel: ChannelAdapter | undefined = job.channelType === "discord" ? this.discord : this.telegram;
    if (!channel) return "failed";

    let state: JobCallbackState = "done";
    const run = () => this.runJobCallback(job, channel);
    await this.enqueueTurn(conversationId(job), async () => {
      try {
        await (channel.inThread ? channel.inThread(job.chatId, job.threadId, run) : run());
      } catch (err) {
        state = "failed";
        this.log.error({ error: err, jobId: job.id }, "Background job follow-up failed");
      }
    });
    return state;
  }

  private async runJobCallback(job: BackgroundJob, channel: ChannelAdapter): Promise<void> {
    const manager = this.jobManager!;
    // Continue the session that started the job, even if the chat has switched to another one since
    const session =
      (job.sessionId ? this.sessionManager.findSession(job.sessionId) : undefined) ??
      this.sessionManager.resolve({
        chatId: conversationId(job),
        channelType: job.channelType,
        isGroup: job.isGroup,
        defaultEngine: this.config.engine,
        defaultModel: this.config.model,
        defaultEffort: this.config.effort,
      });
    const prompt = buildJobCallbackPrompt(job, manager.readLog(job.id, 40, 4000), manager.logPath(job.id));
    const outcome = `Background job #${job.seq} "${job.title}" ${describeJobOutcome(job)}`;
    this.sessionManager.addTurn(session.sessionId, { role: "system", text: `[${outcome}]` });

    const engine = session.activeEngine;
    // The follow-up acts for the requester, e.g. if it starts the next job of a pipeline
    const tracker = this.track(channel, job.chatId, job.originMessageId);
    this.turnSenders.set(conversationId(job), {
      senderId: job.requester.senderId ?? "",
      senderName: job.requester.senderName ?? "",
      messageId: job.originMessageId ?? "",
      threadId: job.threadId,
      sessionId: session.sessionId,
      engine,
      jobsStarted: 0,
      messageIds: new Set(job.originMessageId ? [job.originMessageId] : []),
      tracker,
    });
    tracker.start();
    try {
      const interim = this.config.interimText !== "final";
      const response = await this.collectResponse(session, prompt, tracker, { interim });
      const fallback = `${outcome}.${response.errorMessage ? `\n(Follow-up failed: ${response.errorMessage})` : ""}`;
      const fullText = extractButtons(response.text).text;
      this.sessionManager.addTurn(session.sessionId, { role: "assistant", text: fullText || fallback, engine });
      session.lastEngine = engine;
      await this.sessionManager.flush(conversationId(session));
      if (isSilentTurn(response)) {
        await tracker.discard();
        return;
      }
      // As in chat turns, text before tool calls was already posted
      const { text, buttons } = extractButtons(interim ? response.finalText : response.text);
      if (!text.trim() && tracker.hasInterim()) {
        await tracker.finishWithInterim();
        return;
      }
      const reply = text || fallback;
      const mention =
        job.isGroup && job.requester.senderId ? { id: job.requester.senderId, name: job.requester.senderName || "requester" } : undefined;
      await tracker.finish(reply, buttons, { mention, footer: this.contextFooter(session) });
    } catch (err) {
      await tracker.discard();
      throw err;
    } finally {
      this.turnSenders.delete(conversationId(job));
      this.releaseSteered(session.sessionId);
    }
  }

  private track(channel: ChannelAdapter, chatId: string, replyTo?: string): ProgressTracker {
    return new ProgressTracker(channel, chatId, replyTo, { stream: this.config.streamText, rich: this.config.richMessages });
  }

  /**
   * Runs a memory review or consolidation in a session of its own (see memory/auto.ts) and returns its reply.
   * Nothing is posted: the session is not registered as a side run, so it cannot send messages either.
   */
  private async runMemorySide(
    run: { chatId: string; channelType: string; isGroup: boolean; purpose: SidePurpose; prompt: string; timeoutMs: number },
    settings: MemoryConfig,
  ): Promise<string> {
    const engine = settings.auto.engine ?? this.config.engine;
    const useBotDefaults = engine === this.config.engine;
    const model = settings.auto.model ?? (useBotDefaults ? this.config.model : undefined);
    const effort = settings.auto.effort ?? (useBotDefaults ? this.config.effort : undefined);
    const session: Session = {
      // Engines are shared by all bots, and several of them may look after the same chat
      sessionId: `memory-${this.botId}-${run.chatId}`,
      chatId: run.chatId,
      channelType: run.channelType,
      activeEngine: engine,
      model,
      effort,
      engineModels: model ? { [engine]: model } : {},
      engineEfforts: effort ? { [engine]: effort } : {},
      createdAt: Date.now(),
      lastActiveAt: Date.now(),
      title: `Memory ${run.purpose}`,
      isActive: false,
      sessionNum: 0,
      isGroup: run.isGroup,
      turns: [],
    };

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      this.engineManager.release(session.sessionId, session.activeEngine);
    }, run.timeoutMs);
    try {
      const response = await this.collectResponse(session, run.prompt);
      if (timedOut) throw new Error(`memory ${run.purpose} timed out after ${Math.round(run.timeoutMs / 1000)} s`);
      if (response.isError && response.errorMessage) throw new Error(response.errorMessage);
      return response.finalText.trim() ? response.finalText : response.text;
    } finally {
      clearTimeout(timer);
      // Every run starts from a clean context
      this.engineManager.release(session.sessionId, session.activeEngine);
    }
  }

  private buildCronSession(job: CronJob): Session {
    const engine = job.engine ?? this.config.engine;
    // The bot's model/effort defaults belong to its default engine
    const useBotDefaults = engine === this.config.engine;
    const model = job.model ?? (useBotDefaults ? this.config.model : undefined);
    const effort = job.effort ?? (useBotDefaults ? this.config.effort : undefined);
    return {
      sessionId: cronSessionId(job.id),
      chatId: job.chatId,
      threadId: job.threadId,
      channelType: job.channelType,
      activeEngine: engine,
      model,
      effort,
      engineModels: model ? { [engine]: model } : {},
      engineEfforts: effort ? { [engine]: effort } : {},
      createdAt: job.createdAt,
      lastActiveAt: Date.now(),
      title: job.name,
      isActive: false,
      sessionNum: 0,
      isGroup: job.isGroup,
      turns: [],
    };
  }

  /**
   * Runs one engine turn and collects its text: separate blocks joined by a blank line, streamed pieces of one
   * block as they come. With `interim`, text the agent writes before a tool call is posted to the chat right
   * away (see ProgressTracker.postInterim) and `finalText` keeps only what follows the last tool call.
   */
  private async collectResponse(
    session: Session,
    promptText: string,
    tracker?: ProgressTracker,
    opts: { interim?: boolean } = {},
  ): Promise<TurnResponse> {
    let text = "";
    let finalText = "";
    let isError = false;
    let errorMessage: string | undefined;
    // Text after a tool call is a new block even if the engine did not say so
    let afterTool = false;
    // Text the reader has seen being written, which an interrupted engine never reports as finished
    let preview = "";
    for await (const event of this.engineManager.sendMessage(
      session,
      promptText,
      this.botId,
      // Like the bot's model and effort, its extra arguments are meant for its own engine's CLI
      session.activeEngine === this.config.engine ? this.config.extraArgs : [],
      this.botIdentity(session.channelType),
    )) {
      if (event.type === "thinking_started") {
        tracker?.thinking();
      } else if (event.type === "tool_started") {
        if (opts.interim && tracker) {
          const interim = interimBody(finalText);
          if (interim) tracker.postInterim(interim);
          tracker.clearLive();
        }
        tracker?.toolStart(event.name, event.detail);
        finalText = "";
        preview = "";
        afterTool = true;
      } else if (event.type === "preview") {
        preview = event.text;
        tracker?.previewText(event.text);
      } else if (event.type === "text") {
        preview = "";
        const newBlock = Boolean(event.newBlock) || afterTool;
        afterTool = false;
        tracker?.appendText(event.text, newBlock);
        text = appendText(text, event.text, newBlock);
        finalText = appendText(finalText, event.text, newBlock);
      } else if (event.type === "result") {
        if (event.result === INTERRUPTED && preview.trim()) {
          text = appendText(text, preview, true);
          finalText = appendText(finalText, preview, true);
        }
        const hadPriorText = Boolean(text);
        if (event.result && !text) {
          text = event.result;
          finalText = event.result;
        }
        if (event.isError) {
          isError = true;
          if (!errorMessage && !hadPriorText && event.result) {
            errorMessage = event.result;
          }
        }
      } else if (event.type === "error") {
        isError = true;
        errorMessage = event.message;
      }
    }
    if (!text && tracker?.getBuffer()) {
      text = tracker.getBuffer();
    }
    return { text, finalText, isError, errorMessage };
  }

  private async handleHelp(msg: InboundMessage, channel: ChannelAdapter): Promise<void> {
    const helpText = [
      `🎒 *PocketAgent — 4-in-1 AI Gateway*`,
      ``,
      `*Commands:*`,
      `• \`/engine [claude|codex|agy|grok]\` — Switch CLI engine with seamless context handover`,
      `• \`/model [name]\` — Dynamically choose or view models supported by current engine`,
      `• \`/effort [low|med|high]\` — Configure reasoning effort depth`,
      `• \`/status\` — View current session, engine, model & status`,
      `• \`/new\` — Start a fresh session`,
      `• \`/sessions [num]\` — List and switch sessions`,
      `• \`/title [name]\` — Rename the session (it names itself otherwise)`,
      `• \`/btw <question>\` — Ask side question in parallel`,
      `• \`/queue <message>\` — Run a message after the current task instead of adding it to the task`,
      `• \`/stop\` — Interrupt current task`,
      `• \`/cron\` — List and manage scheduled tasks (or just ask: "every day at 8am ...")`,
      `• \`/jobs\` — Background jobs (long commands running outside the chat): progress, logs, stop`,
      `• \`/memory\` — What the agent remembers across sessions and engines`,
      `• \`/help\` — Show this help message`,
      ``,
      `_Tip: Simply send any message, photo, or file to start coding! On Telegram, every topic is a session of its own, and they work in parallel._`,
    ].join("\n");

    await channel.send({ chatId: msg.chatId, text: helpText });
  }

  private async handleMessage(msg: InboundMessage, channel: ChannelAdapter, opts: { queue?: boolean } = {}): Promise<void> {
    const access = this.checkAccess(msg);
    if (!access.allowed) {
      if (access.reason === "needs_pairing" || access.reason === "needs_group_pairing") {
        const req = this.pairingManager.challenge(msg.senderId, msg.senderName, msg.channelType, msg.chatId);
        await channel.send({
          chatId: msg.chatId,
          text: `🔒 Access restricted. Your pairing code is:\n\n*${req.code}*\n\nApprove via terminal:\n\`pa pairing approve ${req.code}\``,
        });
      }
      return;
    }

    const hasAttachments = (msg.attachments && msg.attachments.length > 0) || (msg.replyAttachments && msg.replyAttachments.length > 0);
    if (!msg.text.trim()) {
      if (hasAttachments) {
        const firstType = msg.attachments?.[0]?.type ?? msg.replyAttachments?.[0]?.type;
        if (firstType === "photo") {
          msg.text = "Please inspect the attached image.";
        } else if (firstType === "video") {
          msg.text = "Please describe what happens in the attached video.";
        } else if (firstType === "voice") {
          msg.text = "Please listen to the attached voice message and respond.";
        } else if (firstType === "audio") {
          msg.text = "Please listen to the attached audio file and respond.";
        } else {
          msg.text = "Please inspect the attached file.";
        }
      } else {
        if (msg.channelType === "discord") {
          await channel.send({
            chatId: msg.chatId,
            text: `👋 Hi! I received your message, but I cannot read the message content.\n\n⚠️ **Please enable \`MESSAGE CONTENT INTENT\`** in [Discord Developer Portal](https://discord.com/developers/applications) under **Bot -> Privileged Gateway Intents**, then run \`pa restart\`.`,
          });
        }
        return;
      }
    }

    if (!opts.queue && (await this.trySteer(msg, channel))) return;
    if (this.busyChats.has(conversationId(msg))) {
      void channel.setReaction?.(msg.chatId, msg.messageId, REACTION_QUEUED);
    }
    await this.enqueueTurn(conversationId(msg), () => this.processTurn(msg, channel));
  }

  /**
   * Adds a message to the turn running in its chat, when the engine can take it mid-turn and the message is
   * about that turn (see decideFollowUp). It waits in the steer mailbox until a hook of the CLI picks it up.
   */
  private async trySteer(msg: InboundMessage, channel: ChannelAdapter): Promise<boolean> {
    if (!this.steerMailbox || this.config.followUp === "queue") return false;
    const turn = this.turnSenders.get(conversationId(msg));
    if (!turn || !this.busyChats.has(conversationId(msg))) return false;
    const session = this.sessionManager.findSession(turn.sessionId);
    if (!session || !this.engineManager.supportsSteer(turn.engine)) return false;

    const turnMessageIds = new Set(turn.messageIds);
    const progressId = turn.tracker?.getMessageId();
    if (progressId) turnMessageIds.add(progressId);
    for (const id of turn.tracker?.getInterimMessageIds() ?? []) turnMessageIds.add(id);
    const decision = decideFollowUp({
      senderId: msg.senderId,
      replyToMessageId: msg.replyToMessageId,
      turnSenderId: turn.senderId,
      turnMessageIds,
    });
    if (decision !== "steer") return false;

    // A reply to the progress message quotes the spinner, which says nothing to the agent
    const relayed = msg.replyToMessageId && msg.replyToMessageId === progressId
      ? { ...msg, replyText: undefined, replySenderName: undefined, replyAttachments: undefined }
      : msg;
    const text = await this.formatMessage(relayed);
    // The turn may have ended while attachments downloaded; then the message gets a turn of its own
    if (this.turnSenders.get(conversationId(msg)) !== turn || !this.engineManager.isBusy(turn.sessionId, turn.engine)) {
      return false;
    }

    turn.messageIds.add(msg.messageId);
    void channel.setReaction?.(msg.chatId, msg.messageId, REACTION_STEER_PENDING);
    const onDelivered = () => {
      this.sessionManager.addTurn(turn.sessionId, { role: "user", text: historyTextOf(relayed), author: msg.senderName });
      let steered = this.steeredIds.get(turn.sessionId);
      if (!steered) this.steeredIds.set(turn.sessionId, (steered = new Set()));
      steered.add(msg.messageId);
      void channel.setReaction?.(msg.chatId, msg.messageId, REACTION_STEER_DELIVERED);
    };
    const direct = this.engineManager.steer(turn.sessionId, turn.engine, formatSteerText([{ text, messageId: msg.messageId, senderId: msg.senderId }]));
    if (direct) {
      const taken = await direct;
      if (taken) onDelivered();
      else turn.messageIds.delete(msg.messageId);
      this.log.info({ chatId: msg.chatId, sessionId: turn.sessionId, messageId: msg.messageId, taken }, "Message sent into the running turn");
      return taken;
    }
    this.steerMailbox.push({
      sessionId: turn.sessionId,
      messageId: msg.messageId,
      senderId: msg.senderId,
      senderName: msg.senderName,
      text,
      onDelivered,
      // Called from another message's turn; bound so that the reply still goes to this one's forum topic
      onUndelivered: AsyncResource.bind(() => {
        void channel.setReaction?.(msg.chatId, msg.messageId, REACTION_QUEUED);
        void this.enqueueTurn(conversationId(msg), () => this.processTurn(msg, channel));
      }),
    });
    this.log.info({ chatId: msg.chatId, sessionId: turn.sessionId, messageId: msg.messageId }, "Message will join the running turn");
    return true;
  }

  /** Messages that were to join a turn which ended before any hook took them get turns of their own. */
  private releaseSteered(sessionId: string): void {
    for (const item of this.steerMailbox?.drain(sessionId) ?? []) {
      item.onUndelivered?.();
    }
  }

  /** A chat message as the agent reads it: time, sender, quoted reply, text and downloaded attachments. */
  private async formatMessage(msg: InboundMessage): Promise<string> {
    const dt = new Date(msg.timestamp * 1000);
    const pad = (n: number) => String(n).padStart(2, "0");
    const ts = `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())} ${pad(dt.getHours())}:${pad(dt.getMinutes())}:${pad(dt.getSeconds())}`;

    let text = `[${ts}] ${msg.senderName}:\n`;
    if (msg.replyText) {
      const quoteName = msg.replySenderName ?? "Unknown";
      const quoted = msg.replyText.split("\n").map((l) => `> ${l}`).join("\n");
      text += `[In reply to ${quoteName}]:\n${quoted}\n\n`;
    }
    text += msg.text;

    const allAttachments = [...(msg.attachments ?? []), ...(msg.replyAttachments ?? [])];
    const adapter = msg.channelType === "discord" ? this.discord : this.telegram;
    if (adapter?.downloadFile && allAttachments.length > 0) {
      const downloadsDir = join(this.dataDir, "downloads", this.botId, msg.chatId);
      for (const att of allAttachments) {
        try {
          const localPath = await adapter.downloadFile(att.fileId, downloadsDir, att.fileName);
          text += `\n[Attached ${att.type}: ${localPath}]`;
        } catch (err) {
          this.log.error({ error: err }, "Failed to download attachment");
          // Otherwise the agent is asked about a file it knows nothing of
          const name = att.fileName ? ` "${att.fileName}"` : "";
          text += att.type === "video"
            ? "\n[Video download failed. Ask for a smaller clip or an accessible link.]"
            : `\n[Attached ${att.type}${name} could not be downloaded. Tell the user; a smaller file or a link may work.]`;
        }
      }
    }
    return text;
  }

  /** Runs turns of a chat one at a time: its session has a single engine process. */
  private enqueueTurn(conversation: string, run: () => Promise<void>): Promise<void> {
    const prevQueue = this.chatQueues.get(conversation) ?? Promise.resolve();
    const nextQueue = prevQueue.then(async () => {
      this.busyChats.add(conversation);
      try {
        await run();
      } finally {
        this.busyChats.delete(conversation);
      }
    }).catch((err) => {
      this.log.error({ error: err }, "Chat queue error");
    });
    this.chatQueues.set(conversation, nextQueue);
    return nextQueue;
  }

  private async processTurn(msg: InboundMessage, channel: ChannelAdapter): Promise<void> {
    const session = this.sessionManager.resolve({
      chatId: conversationId(msg),
      channelType: msg.channelType,
      isGroup: msg.isGroup,
      defaultEngine: this.config.engine,
      defaultModel: this.config.model,
      defaultEffort: this.config.effort,
    });

    // Group chats: up to 100 recent messages with reply context, or only those since the session's previous turn.
    // A direct chat needs none, as the engine already has the whole conversation.
    let contextBlock = "";
    const steered = this.steeredIds.get(session.sessionId);
    this.steeredIds.delete(session.sessionId);
    if (msg.isGroup) {
      let history: HistoryMessage[] = [];
      if (channel.fetchHistory) {
        try {
          history = await channel.fetchHistory(msg.chatId, 100);
        } catch (err) {
          this.log.error({ error: err, chatId: msg.chatId }, "Failed to fetch channel history");
        }
      } else if (this.messageStore) {
        history = this.messageStore.getRecent(msg.chatId, 100, { threadId: msg.threadId });
      }
      // A forum topic is a conversation of its own
      history = history.filter((m) => m.threadId === msg.threadId);

      const botUserId = channel.botUserId;
      contextBlock = buildGroupContext({
        history,
        triggerId: msg.messageId,
        lastCursor: session.lastContextMessageId,
        isOwn: (m) => Boolean(botUserId && m.senderId === botUserId) || m.sender === this.name,
        skip: steered,
      });

      // Advance cursor to current message
      session.lastContextMessageId = msg.messageId;
    }

    const engineScope = `${session.activeEngine}:${session.usage?.compactions ?? 0}`;
    const recalled = this.memoryAuto?.recall(session.sessionId, msg.chatId, msg.channelType, `${msg.text}\n${msg.replyText ?? ""}`, engineScope) ?? "";
    const promptText = `${contextBlock}${recalled}${formatMessageIds(msg.messageId, msg.senderId)}\n${await this.formatMessage(msg)}`;

    // Record turn in session history
    this.sessionManager.addTurn(session.sessionId, {
      role: "user",
      text: historyTextOf(msg),
      author: msg.senderName,
    });

    if (!session.title && this.config.autoTitle) {
      const title = titleFromMessage(msg.text);
      if (title) Object.assign(session, { title, autoTitle: true });
    }
    if (session.title && msg.threadId && this.config.autoTitle) {
      channel.nameThread?.(msg.chatId, msg.threadId, session.title)
        .catch((err) => this.log.debug({ error: err }, "Could not name the topic"));
    }

    const tracker = this.track(channel, msg.chatId, msg.messageId);
    const engine = session.activeEngine;
    this.turnSenders.set(conversationId(msg), {
      senderId: msg.senderId,
      senderName: msg.senderName,
      messageId: msg.messageId,
      threadId: msg.threadId,
      sessionId: session.sessionId,
      engine,
      jobsStarted: 0,
      messageIds: new Set([msg.messageId]),
      tracker,
    });
    tracker.start();

    let answered = false;
    try {
      const interim = this.config.interimText !== "final";
      const response = await this.collectResponse(session, promptText, tracker, { interim });

      if (response.isError) {
        throw new Error(response.errorMessage || response.text || `${engine} engine failed without an error message`);
      }

      // Check for inline buttons markup: [button: Opt1 | Opt2] or <<Opt1>>
      const { text: fullResponse } = extractButtons(response.text);

      // Record assistant turn in session history
      this.sessionManager.addTurn(session.sessionId, {
        role: "assistant",
        text: fullResponse,
        engine,
      });

      // The engine that ran the turn: if the user picked another one meanwhile, that one still needs the handover
      session.lastEngine = engine;
      await this.sessionManager.flush(conversationId(msg));
      this.memoryAuto?.noteTurn(session);
      // The agent may have said everything through the send-message API and ends the turn without a reply
      if (isSilentTurn(response)) {
        await tracker.discard();
        return;
      }
      // Text written before tool calls was posted as it came; the reply is what followed the last one
      const { text: reply, buttons } = extractButtons(interim ? response.finalText : response.text);
      if (!reply.trim() && tracker.hasInterim()) {
        await tracker.finishWithInterim();
        return;
      }
      answered = true;
      await tracker.finish(reply || "(Task completed)", buttons, { footer: this.contextFooter(session) });
    } catch (err) {
      await tracker.discard();
      this.log.error(
        { error: err, engine, sessionId: session.sessionId, chatId: msg.chatId },
        answered ? "Could not deliver a reply" : "Error processing turn",
      );
      // With the network still down this cannot be sent either
      if (answered && isNetworkError(err)) return;
      const reason = err instanceof Error ? err.message : String(err);
      await channel.send({
        chatId: msg.chatId,
        text: answered
          ? `The reply is ready but could not be sent: ${reason}\nAsk me to send it again, for example in parts.`
          : `Error processing turn: ${reason}`,
      });
    } finally {
      this.turnSenders.delete(conversationId(msg));
      this.releaseSteered(session.sessionId);
    }
  }

  /** The line set small under a reply: how large the engine's conversation is and how close to its limit. */
  private contextFooter(session: Session): string | undefined {
    if (!this.config.contextFooter) return undefined;
    const context = sessionContextUsage(session, this.engineManager.getContextLimit(session.activeEngine));
    return context ? formatContextUsage(context) : undefined;
  }

  private checkAccess(msg: Pick<InboundMessage, "senderId" | "chatId" | "isGroup">) {
    return checkAccess({
      senderId: msg.senderId,
      chatId: msg.chatId,
      isGroup: msg.isGroup,
      dmPolicy: this.config.dmPolicy,
      groupPolicy: this.config.groupPolicy,
      allowFrom: [...this.loadAllowFrom()],
      groups: this.loadRuntimeGroups(),
    });
  }

  /** Who the bot is in a chat on one platform: its username there and the other bots it can mention there. */
  private botIdentity(channelType: string) {
    const username = channelType === "discord"
      ? this.discord?.username ?? this.telegram?.username
      : this.telegram?.username ?? this.discord?.username;
    return {
      name: this.name,
      username: username ?? this.name,
      peerBots: this.peerBots.filter((bot) => bot.channel === channelType),
    };
  }

  private triggerBioSync(): void {
    const script = "/Users/shine/proj/atri-bio/update_bio.py";
    if (!existsSync(script)) return;
    execFile("python3", [script, "--apply"], { timeout: 15000 }, (err) => {
      if (err) {
        this.log.debug({ error: err.message }, "Bio sync skipped or failed");
      }
    });
  }
}
