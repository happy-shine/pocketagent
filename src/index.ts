#!/usr/bin/env node

import { serializeError } from "./util/log-error.js";
import dns from "node:dns";
import net from "node:net";
dns.setDefaultResultOrder("ipv4first");
net.setDefaultAutoSelectFamily(false);

import { Command } from "commander";
import pino from "pino";
import { defaultConfigPath, loadConfig, resolveBots, resolveDataDir, syncPairingToConfig } from "./config/loader.js";
import type { GatewayConfig } from "./config/types.js";
import { Gateway } from "./gateway/gateway.js";
import { PairingManager } from "./auth/pairing.js";
import { SkillRegistry } from "./skills/index.js";
import { startedAfter } from "./util/process.js";
import { spawn, spawnSync } from "node:child_process";
import {
  writeFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  unlinkSync,
  openSync,
  closeSync,
} from "node:fs";
import { resolve, join } from "node:path";

const program = new Command();

program
  .name("pocketagent")
  .alias("pa")
  .description("Unified Gateway bridging chat platforms to Claude Code, Codex, Antigravity (agy), and Grok CLI engines")
  .version("0.1.0");

function getDataDir(configPath?: string): string {
  try {
    return resolveDataDir(loadConfig(configPath));
  } catch {
    return resolve(process.env.HOME ?? "~", ".pocketagent");
  }
}

function getLogDir(dataDir: string): string {
  const logDir = join(dataDir, "logs");
  mkdirSync(logDir, { recursive: true });
  return logDir;
}

function isPidRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function getRunningPid(dataDir: string): number | null {
  const lockPath = join(dataDir, "gateway.lock");
  if (!existsSync(lockPath)) return null;
  try {
    const lockData = JSON.parse(readFileSync(lockPath, "utf-8"));
    // A lock left behind by a crash or reboot may name a PID that some other program has by now
    if (isPidRunning(lockData.pid) && !startedAfter(lockData.pid, lockData.startedAt)) return lockData.pid;
    try { unlinkSync(lockPath); } catch {}
    return null;
  } catch {
    try { unlinkSync(lockPath); } catch {}
    return null;
  }
}

function printBanner(): void {
  console.log("");
  console.log("  🎒 PocketAgent v0.1.0");
  console.log("  4-in-1 Gateway: Claude Code | Codex | Antigravity | Grok");
  console.log("  Channels: Telegram | Discord");
  console.log("");
}

function checkEngineClis(config: GatewayConfig): void {
  const engines = [
    { name: "Claude Code", binary: config.engines.claude.binary, flag: "--version" },
    { name: "Codex CLI", binary: config.engines.codex.binary, flag: "--version" },
    { name: "Antigravity (agy)", binary: config.engines.agy.binary, flag: "--help" },
    { name: "Grok CLI", binary: config.engines.grok.binary, flag: "--version" },
  ];

  for (const eng of engines) {
    const res = spawnSync(eng.binary, [eng.flag], { stdio: "pipe", timeout: 3000 });
    if (res.status === 0) {
      console.log(`  ✓ ${eng.name} found (${eng.binary})`);
    } else {
      console.log(`  - ${eng.name} not found or inactive (${eng.binary})`);
    }
  }
}

