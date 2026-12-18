import { createServer, type Server, type IncomingMessage, type ServerResponse } from "node:http";
import { readFileSync, writeFileSync, unlinkSync, mkdirSync, existsSync } from "node:fs";
import { join, basename } from "node:path";
import type { Logger } from "pino";
import type { TelegramAdapter } from "../channels/telegram/adapter.js";
import type { ChannelAdapter, OutboundMessage } from "../channels/types.js";
import type { MessageStore } from "../sessions/message-store.js";
import type { GatewayConfig } from "../config/types.js";
import type { EngineManager } from "../engines/manager.js";
import { SkillRegistry } from "../skills/index.js";
import { parseConversationId } from "../sessions/conversation.js";
import { formatTelegramReply } from "../channels/telegram/rich.js";
import { getDashboardCsp, getDashboardHtml } from "./dashboard-html.js";
import { DEFAULT_SEND_LIMITS, SendLimiter, type SendLimits } from "./send-limiter.js";
import { MemoryError, MemoryWriter } from "../memory/writer.js";
import {
  listMemoryFiles,
  memoryDirFor,
  readIndex,
  readMemoryFile,
  type MemoryScope,
} from "../memory/store.js";

export interface ApiServerConfig {
  port: number;
  getBotTelegram: (botId: string) => TelegramAdapter | undefined;
  // With a channel type, the bot's adapter for that platform (a bot may be on both)
  getBotChannel?: (botId: string, channelType?: string) => ChannelAdapter | undefined;
  // The chat a CLI's session id (X-PocketAgent-Session header) belongs to; undefined if the session is unknown
  resolveSession?: (sessionId: string) => ApiSessionBinding | undefined;
  getSendLimits?: () => SendLimits;
  dataDir: string;
  log: Logger;
  messageStore?: MessageStore;
  allowedChatIds?: Set<string>;
  configPath?: string;
  getConfig?: () => GatewayConfig;
  onSaveConfig?: (newConfigOrYaml: GatewayConfig | string) => Promise<{ ok: boolean; changes: string[]; error?: string }>;
  onReloadConfig?: () => Promise<{ ok: boolean; changes: string[] }>;
  getBotsInfo?: () => Array<{
    name: string;
    channel: "telegram" | "discord";
    botId: string;
    username?: string;
    status: "online" | "stopped" | "error";
    engine: string;
    model?: string;
    effort?: string;
    dmPolicy: string;
    groupPolicy: string;
    guildPolicy?: string;
    allowFrom: string[];
    groups: Record<string, any>;
  }>;
  getEngineManager?: () => EngineManager;
  // Root of the shared long-term memory; undefined when it is turned off
  getMemoryDir?: () => string | undefined;
  getPendingPairings?: () => Array<{ botName: string; botId: string; req: any }>;
  approvePairing?: (code: string) => Promise<{ ok: boolean; senderId?: string; botName?: string; error?: string }>;
  getAllSessions?: () => any[];
  getSessionTurns?: (botId: string, chatId: string, sessionId: string) => any;
  switchSession?: (botId: string, chatId: string, sessionId: string) => { ok: boolean; session?: any; error?: string };
  createSession?: (botId: string, chatId: string, engine?: any, model?: string, effort?: string, title?: string) => { ok: boolean; session?: any; error?: string };
  deleteSession?: (botId: string, chatId: string, sessionId: string, deleteWorkspace?: boolean) => { ok: boolean; error?: string };
  getAllWorkspaces?: () => any[];
  getWorkspaceFiles?: (workspacePath: string, subDir?: string) => any[];
  readWorkspaceFile?: (workspacePath: string, filePath: string) => { content: string; size: number; mtime: number };
  deleteWorkspace?: (workspacePath: string) => boolean;
  cron?: {
    list: (filter: { botId?: string; chatId?: string }) => unknown[];
    // callerSessionId: see jobs
    create: (body: Record<string, unknown>, callerSessionId?: string) => CronApiResult;
    update: (body: Record<string, unknown>, callerSessionId?: string) => CronApiResult;
    remove: (id: string, callerSessionId?: string) => CronApiResult;
    run: (id: string, callerSessionId?: string) => CronApiResult;
    runs: (id: string, limit?: number) => unknown[] | null;
    timezone: () => string;
  };
  jobs?: {
    list: (filter: { botId?: string; chatId?: string; activeOnly?: boolean }) => unknown[];
    get: (id: string) => unknown | null;
    log: (id: string, lines: number) => { log: string; status: string } | null;
    // callerSessionId comes from the X-PocketAgent-Session header that the CLIs' curl calls carry
    create: (body: Record<string, unknown>, callerSessionId?: string) => JobApiResult;
    cancel: (id: string, callerSessionId?: string) => JobApiResult;
    remove: (id: string) => JobApiResult;
  };
  // Answers a CLI hook asking whether chat messages are waiting to join the running turn; returns the hook's stdout
  steerHook?: (engine: string, event: string, sessionId: string, payload: Record<string, unknown>) => Record<string, unknown>;
  /** Whether a bot may send Telegram rich messages. */
  richMessages?: (botId: string) => boolean;
  onMessageSent?: (botId: string, chatId: string, sessionId?: string) => Promise<void> | void;
}

/** Sends to a topic of a chat where the session that asked for it belongs to one. */
function inThread<T>(channel: ChannelAdapter, chatId: string, threadId: string | undefined, run: () => T): T {
  return threadId && channel.inThread ? channel.inThread(chatId, threadId, run) : run();
}

