import { describe, it, expect, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import pino from "pino";
import { BotInstance } from "../bot/bot-instance.js";
import { PairingManager } from "../auth/pairing.js";
import { parseConfig, resolveBots, syncPairingToConfig } from "../config/loader.js";
import type { ChannelAdapter, CommandHandler, InboundMessage, MessageHandler, OutboundMessage } from "../channels/types.js";
import type { ResolvedBotConfig } from "../config/types.js";

function createMockDiscordChannel() {
  const sent: OutboundMessage[] = [];
  const commands = new Map<string, CommandHandler>();
  const callbacks = new Map<string, (ctx: any) => Promise<void>>();
  let onMsg: MessageHandler | undefined;

  const adapter: ChannelAdapter = {
    type: "discord",
    username: "atri#7731",
    async start() {},
    async stop() {},
    onMessage(handler) {
      onMsg = handler;
    },
    onCommand(cmd, handler) {
      commands.set(cmd, handler);
    },
    onCallback(prefix, handler) {
      callbacks.set(prefix, handler);
    },
    async send(msg) {
      sent.push(msg);
      return `out-${sent.length}`;
    },
  };

  return {
    adapter,
    sent,
    commands,
    callbacks,
    deliverMessage: async (msg: InboundMessage) => {
      await onMsg?.(msg);
    },
  };
}

function makeBot(dataDir: string, overrides: Partial<ResolvedBotConfig> = {}) {
  const gatewayConfig = parseConfig('defaultEngine: "claude"\n');
  const base = resolveBots(
    parseConfig(`
bots:
  - name: "atri-discord"
    channel: discord
    token: "MTU0Nzk3OTQyNzI0MDIyMjc3MA.fake.sig"
    dmPolicy: pairing
    groupPolicy: pairing
    allowFrom:
      - "owner-1"
    groups:
      "guild-chan-allowed": true
`),
  )[0];

  const botConfig: ResolvedBotConfig = { ...base, ...overrides, token: undefined, discordToken: undefined };
  const engineManager = {
    sendMessage: vi.fn(async function* () {
      yield { type: "result", result: "hello from engine", isError: false };
    }),
    getWorkspaceDir: () => undefined,
    getMemoryDir: () => undefined,
    release: vi.fn(),
    isBusy: () => false,
    supportsSteer: () => false,
    sendControl: vi.fn(() => false),
    getCapabilities: vi.fn(async () => ({ models: [], efforts: [], supportsEffort: false })),
  } as any;

  const messageStore = {
    getRecent: () => [],
    advanceCursor: () => {},
    advanceCursorToLatest: () => {},
  } as any;

  const bot = new BotInstance({
    botConfig,
    gatewayConfig,
    engineManager,
    messageStore,
    dataDir,
    log: pino({ level: "silent" }),
  });

  const mock = createMockDiscordChannel();
  (bot as any).registerCommands(mock.adapter);
  (bot as any).registerCallbacks(mock.adapter, "discord");
  mock.adapter.onMessage((m) => (bot as any).handleMessage(m, mock.adapter));

  return { bot, mock, engineManager };
}

describe("Discord DM pairing & privilege separation", () => {
  it("approving a guild channel pairing NEVER grants the group sender DM access", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pa-dm-sec-"));
    try {
      const cfgPath = join(dir, "config.yaml");
      writeFileSync(
        cfgPath,
        [
          "bots:",
          '  - name: "atri-discord"',
          "    channel: discord",
          '    token: "MTU0Nzk3OTQyNzI0MDIyMjc3MA.fake.sig"',
          "    dmPolicy: pairing",
          "    groupPolicy: pairing",
          "    allowFrom:",
          '      - "owner-1"',
          "    groups:",
          '      "guild-chan-allowed": true',
          "",
        ].join("\n"),
      );

      const { bot, mock, engineManager } = makeBot(dir);

      // 1. Group member "member-bob" speaks in an unpaired guild channel "guild-chan-new"
      await mock.deliverMessage({
        channelType: "discord",
        chatId: "guild-chan-new",
        senderId: "member-bob",
        senderName: "Bob",
        messageId: "m1",
        text: "hello atri",
        isGroup: true,
        timestamp: 1700000000,
        raw: {},
      });

      expect(mock.sent).toHaveLength(1);
      expect(mock.sent[0].text).toContain("Your pairing code is:");
      const pending = bot.getPendingPairings();
      expect(pending).toHaveLength(1);
      expect(pending[0].isGroup).toBe(true);

      // 2. Owner approves that guild channel pairing code
      const approved = bot.approvePairing(pending[0].code);
      expect(approved).toEqual({
        senderId: "member-bob",
        chatId: "guild-chan-new",
        channelType: "discord",
        isGroup: true,
      });
      syncPairingToConfig(cfgPath, "atri-discord", approved!.senderId, approved!.chatId, approved!.isGroup);

      // Verify: guild channel is enabled, but member-bob is NOT in allowFrom (runtime OR config.yaml)!
      expect(bot.getRuntimeGroups()["guild-chan-new"]?.enabled).toBe(true);
      expect(bot.getAllowFrom()).toEqual(["owner-1"]);
      expect(bot.canManageCron("member-bob", "guild-chan-new", true)).toBe(false);

      const savedYaml = readFileSync(cfgPath, "utf-8");
      expect(savedYaml).toContain("guild-chan-new");
      expect(savedYaml).not.toContain("member-bob");

      // 3. Now member-bob tries to DM the Discord bot directly (Discord DM channelId !== senderId)
      mock.sent.length = 0;
      await mock.deliverMessage({
        channelType: "discord",
        chatId: "dm-channel-999",
        senderId: "member-bob",
        senderName: "Bob",
        messageId: "m2",
        text: "你好",
        isGroup: false,
        timestamp: 1700000010,
        raw: {},
      });

      // Must be BLOCKED with a DM pairing challenge; engine must NOT run!
      expect(engineManager.sendMessage).not.toHaveBeenCalled();
      expect(mock.sent).toHaveLength(1);
      expect(mock.sent[0].text).toContain("Your pairing code is:");

      const dmPending = bot.getPendingPairings();
      expect(dmPending).toHaveLength(1);
      expect(dmPending[0].isGroup).toBe(false);

      // 4. Approving the DM pairing code authorizes member-bob in allowFrom WITHOUT polluting groups with dm-channel-999
      const dmApproved = bot.approvePairing(dmPending[0].code);
      expect(dmApproved?.isGroup).toBe(false);
      syncPairingToConfig(cfgPath, "atri-discord", dmApproved!.senderId, dmApproved!.chatId, dmApproved!.isGroup);

      expect(bot.getAllowFrom()).toContain("member-bob");
      expect(bot.getRuntimeGroups()["dm-channel-999"]).toBeUndefined();
      const savedYamlAfterDm = readFileSync(cfgPath, "utf-8");
      expect(savedYamlAfterDm).toContain("member-bob");
      expect(savedYamlAfterDm).not.toContain("dm-channel-999");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("blocks /help, /stop, /status, /new, and button callbacks in unpaired DMs and issues pairing challenges", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pa-dm-cmd-"));
    try {
      const { bot, mock, engineManager } = makeBot(dir);

      const unpairedDm = (text = ""): InboundMessage => ({
        channelType: "discord",
        chatId: "dm-stranger-chan",
        senderId: "stranger-42",
        senderName: "Stranger",
        messageId: "m-cmd",
        text,
        isGroup: false,
        timestamp: 1700000100,
        raw: {},
      });

      for (const cmd of ["help", "stop", "status", "new", "engine", "memory"]) {
        mock.sent.length = 0;
        const handler = mock.commands.get(cmd)!;
        await handler(unpairedDm());
        expect(mock.sent).toHaveLength(1);
        expect(mock.sent[0].text).toContain("Your pairing code is:");
      }

      // Button callback from unpaired DM must NOT switch engine
      const editSpy = vi.fn();
      await mock.callbacks.get("engine")!({
        data: "engine:codex",
        chatId: "dm-stranger-chan",
        senderId: "stranger-42",
        senderName: "Stranger",
        isGroup: false,
        editMessageText: editSpy,
      });
      expect(editSpy).not.toHaveBeenCalled();
      expect(bot.getSessionManager().list("dm-stranger-chan")).toHaveLength(0);
      expect(engineManager.sendMessage).not.toHaveBeenCalled();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps simultaneous DM and group pairing requests from the same user separate", () => {
    const pm = new PairingManager();
    const grp = pm.challenge("u1", "Alice", "discord", "guild-chan-1", true);
    const dm = pm.challenge("u1", "Alice", "discord", "dm-chan-1", false);
    expect(grp.code).not.toBe(dm.code);
    expect(grp.isGroup).toBe(true);
    expect(dm.isGroup).toBe(false);
  });
});