async function startForeground(opts: { config?: string }): Promise<void> {
  printBanner();
  const config = loadConfig(opts.config);
  const dataDir = getDataDir(opts.config);

  const existingPid = getRunningPid(dataDir);
  if (existingPid) {
    console.error(`Gateway is already running (PID: ${existingPid})`);
    console.error(`Use 'pa stop' to stop it before running in the foreground.`);
    process.exit(1);
  }

  mkdirSync(dataDir, { recursive: true });
  const lockPath = join(dataDir, "gateway.lock");
  writeFileSync(lockPath, JSON.stringify({ pid: process.pid, startedAt: Date.now() }));

  const log = pino({
    level: config.gateway.logLevel,
    serializers: { err: serializeError, error: serializeError },
    transport:
      config.gateway.logFormat === "pretty"
        // The daemon's output goes to gateway.log, where colour codes would only be noise
        ? { target: "pino-pretty", options: { colorize: Boolean(process.stdout.isTTY) } }
        : undefined,
  });

  const gateway = new Gateway(config, log, opts.config ?? defaultConfigPath());

  let shuttingDown = false;
  // The lock goes last, so that no second gateway starts while this one still holds the port and its bots
  const shutdown = async (exitCode: number, timeoutMs: number) => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      await Promise.race([gateway.stop(), new Promise((resolve) => setTimeout(resolve, timeoutMs))]);
    } catch (err) {
      console.error("Error while shutting down:", err);
    }
    try { unlinkSync(lockPath); } catch {}
    process.exit(exitCode);
  };
  const onSignal = () => {
    console.log("\nShutting down PocketAgent Gateway...");
    void shutdown(0, 4500); // `pa stop` kills the process after 5 s
  };

  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  // Whoever read the output is gone (a closed terminal, `| head`); the gateway goes on without it
  for (const stream of [process.stdout, process.stderr]) stream.on("error", () => {});
  process.on("uncaughtException", (err) => {
    if (shuttingDown) return;
    console.error("Uncaught exception:", err);
    // Also ends the engine processes, which would otherwise be left running
    void shutdown(1, 3000);
  });
  // One failed background call (a chat API request, say) is no reason to take every bot down
  process.on("unhandledRejection", (reason) => {
    log.error({ err: reason instanceof Error ? reason : new Error(String(reason)) }, "Unhandled promise rejection");
  });

  try {
    const syncedSkills = SkillRegistry.getInstance().sync();
    if (syncedSkills.length > 0) {
      log.info(
        { count: syncedSkills.length, skills: syncedSkills.map((s) => s.name) },
        "Synchronized custom skills across Claude, Codex, AGY, and Grok",
      );
    }
  } catch (err) {
    log.warn({ error: err instanceof Error ? err.message : String(err) }, "Failed to synchronize custom skills");
  }

  try {
    await gateway.start();
  } catch (err) {
    console.error(`Could not start the gateway: ${err instanceof Error ? err.message : String(err)}`);
    await shutdown(1, 3000);
  }
  // `pa start` may have stopped waiting (or been closed) by now; telling it then would throw and end the gateway
  if (process.send && process.connected) {
    try {
      process.send({ type: "ready" }, () => {});
      process.disconnect?.();
    } catch {}
  }
}

async function startDaemon(opts: { config?: string }): Promise<void> {
  const dataDir = getDataDir(opts.config);
  const runningPid = getRunningPid(dataDir);
  if (runningPid) {
    console.log(`PocketAgent is already running (PID: ${runningPid})`);
    console.log(`Use 'pa restart' to restart or 'pa stop' to stop.`);
    return;
  }

  try {
    loadConfig(opts.config);
  } catch (err) {
    console.error(`Failed to load config: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }

  const logDir = getLogDir(dataDir);
  const outLog = join(logDir, "gateway.log");
  const errLog = join(logDir, "gateway.err");

  const out = openSync(outLog, "a");
  const err = openSync(errLog, "a");

  const child = spawn(
    process.argv[0],
    [process.argv[1], "start", "-f", ...(opts.config ? ["-c", opts.config] : [])],
    {
      detached: true,
      stdio: ["ignore", out, err, "ipc"],
      env: { ...process.env },
    }
  );

  closeSync(out);
  closeSync(err);

  await new Promise<void>((resolve) => {
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        child.unref();
        // An open channel would keep this command waiting for as long as the daemon takes to connect its bots
        if (child.connected) child.disconnect();
        console.log(`PocketAgent daemon is still starting in the background (PID: ${child.pid})`);
        console.log(`Logs: ${outLog}`);
        resolve();
      }
    }, 10000);

    child.on("message", (msg: { type?: string }) => {
      if (msg?.type === "ready" && !settled) {
        settled = true;
        clearTimeout(timer);
        child.unref();
        let port = 18790;
        try { port = loadConfig(opts.config).gateway.port; } catch {}
        console.log(`PocketAgent daemon started in background (PID: ${child.pid})`);
        console.log(`Dashboard: http://127.0.0.1:${port}`);
        console.log(`Logs: ${outLog}`);
        resolve();
      }
    });

    child.on("exit", (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        console.error(`PocketAgent daemon failed to start (exit code: ${code}).`);
        if (existsSync(errLog)) {
          const errContent = readFileSync(errLog, "utf-8").trim();
          if (errContent) {
            const lines = errContent.split("\n");
            const lastLines = lines.slice(-10).join("\n");
            console.error(`\nError details:\n${lastLines}\n`);
          }
        }
        console.error(`Check error log: ${errLog}`);
        process.exit(1);
      }
    });
  });
}