/** Where a session's API calls go, and the turn running in it (whose identity scopes the send limits). */
export interface ApiSessionBinding {
  botId: string;
  chatId: string;
  threadId?: string;
  channelType: string;
  turn?: object;
}

export interface JobApiResult {
  ok: boolean;
  error?: string;
  status?: number;
  job?: unknown;
}

export interface CronApiResult {
  ok: boolean;
  error?: string;
  status?: number;
  job?: unknown;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);
const DASHBOARD_PATHS = new Set(["/", "/dashboard", "/index.html"]);

export class ApiServer {
  private server: Server;
  private config: ApiServerConfig;
  private log: Logger;
  private sendLimiter: SendLimiter;

  constructor(config: ApiServerConfig) {
    this.config = config;
    this.log = config.log.child({ module: "api" });
    this.sendLimiter = new SendLimiter({ getLimits: () => this.config.getSendLimits?.() ?? DEFAULT_SEND_LIMITS });
    this.server = createServer((req, res) => this.handleRequest(req, res));
  }

  /** Port the server listens on; differs from the configured one when that was 0 (any free port). */
  get port(): number {
    const address = this.server.address();
    return address && typeof address === "object" ? address.port : this.config.port;
  }

  async start(): Promise<void> {
    return new Promise((resolve, reject) => {
      const onError = (err: NodeJS.ErrnoException) => {
        reject(err.code === "EADDRINUSE"
          ? new Error(`Port ${this.config.port} is already in use. Stop the program using it or change gateway.port in config.yaml.`)
          : err);
      };
      this.server.once("error", onError);
      this.server.listen(this.config.port, "127.0.0.1", () => {
        this.server.off("error", onError);
        this.log.info({ port: this.config.port }, "API server listening");
        resolve();
      });
    });
  }

  async stop(): Promise<void> {
    return new Promise((resolve) => {
      this.server.close(() => resolve());
      // A request still open (a hung send, a slow client) must not hold up the shutdown
      this.server.closeAllConnections();
    });
  }

  /**
   * Why a request is refused, or undefined. The API has no login and starts agents with full permissions, so being
   * on the loopback interface is not enough: any website open in a browser on this machine can send requests here.
   * Browsers say where a request comes from; curl and the CLIs send none of these headers and stay unaffected.
   */
  private refusal(req: IncomingMessage, isPage: boolean): string | undefined {
    const host = req.headers.host?.toLowerCase();
    if (host) {
      // A website can point its own domain at 127.0.0.1 (DNS rebinding); its name still shows up here
      const name = host.replace(/:\d+$/, "");
      const allowed = this.config.getConfig?.()?.gateway?.allowedHosts ?? [];
      if (!LOOPBACK_HOSTS.has(name) && !allowed.some((h) => h.toLowerCase() === name)) {
        return `Host "${host}" is not allowed; add it to gateway.allowedHosts in config.yaml if it is yours`;
      }
    }
    const origin = req.headers.origin;
    if (origin !== undefined) {
      let originHost: string | undefined;
      try {
        originHost = new URL(origin).host;
      } catch {}
      if (!originHost || originHost !== host) return "Cross-origin requests are not allowed";
    }
    // Simple GETs (images, scripts) carry no Origin. Following a link to the dashboard itself is fine.
    const site = req.headers["sec-fetch-site"];
    if (!isPage && (site === "cross-site" || site === "same-site")) return "Cross-site requests are not allowed";
    return undefined;
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let url: URL;
    try {
      url = new URL(req.url ?? "/", `http://127.0.0.1:${this.config.port}`);
    } catch {
      res.writeHead(400);
      res.end("Bad request");
      return;
    }

    const isPage = (req.method === "GET" || req.method === "HEAD") && DASHBOARD_PATHS.has(url.pathname);
    const refusal = this.refusal(req, isPage);
    if (refusal) {
      this.log.warn({ method: req.method, path: url.pathname, host: req.headers.host, origin: req.headers.origin }, `Refused request: ${refusal}`);
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: refusal }));
      return;
    }

    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    try {
      if (isPage) {
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Content-Security-Policy": getDashboardCsp(),
          "X-Content-Type-Options": "nosniff",
          "Referrer-Policy": "no-referrer",
        });
        if (req.method === "HEAD") {
          res.end();
        } else {
          res.end(getDashboardHtml());
        }
      } else if (req.method === "GET" && url.pathname === "/api/config") {
        await this.handleGetConfig(res);
      } else if ((req.method === "POST" || req.method === "PUT") && url.pathname === "/api/config") {
        await this.handleSaveConfig(req, res);
      } else if (req.method === "GET" && url.pathname === "/api/status") {
        await this.handleGetStatus(res);
      } else if (req.method === "GET" && url.pathname === "/api/models") {
        await this.handleGetModels(res, url);
      } else if (req.method === "GET" && url.pathname === "/api/skills") {
        await this.handleGetSkills(res);
      } else if (req.method === "GET" && url.pathname === "/api/skills/detail") {
        await this.handleGetSkillDetail(res, url);
      } else if (req.method === "POST" && url.pathname === "/api/skills/sync") {
        await this.handleSyncSkills(res);
      } else if (req.method === "POST" && url.pathname === "/api/skills/new") {
        await this.handleNewSkill(req, res);
      } else if (req.method === "POST" && url.pathname === "/api/skills/update") {
        await this.handleUpdateSkill(req, res);
      } else if (req.method === "DELETE" && url.pathname === "/api/skills") {
        await this.handleDeleteSkill(req, res, url);
      } else if (req.method === "GET" && url.pathname === "/api/pairings") {
        await this.handleGetPairings(res);
      } else if (req.method === "POST" && url.pathname === "/api/pairings/approve") {
        await this.handleApprovePairing(req, res);
      } else if (req.method === "POST" && url.pathname === "/api/send-file") {
        await this.handleSendFile(req, res, url);
      } else if (req.method === "POST" && url.pathname === "/api/send-message") {
        await this.handleSendMessage(req, res, url);
      } else if (url.pathname === "/api/soul") {
        await this.handleSoul(req, res, url);
      } else if (req.method === "GET" && url.pathname === "/api/chat-history") {
        await this.handleChatHistory(res, url);
      } else if (req.method === "POST" && url.pathname === "/api/download-file") {
        await this.handleDownloadFile(req, res, url);
      } else if (req.method === "POST" && url.pathname === "/api/reload-config") {
        await this.handleReloadConfig(res);
      } else if (req.method === "GET" && url.pathname === "/api/sessions") {
        await this.handleGetSessions(res, url);
      } else if (req.method === "GET" && url.pathname === "/api/sessions/turns") {
        await this.handleGetSessionTurns(res, url);
      } else if (req.method === "POST" && url.pathname === "/api/sessions/switch") {
        await this.handleSwitchSession(req, res);
      } else if (req.method === "POST" && url.pathname === "/api/sessions/new") {
        await this.handleNewSession(req, res);
      } else if (req.method === "DELETE" && url.pathname === "/api/sessions") {
        await this.handleDeleteSession(req, res, url);
      } else if (req.method === "GET" && url.pathname === "/api/workspaces") {
        await this.handleGetWorkspaces(res, url);
      } else if (req.method === "GET" && url.pathname === "/api/workspaces/files") {
        await this.handleGetWorkspaceFiles(res, url);
      } else if (req.method === "GET" && url.pathname === "/api/workspaces/file-content") {
        await this.handleGetWorkspaceFileContent(res, url);
      } else if ((req.method === "DELETE" || req.method === "POST") && url.pathname === "/api/workspaces/delete") {
        await this.handleDeleteWorkspace(req, res, url);
      } else if (req.method === "DELETE" && url.pathname === "/api/workspaces") {
        await this.handleDeleteWorkspace(req, res, url);
      } else if (url.pathname === "/api/memory" || url.pathname === "/api/memory/file") {
        await this.handleMemory(req, res, url);
      } else if (url.pathname === "/api/cron" || url.pathname.startsWith("/api/cron/")) {
        await this.handleCron(req, res, url);
      } else if (url.pathname === "/api/jobs" || url.pathname.startsWith("/api/jobs/")) {
        await this.handleJobs(req, res, url);
      } else if (req.method === "POST" && url.pathname === "/api/steer/hook") {
        await this.handleSteerHook(req, res, url);
      } else if (req.method === "GET" && url.pathname === "/api/health") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "ok" }));
      } else {
        res.writeHead(404);
        res.end("Not found");
      }
    } catch (err) {
      this.log.error({ error: err instanceof Error ? err.message : String(err) }, "API error");
      // A handler may fail after it started responding; writing headers again would throw and crash the gateway
      if (res.headersSent) {
        res.end();
        return;
      }
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Internal server error" }));
    }
  }

  private async handleGetConfig(res: ServerResponse): Promise<void> {
    const cfg = this.config.getConfig?.();
    const cfgPath = this.config.configPath ?? join(this.config.dataDir, "config.yaml");
    let yamlStr = "";
    if (existsSync(cfgPath)) {
      yamlStr = readFileSync(cfgPath, "utf-8");
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      ok: true,
      config: cfg,
      yaml: yamlStr,
      configPath: cfgPath,
    }));
  }

  private async handleSaveConfig(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.config.onSaveConfig) {
      res.writeHead(501, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Save config not configured" }));
      return;
    }

    const body = await readBody(req);
    let payload: GatewayConfig | string;
    try {
      const parsed = JSON.parse(body);
      payload = parsed.yaml !== undefined ? parsed.yaml : (parsed.config !== undefined ? parsed.config : parsed);
    } catch {
      payload = body;
    }

    const result = await this.config.onSaveConfig(payload);
    if (!result.ok) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: result.error, changes: result.changes }));
      return;
    }

    const cfgPath = this.config.configPath ?? join(this.config.dataDir, "config.yaml");
    const yamlStr = existsSync(cfgPath) ? readFileSync(cfgPath, "utf-8") : "";
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      ok: true,
      changes: result.changes,
      config: this.config.getConfig?.(),
      yaml: yamlStr,
    }));
  }

  private async handleGetStatus(res: ServerResponse): Promise<void> {
    const cfg = this.config.getConfig?.();
    const defaultEngine = cfg?.defaultEngine ?? cfg?.engine ?? cfg?.engines?.default ?? "claude";
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      ok: true,
      gateway: {
        status: "online",
        port: this.config.port,
        pid: process.pid,
        uptime: Math.floor(process.uptime()),
        memory: process.memoryUsage(),
        nodeVersion: process.version,
        configPath: this.config.configPath ?? join(this.config.dataDir, "config.yaml"),
      },
      bots: this.config.getBotsInfo?.() ?? [],
      defaultEngine,
    }));
  }

  private async handleGetModels(res: ServerResponse, url: URL): Promise<void> {
    const forceRefresh = url.searchParams.get("refresh") === "true";
    const em = this.config.getEngineManager?.();
    const capabilities = em ? await em.getAllCapabilities(forceRefresh) : {};
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, capabilities }));
  }

  private async handleGetSkills(res: ServerResponse): Promise<void> {
    try {
      const reg = SkillRegistry.getInstance();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, hubDir: reg.hubDir, skills: reg.list() }));
    } catch (err) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: String(err) }));
    }
  }

  private async handleSyncSkills(res: ServerResponse): Promise<void> {
    try {
      const reg = SkillRegistry.getInstance();
      const skills = reg.sync();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, skills }));
    } catch (err) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: String(err) }));
    }
  }

  private async handleNewSkill(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const body = JSON.parse(await readBody(req));
      if (!body.name) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "Skill name is required" }));
        return;
      }
      const reg = SkillRegistry.getInstance();
      const skill = reg.createSkill(body.name, body.description ?? "");
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, skill }));
    } catch (err) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: String(err) }));
    }
  }

  private async handleGetSkillDetail(res: ServerResponse, url: URL): Promise<void> {
    const name = url.searchParams.get("name") ?? "";
    if (!name) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "Missing skill name" }));
      return;
    }
    try {
      const reg = SkillRegistry.getInstance();
      const detail = reg.getSkill(name);
      if (!detail) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: `Skill "${name}" not found` }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, ...detail }));
    } catch (err) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: String(err) }));
    }
  }

  private async handleUpdateSkill(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const body = JSON.parse(await readBody(req));
      const { name, skillMd } = body;
      if (!name || typeof skillMd !== "string") {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "Missing skill name or skillMd content" }));
        return;
      }
      const reg = SkillRegistry.getInstance();
      const updated = reg.updateSkill(name, skillMd);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, skill: updated }));
    } catch (err) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: String(err) }));
    }
  }

  private async handleDeleteSkill(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    try {
      let name = url.searchParams.get("name") ?? "";
      if (!name) {
        const body = await readBody(req);
        if (body) {
          try {
            const parsed = JSON.parse(body);
            name = parsed.name ?? "";
          } catch {}
        }
      }
      if (!name) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "Missing skill name" }));
        return;
      }
      const reg = SkillRegistry.getInstance();
      const ok = reg.deleteSkill(name);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok, deleted: name }));
    } catch (err) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: String(err) }));
    }
  }

  private async handleGetPairings(res: ServerResponse): Promise<void> {
    const pending = this.config.getPendingPairings?.() ?? [];
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, pending }));
  }

  private async handleApprovePairing(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const body = JSON.parse(await readBody(req));
      if (!body.code) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "Pairing code is required" }));
        return;
      }
      const result = await (this.config.approvePairing?.(body.code) ?? Promise.resolve({ ok: false, error: "Pairing not supported" }));
      res.writeHead(result.ok ? 200 : 400, { "Content-Type": "application/json" });
      res.end(JSON.stringify(result));
    } catch (err) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: String(err) }));
    }
  }

  /**
   * The bot and chat an outgoing message goes to. A CLI's call carries its session in the X-PocketAgent-Session
   * header, which fixes both: naming another chat or bot is refused rather than followed. Other callers (cron,
   * jobs, scripts) name them in the request, as before.
   */
  private bindTarget(
    req: IncomingMessage,
    params: Map<string, string>,
    endpoint: string,
  ): { ok: true; botId?: string; chatId?: string; threadId?: string; session?: ApiSessionBinding & { id: string } } | { ok: false } {
    const header = req.headers["x-pocketagent-session"];
    const sessionId = (Array.isArray(header) ? header[0] : header)?.trim();
    const botId = params.get("bot_id") || undefined;
    const chatId = params.get("chat_id") || undefined;
    // The dashboard and scheduled tasks name a forum topic by its conversation id, "<chat>:<topic>"
    const named = chatId ? parseConversationId(chatId) : {};
    if (!sessionId) {
      this.log.warn({ endpoint, botId, chatId }, "Request without X-PocketAgent-Session header; using its bot_id/chat_id");
      return { ok: true, botId, ...named };
    }
    const bound = this.config.resolveSession?.(sessionId);
    if (!bound) {
      this.log.warn({ endpoint, sessionId, botId, chatId }, "Unknown X-PocketAgent-Session; using the request's bot_id/chat_id");
      return { ok: true, botId, ...named };
    }
    if ((botId && botId !== bound.botId) || (chatId && chatId !== bound.chatId)) {
      this.log.warn({ endpoint, sessionId, botId, chatId, boundBotId: bound.botId, boundChatId: bound.chatId }, "Refused a send outside the caller's chat");
      return { ok: false };
    }
    return { ok: true, botId: bound.botId, chatId: bound.chatId, threadId: bound.threadId, session: { ...bound, id: sessionId } };
  }

  private channelFor(botId: string | undefined, channelType?: string): ChannelAdapter | undefined {
    if (!botId) return undefined;
    if (this.config.getBotChannel) return this.config.getBotChannel(botId, channelType);
    return this.config.getBotTelegram(botId);
  }

  private async handleSendFile(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const params = await readParams(req, url);
    const target = this.bindTarget(req, params, "send-file");
    if (!target.ok) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "This session can only send to its own chat; omit bot_id/chat_id or use this chat's" }));
      return;
    }
    const { chatId, botId } = target;
    const filePath = params.get("file_path");
    const caption = params.get("caption") ?? undefined;

    if (!chatId || !filePath) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Missing chat_id or file_path" }));
      return;
    }
    if (!existsSync(filePath)) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: `File not found: ${filePath}` }));
      return;
    }

    const channel = this.channelFor(botId, target.session?.channelType);
    if (!channel) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Missing or unknown bot_id" }));
      return;
    }

    const fileName = basename(filePath);
    const ext = fileName.toLowerCase().split(".").pop() ?? "";
    const photoExts = ["jpg", "jpeg", "png", "gif", "webp"];

    // Telegram shows the caption on the photo/document itself; Discord only displays message content
    await inThread(channel, chatId, target.threadId, () => channel.send({
      chatId,
      text: channel.type === "telegram" ? "" : caption ?? "",
      attachments: [{
        type: photoExts.includes(ext) ? "photo" : "file",
        path: filePath,
        caption,
      }],
    }));

    this.log.info({ chatId, filePath }, "Sent file to channel");
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, file: fileName }));
  }

  private async handleSendMessage(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const send = (status: number, payload: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(payload));
    };
    const params = await readParams(req, url);
    const target = this.bindTarget(req, params, "send-message");
    if (!target.ok) {
      send(403, { ok: false, error: "This session can only send to its own chat; omit bot_id/chat_id or use this chat's" });
      return;
    }
    const { chatId, botId, session, threadId } = target;
    const text = params.get("text");
    const replyTo = params.get("reply_to")?.trim() || undefined;

    if (!chatId || !text) {
      send(400, { error: "Missing chat_id or text" });
      return;
    }
    // Both platforms number messages; anything else would make Discord reject the whole message
    if (replyTo && !/^\d+$/.test(replyTo)) {
      send(400, { ok: false, error: `reply_to must be a message id (digits), got "${replyTo}"` });
      return;
    }

    const channel = this.channelFor(botId, session?.channelType);
    if (!channel) {
      send(400, { error: "Missing or unknown bot_id" });
      return;
    }

    const message: OutboundMessage = { chatId, text };
    if (replyTo) message.replyToMessageId = replyTo;
    // The agent writes Markdown, like its final replies, which Telegram only shows formatted as HTML
    if (session && channel.type === "telegram") {
      Object.assign(message, formatTelegramReply(text, { rich: this.config.richMessages?.(botId!) ?? false }));
    }
    const deliver = async () => {
      const ids = await inThread(channel, chatId, threadId, async () =>
        channel.sendMessages ? channel.sendMessages(message) : [await channel.send(message)]);
      const filtered = ids.filter(Boolean);
      if (filtered.length > 0 && botId && this.config.onMessageSent) {
        try {
          await this.config.onMessageSent(botId, chatId, session?.id);
        } catch {}
      }
      return filtered;
    };

    if (!session) {
      send(200, { ok: true, message_ids: await deliver() });
      return;
    }
    const result = await this.sendLimiter.run(session.id, session.turn, async () => {
      const ids = await deliver();
      return { value: ids, count: ids.length };
    });
    if (!result.ok) {
      this.log.warn({ sessionId: session.id, chatId, sent: result.sent }, "Agent hit the per-turn message cap");
      send(429, {
        ok: false,
        error: `Message limit reached: at most ${result.max} messages per turn. Put the rest in your final reply.`,
      });
      return;
    }
    send(200, { ok: true, message_ids: result.value });
  }

  private async handleCron(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const cron = this.config.cron;
    const send = (status: number, payload: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(payload));
    };
    const sendResult = (result: CronApiResult) => {
      const { status, ...payload } = result;
      send(result.ok ? 200 : (status ?? 400), payload);
    };
    if (!cron) {
      send(503, { ok: false, error: "Scheduler not available" });
      return;
    }

    let body: Record<string, unknown> = {};
    if (req.method === "POST" || req.method === "PUT" || req.method === "DELETE") {
      const raw = await readBody(req);
      if (raw.trim()) {
        try {
          body = JSON.parse(raw);
        } catch {
          send(400, { ok: false, error: "Invalid JSON body" });
          return;
        }
      }
    }
    const id = url.searchParams.get("id") ?? (typeof body.id === "string" ? body.id : "");
    const route = `${req.method} ${url.pathname}`;

    const header = req.headers["x-pocketagent-session"];
    const callerSessionId = (Array.isArray(header) ? header[0] : header)?.trim() || undefined;

    if (route === "GET /api/cron") {
      const jobs = cron.list({
        botId: url.searchParams.get("bot_id") ?? undefined,
        chatId: url.searchParams.get("chat_id") ?? undefined,
      });
      send(200, { ok: true, jobs, timezone: cron.timezone() });
    } else if (route === "POST /api/cron") {
      sendResult(cron.create(body, callerSessionId));
    } else if (route === "POST /api/cron/update" || route === "PUT /api/cron") {
      sendResult(cron.update({ ...body, id }, callerSessionId));
    } else if (route === "DELETE /api/cron") {
      sendResult(cron.remove(id, callerSessionId));
    } else if (route === "POST /api/cron/run") {
      sendResult(cron.run(id, callerSessionId));
    } else if (route === "GET /api/cron/runs") {
      const limit = Number(url.searchParams.get("limit") ?? "") || undefined;
      const runs = cron.runs(id, limit);
      if (runs) {
        send(200, { ok: true, runs });
      } else {
        send(404, { ok: false, error: "Task not found" });
      }
    } else {
      send(404, { ok: false, error: `No such cron endpoint: ${route}` });
    }
  }

  /**
   * The shared memory, for people rather than agents (agents use their file tools):
   * GET /api/memory lists a bot's stores, GET|DELETE /api/memory/file reads or deletes one memory.
   * Params: bot_id, and for chat memory chat_id with channel (telegram|discord); scope=bot|chat picks the store.
   */
  private async handleMemory(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const send = (status: number, payload: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(payload));
    };
    const root = this.config.getMemoryDir?.();
    if (!root) {
      send(404, { ok: false, error: "Shared memory is turned off (memory.enabled: false)" });
      return;
    }
    const params = await readParams(req, url);
    const botId = params.get("bot_id");
    // The topics of a chat share its memory
    const chatId = params.get("chat_id") && parseConversationId(params.get("chat_id")!).chatId;
    const channelType = params.get("channel") ?? "telegram";
    if (!botId) {
      send(400, { ok: false, error: "Missing bot_id" });
      return;
    }
    const owner = { botId, chatId: chatId ?? "", channelType };
    const store = (scope: MemoryScope) => {
      const dir = memoryDirFor(root, owner, scope);
      const index = readIndex(dir);
      return { scope, dir, index: index.text, truncated: index.truncated, files: listMemoryFiles(dir) };
    };

    if (url.pathname === "/api/memory") {
      if (req.method !== "GET") {
        send(405, { ok: false, error: "Method not allowed" });
        return;
      }
      send(200, { ok: true, bot: store("bot"), chat: chatId ? store("chat") : undefined });
      return;
    }

    const scope = params.get("scope") === "bot" ? "bot" : "chat";
    const file = params.get("file") ?? "";
    if (scope === "chat" && !chatId) {
      send(400, { ok: false, error: "Missing chat_id (or use scope=bot)" });
      return;
    }
    const dir = memoryDirFor(root, owner, scope);
    if (req.method === "GET") {
      const content = readMemoryFile(dir, file);
      if (content === null) send(404, { ok: false, error: `No memory file "${file}"` });
      else send(200, { ok: true, scope, file, content });
    } else if (req.method === "DELETE") {
      try {
        new MemoryWriter(root).delete(scope, { botId, chatId: chatId || undefined, channelType }, file, "user_request");
      } catch (err) {
        if (!(err instanceof MemoryError)) throw err;
        send(404, { ok: false, error: `No memory file "${file}"` });
        return;
      }
      this.log.info({ botId, chatId, scope, file }, "Memory file deleted");
      send(200, { ok: true });
    } else {
      send(405, { ok: false, error: "Method not allowed" });
    }
  }

  /** Called by the CLIs' steer hooks; any answer other than a delivery must be `{}` so the agent carries on. */
  private async handleSteerHook(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const header = req.headers["x-pocketagent-session"];
    const sessionId = (Array.isArray(header) ? header[0] : header)?.trim();
    const engine = url.searchParams.get("engine") ?? "";
    const event = url.searchParams.get("event") ?? "";
    let payload: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(await readBody(req));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) payload = parsed as Record<string, unknown>;
    } catch {
      // The hook input is only used to tell turn ends from other stops
    }
    const output = sessionId && this.config.steerHook ? this.config.steerHook(engine, event, sessionId, payload) : {};
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(output));
  }

  private async handleJobs(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const jobs = this.config.jobs;
    const send = (status: number, payload: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(payload));
    };
    const sendResult = (result: JobApiResult) => {
      const { status, ...payload } = result;
      send(result.ok ? 200 : (status ?? 400), payload);
    };
    if (!jobs) {
      send(503, { ok: false, error: "Background jobs not available" });
      return;
    }

    let body: Record<string, unknown> = {};
    if (req.method === "POST") {
      const raw = await readBody(req);
      if (raw.trim()) {
        try {
          body = JSON.parse(raw);
        } catch {
          send(400, { ok: false, error: "Invalid JSON body" });
          return;
        }
      }
    }
    const id = url.searchParams.get("id") ?? (typeof body.id === "string" ? body.id : "");
    const route = `${req.method} ${url.pathname}`;
    const header = req.headers["x-pocketagent-session"];
    const callerSessionId = (Array.isArray(header) ? header[0] : header)?.trim() || undefined;

    if (route === "GET /api/jobs" && id) {
      const job = jobs.get(id);
      if (job) send(200, { ok: true, job });
      else send(404, { ok: false, error: "Job not found" });
    } else if (route === "GET /api/jobs") {
      const list = jobs.list({
        botId: url.searchParams.get("bot_id") ?? undefined,
        chatId: url.searchParams.get("chat_id") ?? undefined,
        activeOnly: url.searchParams.get("active") === "1" || url.searchParams.get("active") === "true",
      });
      send(200, { ok: true, jobs: list });
    } else if (route === "GET /api/jobs/log") {
      const lines = Math.min(Math.max(Number(url.searchParams.get("lines")) || 200, 1), 2000);
      const log = jobs.log(id, lines);
      if (log) send(200, { ok: true, ...log });
      else send(404, { ok: false, error: "Job not found" });
    } else if (route === "POST /api/jobs") {
      sendResult(jobs.create(body, callerSessionId));
    } else if (route === "POST /api/jobs/cancel") {
      sendResult(jobs.cancel(id, callerSessionId));
    } else if (route === "DELETE /api/jobs") {
      sendResult(jobs.remove(id));
    } else {
      send(404, { ok: false, error: `No such jobs endpoint: ${route}` });
    }
  }

  private async handleSoul(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    let botId = url.searchParams.get("bot_id");
    // It becomes a folder name under agents/
    const badBotId = () => {
      if (!botId || (/^[^/\\\0]+$/.test(botId) && botId !== "." && botId !== "..")) return false;
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Invalid bot_id" }));
      return true;
    };
    if (badBotId()) return;

    if (req.method === "GET") {
      if (!botId) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Missing bot_id" }));
        return;
      }
      const agentsDir = join(this.config.dataDir, "agents");
      const soulPath = join(agentsDir, botId, "SOUL.md");
      let content: string | null = null;
      if (existsSync(soulPath)) {
        content = readFileSync(soulPath, "utf-8");
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, content }));
      return;
    }

    if (req.method === "PUT" || req.method === "POST") {
      const body = await readBody(req);
      let content: string;
      try {
        const parsed = JSON.parse(body);
        content = parsed.content;
        if (typeof content !== "string") throw new Error("content is not a string");
        if (!botId && parsed.bot_id) {
          botId = String(parsed.bot_id);
        }
      } catch {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Invalid JSON body, expected {content: string}" }));
        return;
      }

      if (!botId) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Missing bot_id" }));
        return;
      }
      if (badBotId()) return;

      const agentsDir = join(this.config.dataDir, "agents");
      const soulPath = join(agentsDir, botId, "SOUL.md");
      mkdirSync(join(agentsDir, botId), { recursive: true });
      writeFileSync(soulPath, content, "utf-8");
      this.log.info({ botId, soulPath }, "SOUL.md updated");
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (req.method === "DELETE") {
      if (!botId) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Missing bot_id" }));
        return;
      }
      const soulPath = join(this.config.dataDir, "agents", botId, "SOUL.md");
      if (existsSync(soulPath)) {
        unlinkSync(soulPath);
        this.log.info({ botId }, "SOUL.md deleted");
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    res.writeHead(405, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Method not allowed" }));
  }

  private async handleChatHistory(res: ServerResponse, url: URL): Promise<void> {
    const chatId = url.searchParams.get("chat_id") && parseConversationId(url.searchParams.get("chat_id")!).chatId;
    const botId = url.searchParams.get("bot_id");
    if (!chatId) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Missing chat_id" }));
      return;
    }

    const limit = Number(url.searchParams.get("limit")) || 50;
    const sender = url.searchParams.get("sender") ?? undefined;
    const search = url.searchParams.get("search") ?? undefined;

    // Prioritize direct cloud history fetch (e.g. Discord) without touching local database
    let channel: any = botId ? (this.config.getBotChannel?.(botId) ?? this.config.getBotTelegram(botId)) : undefined;
    if (!channel && this.config.getBotsInfo) {
      const bots = this.config.getBotsInfo();
      for (const b of bots) {
        const ch: any = this.config.getBotChannel?.(b.botId);
        if (ch && typeof ch.fetchHistory === "function") {
          channel = ch;
          break;
        }
      }
    }

    if (channel && typeof channel.fetchHistory === "function") {
      try {
        let messages = await channel.fetchHistory(chatId, limit);
        if (sender) {
          messages = messages.filter((m: { sender: string }) => m.sender.toLowerCase().includes(sender.toLowerCase()));
        }
        if (search) {
          messages = messages.filter((m: { text: string }) => m.text.toLowerCase().includes(search.toLowerCase()));
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, source: "discord-cloud", count: messages.length, messages }));
        return;
      } catch (err) {
        this.log.error({ err, chatId }, "Failed to fetch cloud chat history");
      }
    }

    if (!this.config.messageStore) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, count: 0, messages: [] }));
      return;
    }

    const messages = this.config.messageStore.query({
      chatId,
      limit,
      sender,
      search,
    });

    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, source: "local-store", count: messages.length, messages }));
  }

  private async handleReloadConfig(res: ServerResponse): Promise<void> {
    if (!this.config.onReloadConfig) {
      res.writeHead(501, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Reload not configured" }));
      return;
    }
    const result = await this.config.onReloadConfig();
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(result));
  }

  private async handleDownloadFile(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const params = await readParams(req, url);
    const botId = params.get("bot_id");
    const fileId = params.get("file_id");
    const destDir = params.get("dest_dir");

    if (!botId || !fileId || !destDir) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Missing bot_id, file_id, or dest_dir" }));
      return;
    }

    const channel = this.config.getBotChannel?.(botId) ?? this.config.getBotTelegram(botId);
    if (!channel?.downloadFile) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: `Bot ${botId} not found` }));
      return;
    }

    try {
      mkdirSync(destDir, { recursive: true });
      const localPath = await channel.downloadFile(fileId, destDir);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, local_path: localPath }));
    } catch (err) {
      this.log.error({ error: err }, "Download file failed");
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Failed to download file" }));
    }
  }

  private async handleGetSessions(res: ServerResponse, url: URL): Promise<void> {
    const botIdFilter = url.searchParams.get("botId");
    const chatIdFilter = url.searchParams.get("chatId");
    let sessions = this.config.getAllSessions?.() ?? [];
    if (botIdFilter) {
      sessions = sessions.filter((s: any) => s.botId === botIdFilter);
    }
    if (chatIdFilter) {
      sessions = sessions.filter((s: any) => s.chatId === chatIdFilter);
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, sessions }));
  }

  private async handleGetSessionTurns(res: ServerResponse, url: URL): Promise<void> {
    const botId = url.searchParams.get("botId") ?? "";
    const chatId = url.searchParams.get("chatId") ?? "";
    const sessionId = url.searchParams.get("sessionId") ?? "";
    if (!botId || !chatId || !sessionId) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "Missing botId, chatId, or sessionId" }));
      return;
    }
    const result = this.config.getSessionTurns?.(botId, chatId, sessionId);
    if (!result) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "Session or turns not found" }));
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, ...result }));
  }

  private async handleSwitchSession(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readBody(req);
    let botId = "";
    let chatId = "";
    let sessionId = "";
    try {
      const parsed = JSON.parse(body);
      botId = parsed.botId;
      chatId = parsed.chatId;
      sessionId = parsed.sessionId;
    } catch {}
    if (!botId || !chatId || !sessionId) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "Missing botId, chatId, or sessionId" }));
      return;
    }
    const result = this.config.switchSession?.(botId, chatId, sessionId) ?? { ok: false, error: "Not supported" };
    res.writeHead(result.ok ? 200 : 400, { "Content-Type": "application/json" });
    res.end(JSON.stringify(result));
  }

  private async handleNewSession(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readBody(req);
    let botId = "";
    let chatId = "";
    let engine: any;
    let model: string | undefined;
    let effort: string | undefined;
    let title: string | undefined;
    try {
      const parsed = JSON.parse(body);
      botId = parsed.botId;
      chatId = parsed.chatId;
      engine = parsed.engine;
      model = parsed.model;
      effort = parsed.effort;
      title = parsed.title;
    } catch {}
    if (!botId || !chatId) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "Missing botId or chatId" }));
      return;
    }
    const result = this.config.createSession?.(botId, chatId, engine, model, effort, title) ?? { ok: false, error: "Not supported" };
    res.writeHead(result.ok ? 200 : 400, { "Content-Type": "application/json" });
    res.end(JSON.stringify(result));
  }

  private async handleDeleteSession(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    let botId = url.searchParams.get("botId") ?? "";
    let chatId = url.searchParams.get("chatId") ?? "";
    let sessionId = url.searchParams.get("sessionId") ?? "";
    let deleteWorkspace = url.searchParams.get("deleteWorkspace") === "true";

    if (!botId || !chatId || !sessionId) {
      try {
        const body = await readBody(req);
        if (body) {
          const parsed = JSON.parse(body);
          if (parsed.botId) botId = parsed.botId;
          if (parsed.chatId) chatId = parsed.chatId;
          if (parsed.sessionId) sessionId = parsed.sessionId;
          if (parsed.deleteWorkspace !== undefined) deleteWorkspace = Boolean(parsed.deleteWorkspace);
        }
      } catch {}
    }

    if (!botId || !chatId || !sessionId) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "Missing botId, chatId, or sessionId" }));
      return;
    }

    const result = this.config.deleteSession?.(botId, chatId, sessionId, deleteWorkspace) ?? { ok: false, error: "Not supported" };
    res.writeHead(result.ok ? 200 : 400, { "Content-Type": "application/json" });
    res.end(JSON.stringify(result));
  }

  private async handleGetWorkspaces(res: ServerResponse, url: URL): Promise<void> {
    const botIdFilter = url.searchParams.get("botId");
    let workspaces = this.config.getAllWorkspaces?.() ?? [];
    if (botIdFilter) {
      workspaces = workspaces.filter((w: any) => w.botId === botIdFilter);
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, workspaces }));
  }

  private async handleGetWorkspaceFiles(res: ServerResponse, url: URL): Promise<void> {
    const wsPath = url.searchParams.get("path") ?? "";
    const subDir = url.searchParams.get("subDir") ?? "";
    if (!wsPath) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "Missing path parameter" }));
      return;
    }
    try {
      const files = this.config.getWorkspaceFiles?.(wsPath, subDir) ?? [];
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, path: wsPath, subDir, files }));
    } catch (err) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }));
    }
  }

  private async handleGetWorkspaceFileContent(res: ServerResponse, url: URL): Promise<void> {
    const wsPath = url.searchParams.get("path") ?? "";
    const filePath = url.searchParams.get("file") ?? "";
    if (!wsPath || !filePath) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "Missing path or file parameter" }));
      return;
    }
    try {
      const data = this.config.readWorkspaceFile?.(wsPath, filePath);
      if (!data) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "File not found" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, ...data, filePath }));
    } catch (err) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }));
    }
  }

  private async handleDeleteWorkspace(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    let wsPath = url.searchParams.get("path") ?? "";
    if (!wsPath) {
      try {
        const body = await readBody(req);
        if (body) {
          const parsed = JSON.parse(body);
          if (parsed.path) wsPath = parsed.path;
        }
      } catch {}
    }
    if (!wsPath) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "Missing path parameter" }));
      return;
    }
    try {
      const ok = this.config.deleteWorkspace?.(wsPath);
      res.writeHead(ok ? 200 : 400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok, message: ok ? "Workspace deleted" : "Failed to delete workspace" }));
    } catch (err) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }));
    }
  }
}

/** Merges query parameters with a JSON object body (body wins), so endpoints accept either style. */
async function readParams(req: IncomingMessage, url: URL): Promise<Map<string, string>> {
  const params = new Map<string, string>(url.searchParams);
  const body = await readBody(req);
  if (body.trim()) {
    try {
      const json = JSON.parse(body);
      if (json && typeof json === "object") {
        for (const [key, value] of Object.entries(json)) {
          if (value !== undefined && value !== null) params.set(key, String(value));
        }
      }
    } catch {}
  }
  return params;
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString("utf-8");
}