async function stopDaemon(dataDir: string): Promise<boolean> {
  const runningPid = getRunningPid(dataDir);
  if (!runningPid) {
    console.log("PocketAgent is not running");
    return false;
  }
  console.log(`Stopping PocketAgent (PID: ${runningPid})...`);
  try { process.kill(runningPid, "SIGTERM"); } catch {}
  const start = Date.now();
  while (isPidRunning(runningPid) && Date.now() - start < 5000) {
    await new Promise((r) => setTimeout(r, 200));
  }
  if (isPidRunning(runningPid)) {
    try { process.kill(runningPid, "SIGKILL"); } catch {}
  }
  const lockPath = join(dataDir, "gateway.lock");
  try { unlinkSync(lockPath); } catch {}
  console.log(`Stopped PocketAgent (PID: ${runningPid})`);
  return true;
}

async function restartDaemon(opts: { config?: string }): Promise<void> {
  const dataDir = getDataDir(opts.config);
  const runningPid = getRunningPid(dataDir);
  if (runningPid) {
    await stopDaemon(dataDir);
  }
  await startDaemon(opts);
}

function printStatus(configPath?: string): void {
  const dataDir = getDataDir(configPath);
  const pid = getRunningPid(dataDir);
  if (pid) {
    let port = 18790;
    try { port = loadConfig(configPath).gateway.port; } catch {}
    console.log(`PocketAgent is active in background (PID: ${pid})`);
    console.log(`Dashboard: http://127.0.0.1:${port}`);
  } else {
    console.log("PocketAgent is not running");
  }
}

program
  .command("start")
  .description("Start the PocketAgent gateway (daemon by default, use -f for foreground)")
  .option("-f, --foreground", "Run in foreground with real-time log output")
  .option("-c, --config <path>", "Path to config file")
  .action(async (opts) => {
    if (opts.foreground) {
      await startForeground(opts);
    } else {
      await startDaemon(opts);
    }
  });

program
  .command("daemon")
  .description("Manage the PocketAgent background daemon")
  .argument("[action]", "start, stop, restart, or status", "start")
  .option("-c, --config <path>", "Path to config file")
  .action(async (action, opts) => {
    const dataDir = getDataDir(opts.config);

    if (action === "status") {
      printStatus(opts.config);
      return;
    }

    if (action === "stop") {
      await stopDaemon(dataDir);
      return;
    }

    if (action === "restart") {
      await restartDaemon(opts);
      return;
    }

    if (action === "start") {
      await startDaemon(opts);
      return;
    }

    console.error(`Unknown action: ${action}. Available actions: start, stop, restart, status`);
  });

program
  .command("stop")
  .description("Stop running PocketAgent daemon")
  .option("-c, --config <path>", "Path to config file")
  .action(async (opts) => {
    const dataDir = getDataDir(opts.config);
    await stopDaemon(dataDir);
  });

program
  .command("restart")
  .description("Restart running PocketAgent daemon")
  .option("-c, --config <path>", "Path to config file")
  .action(async (opts) => {
    await restartDaemon(opts);
  });

program
  .command("status")
  .description("Check running status")
  .option("-c, --config <path>", "Path to config file")
  .action((opts) => {
    printStatus(opts.config);
  });

program
  .command("doctor")
  .description("Check health, installation and CLI engines")
  .option("-c, --config <path>", "Path to config file")
  .action((opts) => {
    printBanner();
    console.log("Running system & engine check...\n");
    console.log(`  Node.js version: ${process.version}`);

    try {
      const config = loadConfig(opts.config);
      console.log("  ✓ Config file parsed successfully\n");
      console.log("Detecting CLI Engines:");
      checkEngineClis(config);

      console.log("\nConfigured Bots:");
      const bots = resolveBots(config);
      for (const b of bots) {
        console.log(`  • ${b.name} (Default Engine: ${b.engine.toUpperCase()})`);
      }
    } catch (err) {
      console.error(`  ✗ Failed to read config: ${err instanceof Error ? err.message : String(err)}`);
    }
    console.log("\nReady to run: `pocketagent start` or `pa start`");
  });

program
  .command("pairing")
  .description("Manage access pairing codes")
  .argument("[action]", "list or approve", "list")
  .argument("[code]", "Pairing code to approve")
  .option("-c, --config <path>", "Path to config file")
  .option("-b, --bot <name>", "Bot name")
  .action((action, code, opts) => {
    const dataDir = getDataDir(opts.config);
    const config = loadConfig(opts.config);
    const bots = resolveBots(config);
    const targetBots = opts.bot ? bots.filter((b) => b.name === opts.bot) : bots;
    if (targetBots.length === 0) {
      console.error("No matching bot found");
      return;
    }

    if (action === "approve") {
      if (!code) {
        console.error("Provide a pairing code to approve: `pocketagent pairing approve <code>`");
        return;
      }
      let approvedBotName: string | undefined;
      let approvedSenderId: string | undefined;
      let approvedChatId: string | undefined;

      for (const bot of targetBots) {
        const pairingPath = join(dataDir, "credentials", bot.botId, "telegram-pairing.json");
        const pm = new PairingManager(pairingPath);
        const result = pm.approve(code);
        if (result) {
          const allowPath = join(dataDir, "credentials", bot.botId, "telegram-allowFrom.json");
          let list: string[] = [];
          if (existsSync(allowPath)) {
            try { list = JSON.parse(readFileSync(allowPath, "utf-8")).allowFrom ?? []; } catch {}
          }
          if (!list.includes(result.senderId)) {
            list.push(result.senderId);
            writeFileSync(allowPath, JSON.stringify({ allowFrom: list }, null, 2));
          }

          if (result.chatId && result.chatId !== result.senderId) {
            const groupsPath = join(dataDir, "credentials", bot.botId, "telegram-groups.json");
            let groups: Record<string, { enabled: boolean; allowFrom?: string[] }> = {};
            if (existsSync(groupsPath)) {
              try { groups = JSON.parse(readFileSync(groupsPath, "utf-8")).groups ?? {}; } catch {}
            }
            groups[result.chatId] = { enabled: true };
            writeFileSync(groupsPath, JSON.stringify({ groups }, null, 2));
          }

          approvedBotName = bot.name;
          approvedSenderId = result.senderId;
          approvedChatId = result.chatId;
          break;
        }
      }

      if (approvedSenderId) {
        const cfgPath = opts.config ?? defaultConfigPath();
        const synced = syncPairingToConfig(cfgPath, approvedBotName!, approvedSenderId, approvedChatId);
        console.log(`Approved pairing code ${code} for user ${approvedSenderId} (bot: ${approvedBotName})`);
        if (synced) {
          console.log(`✓ Automatically synchronized allowlist and groups to config.yaml`);
        }
      } else {
        console.error(`Pairing code ${code} not found or already approved/expired.`);
      }
      return;
    }

    const allPending: Array<{ botName: string; p: any }> = [];
    for (const bot of targetBots) {
      const pairingPath = join(dataDir, "credentials", bot.botId, "telegram-pairing.json");
      const pm = new PairingManager(pairingPath);
      for (const p of pm.listPending()) {
        allPending.push({ botName: bot.name, p });
      }
    }

    if (allPending.length === 0) {
      console.log("No pending pairing requests");
    } else {
      console.log("Pending pairing requests:");
      for (const { botName, p } of allPending) {
        console.log(`  • [${botName}] Code: ${p.code} | User: ${p.senderName} (${p.senderId}) | Channel: ${p.channelType}`);
      }
    }
  });

program
  .command("skills [action] [name]")
  .description("Manage custom skills interoperability across Claude, Codex, AGY, and Grok (list, sync, new)")
  .option("-d, --description <desc>", "Description for new skill")
  .action(async (action = "list", name, opts) => {
    const registry = SkillRegistry.getInstance();
    const act = (action || "list").toLowerCase();

    if (act === "sync") {
      console.log("Synchronizing custom skills across Claude, Codex, AGY, and Grok...");
      const skills = registry.sync();
      console.log(`\n✓ Synchronized ${skills.length} skills (Hub: ${registry.hubDir}):`);
      for (const s of skills) {
        const agy = s.synced.agy ? "✓ AGY" : "✗ AGY";
        const claude = s.synced.claude ? "✓ Claude" : "✗ Claude";
        const codex = s.synced.codex ? "✓ Codex" : "✗ Codex";
        const grok = s.synced.grok ? "✓ Grok" : "✗ Grok";
        console.log(`  • ${s.name} [${claude} | ${codex} | ${agy} | ${grok}]`);
      }
      return;
    }

    if (act === "new") {
      if (!name) {
        console.error("Error: Skill name is required. Example: pa skills new my-skill -d 'Description'");
        process.exit(1);
      }
      const desc = opts.description || `Custom skill for ${name}`;
      try {
        const created = registry.createSkill(name, desc);
        console.log(`✓ Created new skill: ${created.name}`);
        console.log(`  Location: ${created.dir}`);
        console.log(`  Definition: ${created.skillMdPath}`);
        console.log(`  Synchronized to Claude, Codex, AGY, and Grok successfully.`);
      } catch (err) {
        console.error("Failed to create skill:", err instanceof Error ? err.message : String(err));
        process.exit(1);
      }
      return;
    }

    // Default: list
    const skills = registry.list();
    if (skills.length === 0) {
      console.log(`No custom skills found in ${registry.hubDir}`);
      console.log(`Use 'pa skills sync' to ingest existing skills from Claude/AGY/Codex/Grok or 'pa skills new <name>' to create one.`);
      return;
    }

    console.log(`Custom skills (${skills.length} loaded, Hub: ${registry.hubDir}):\n`);
    for (const s of skills) {
      const agy = s.synced.agy ? "✓ AGY" : "✗ AGY";
      const claude = s.synced.claude ? "✓ Claude" : "✗ Claude";
      const codex = s.synced.codex ? "✓ Codex" : "✗ Codex";
      const grok = s.synced.grok ? "✓ Grok" : "✗ Grok";
      console.log(`• ${s.name} [${claude} | ${codex} | ${agy} | ${grok}]`);
      if (s.description) {
        console.log(`  ${s.description}`);
      }
      if (s.scripts.length > 0) {
        console.log(`  Scripts: ${s.scripts.join(", ")}`);
      }
      console.log(`  Path: ${s.dir}\n`);
    }
  });

program
  .command("dashboard")
  .alias("ui")
  .alias("web")
  .description("Open the PocketAgent web dashboard and hot-config UI in your browser")
  .option("-c, --config <path>", "Path to config file")
  .action((opts) => {
    let port = 18790;
    try {
      port = loadConfig(opts.config).gateway.port;
    } catch {}
    const url = `http://127.0.0.1:${port}`;
    console.log(`\n  ⚡ PocketAgent Dashboard: ${url}\n`);

    const dataDir = getDataDir(opts.config);
    const pid = getRunningPid(dataDir);
    if (!pid) {
      console.log(`  Note: Gateway is not currently running. Start it with 'pa start' to access the dashboard.`);
    }

    // `start` is part of cmd.exe rather than a program; its first quoted argument is a window title
    const [openCmd, openArgs]: [string, string[]] = process.platform === "darwin"
      ? ["open", [url]]
      : process.platform === "win32"
        ? ["cmd", ["/c", "start", "", url]]
        : ["xdg-open", [url]];
    const opener = spawn(openCmd, openArgs, { detached: true, stdio: "ignore" });
    // A missing opener (a server without a desktop) is reported as an event, which would otherwise end the command
    opener.on("error", () => console.log(`  Open ${url} in your browser.`));
    opener.on("spawn", () => console.log(`  Opened in default browser.`));
    opener.unref();
  });

program.parse();
