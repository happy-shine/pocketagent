#!/usr/bin/env node

import { serializeError } from "./util/log-error.js";
import dns from "node:dns";
import net from "node:net";
dns.setDefaultResultOrder("ipv4first");
net.setDefaultAutoSelectFamily(false);

import { Command } from "commander";
import pino from "pino";
import { configWarnings, defaultConfigPath, loadConfig, resolveBots, resolveDataDir, syncPairingToConfig } from "./config/loader.js";
import { doctorReport, rotateLog } from "./cli/checks.js";
import { withoutAgentSessionVars } from "./engines/env.js";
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
  statSync,
  unlinkSync,
  openSync,
  closeSync,
} from "node:fs";
import { resolve, join } from "node:path";
import { homedir } from "node:os";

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
    return resolve(homedir(), ".pocketagent");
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

/** What is wrong with the config that the gateway starts with anyway; a bot without a token "starts" too. */
function readConfigWarnings(configPath?: string): string[] {
  try {
    return configWarnings(readFileSync(configPath ?? defaultConfigPath(), "utf-8"));
  } catch {
    return [];
  }
}

function printConfigWarnings(configPath?: string): void {
  const warnings = readConfigWarnings(configPath);
  if (warnings.length === 0) return;
  console.log("");
  for (const warning of warnings) console.log(`  ! ${warning}`);
  console.log("");
}

/** Removes the lock only if it is this process's: a gateway started meanwhile must keep its own. */
function releaseLock(lockPath: string): void {
  try {
    if (JSON.parse(readFileSync(lockPath, "utf-8")).pid === process.pid) unlinkSync(lockPath);
  } catch {}
}

function printBanner(): void {
  console.log("");
  console.log("  🎒 PocketAgent v0.1.0");
  console.log("  4-in-1 Gateway: Claude Code | Codex | Antigravity | Grok");
  console.log("  Channels: Telegram | Discord");
  console.log("");
}

function checkEngineClis(config: GatewayConfig): Array<{ name: string; binary: string; found: boolean; isDefault: boolean }> {
  const defaultEngine = config.defaultEngine ?? config.engine ?? config.engines.default ?? "claude";
  const engines = [
    { id: "claude", name: "Claude Code", binary: config.engines.claude.binary, flag: "--version" },
    { id: "codex", name: "Codex CLI", binary: config.engines.codex.binary, flag: "--version" },
    { id: "agy", name: "Antigravity", binary: config.engines.agy.binary, flag: "--help" },
    { id: "grok", name: "Grok CLI", binary: config.engines.grok.binary, flag: "--version" },
  ];
  return engines.map((eng) => ({
    name: eng.name,
    binary: eng.binary,
    found: spawnSync(eng.binary, [eng.flag], { stdio: "pipe", timeout: 5000 }).status === 0,
    isDefault: eng.id === defaultEngine,
  }));
}

/** Whether something listens on the gateway's port, without sending it anything. */
function portInUse(port: number): Promise<boolean> {
  return new Promise((done) => {
    const probe = net.createServer();
    probe.once("error", () => done(true));
    probe.once("listening", () => probe.close(() => done(false)));
    probe.listen(port, "127.0.0.1");
  });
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
  try {
    // Fails if the file is there: two `pa start` at the same moment both passed the check above
    writeFileSync(lockPath, JSON.stringify({ pid: process.pid, startedAt: Date.now() }), { flag: "wx" });
  } catch {
    console.error(`Another gateway is starting (${lockPath} was just created). Check with 'pa status'.`);
    process.exit(1);
  }
  printConfigWarnings(opts.config);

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
    releaseLock(lockPath);
    process.exit(exitCode);
  };
  const onSignal = () => {
    console.log("\nShutting down PocketAgent Gateway...");
    void shutdown(0, 4500); // `pa stop` kills the process after 5 s
  };

  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  // A closed terminal: without this the process just dies, leaving its lock and its engine processes behind
  if (process.platform !== "win32") process.on("SIGHUP", onSignal);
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

  let botCount = 0;
  try {
    botCount = resolveBots(loadConfig(opts.config)).length;
  } catch (err) {
    console.error(`Failed to load config: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }

  const logDir = getLogDir(dataDir);
  const outLog = join(logDir, "gateway.log");
  const errLog = join(logDir, "gateway.err");
  rotateLog(outLog);
  rotateLog(errLog);
  // What the failed start below quotes must be this start's output, not an old crash's
  let errLogStart = 0;
  try { errLogStart = statSync(errLog).size; } catch {}

  const out = openSync(outLog, "a");
  const err = openSync(errLog, "a");

  const child = spawn(
    process.argv[0],
    [process.argv[1], "start", "-f", ...(opts.config ? ["-c", opts.config] : [])],
    {
      detached: true,
      stdio: ["ignore", out, err, "ipc"],
      // Started from inside an agent's turn (asked to restart the gateway), this shell carries that session's
      // identity, which every CLI the new gateway starts would inherit
      env: withoutAgentSessionVars(),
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
        if (botCount === 0) {
          console.log("\n  ! No bots are configured yet. Add one in the dashboard or under bots: in the config file.");
        }
        printConfigWarnings(opts.config);
        resolve();
      }
    });

    child.on("exit", (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        console.error(`PocketAgent daemon failed to start (exit code: ${code}).`);
        if (existsSync(errLog)) {
          const errContent = readFileSync(errLog).subarray(errLogStart).toString("utf-8").trim();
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
  // An agent asked to restart the gateway runs this from inside one of its turns. Stopping the gateway ends that
  // turn's processes, this command among them, before it gets to the start: the gateway stayed down. So the
  // restart is handed to a process of its own, which the stop does not reach.
  if (process.env.POCKETAGENT_SESSION_ID) {
    // An agent's shell is started without the variables the bot tokens are read from. A gateway started from it
    // would come back with no bots, and under other bot ids, so nothing is stopped.
    const missing = readConfigWarnings(opts.config)
      .map((warning) => /^Environment variable (\S+) is not set/.exec(warning)?.[1])
      .filter((name): name is string => Boolean(name));
    if (missing.length > 0) {
      console.error(
        `Not restarting: ${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} not set in this shell (agents do not get the variables bot tokens are read from), ` +
          "so the gateway would come back without its bots. Ask the user to run `pa restart` in their own terminal.",
      );
      process.exitCode = 1;
      return;
    }
    const helper = spawn(process.argv[0], [process.argv[1], "restart", ...(opts.config ? ["-c", opts.config] : [])], {
      detached: true,
      stdio: "ignore",
      env: withoutAgentSessionVars(),
    });
    helper.unref();
    console.log("Restarting PocketAgent in the background; it is back in a few seconds. This turn ends with the restart.");
    return;
  }
  const dataDir = getDataDir(opts.config);
  const runningPid = getRunningPid(dataDir);
  if (runningPid) {
    await stopDaemon(dataDir);
  }
  await startDaemon(opts);
}

async function printStatus(configPath?: string): Promise<void> {
  const dataDir = getDataDir(configPath);
  const pid = getRunningPid(dataDir);
  if (!pid) {
    console.log("PocketAgent is not running");
    return;
  }
  let port = 18790;
  try { port = loadConfig(configPath).gateway.port; } catch {}
  console.log(`PocketAgent is running (PID: ${pid})`);
  console.log(`Dashboard: http://127.0.0.1:${port}`);
  // A running process says little: a bot with a wrong token is "running" too
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/status`, { signal: AbortSignal.timeout(2000) });
    const status = (await res.json()) as { bots?: Array<{ name: string; status: string; channel?: string; username?: string }> };
    const bots = status.bots ?? [];
    if (bots.length === 0) console.log("Bots: none configured");
    for (const bot of bots) {
      const online = bot.status === "online";
      console.log(`  ${online ? "✓" : "✗"} ${bot.name}${bot.username ? ` (@${bot.username})` : ""}: ${online ? "connected" : "not connected"}`);
    }
    if (bots.some((bot) => bot.status !== "online")) console.log(`See ${join(dataDir, "logs", "gateway.log")} for why.`);
  } catch {
    console.log("The gateway does not answer on that port yet (still starting?).");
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
      await printStatus(opts.config);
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
    process.exitCode = 1;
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
  .action(async (opts) => {
    await printStatus(opts.config);
  });

program
  .command("doctor")
  .description("Check health, installation and CLI engines")
  .option("-c, --config <path>", "Path to config file")
  .action(async (opts) => {
    printBanner();
    console.log("Running system & engine check...\n");

    const configPath = opts.config ?? defaultConfigPath();
    // Looking must not create anything: loadConfig writes a default config where there is none
    if (!existsSync(configPath)) {
      const report = doctorReport({ nodeVersion: process.version, configError: `${configPath} does not exist yet; \`pa start\` creates it`, configWarnings: [], engines: [], bots: [] });
      console.log(report.lines.join("\n"));
      process.exitCode = 1;
      return;
    }

    let report;
    try {
      const config = loadConfig(configPath);
      const pid = getRunningPid(resolveDataDir(config));
      const taken = await portInUse(config.gateway.port);
      report = doctorReport({
        nodeVersion: process.version,
        configWarnings: readConfigWarnings(configPath),
        engines: checkEngineClis(config),
        bots: resolveBots(config).map((bot) => ({ name: `${bot.name} (${bot.channel}, default engine ${bot.engine})`, hasToken: Boolean(bot.token || bot.discordToken) })),
        port: { number: config.gateway.port, state: !taken ? "free" : pid ? "gateway" : "taken" },
      });
    } catch (err) {
      report = doctorReport({ nodeVersion: process.version, configError: err instanceof Error ? err.message : String(err), configWarnings: [], engines: [], bots: [] });
    }
    console.log(report.lines.join("\n"));
    if (report.problems === 0) {
      console.log("\nAll good. Start with `pa start`.");
    } else {
      console.log(`\n${report.problems} problem${report.problems === 1 ? "" : "s"} to fix first (marked ✗).`);
      process.exitCode = 1;
    }
  });

program
  .command("pairing")
  .description("Manage access pairing codes")
  .argument("[action]", "list or approve", "list")
  .argument("[code]", "Pairing code to approve")
  .option("-c, --config <path>", "Path to config file")
  .option("-b, --bot <name>", "Bot name")
  .action(async (action, code, opts) => {
    const dataDir = getDataDir(opts.config);
    const config = loadConfig(opts.config);
    const bots = resolveBots(config);
    const targetBots = opts.bot ? bots.filter((b) => b.name === opts.bot) : bots;
    if (targetBots.length === 0) {
      console.error(opts.bot ? `No bot named "${opts.bot}". Bots: ${bots.map((b) => b.name).join(", ") || "none"}` : "No bots are configured");
      process.exitCode = 1;
      return;
    }
    if (action !== "list" && action !== "approve") {
      console.error(`Unknown action: ${action}. Use \`pa pairing list\` or \`pa pairing approve <code>\`.`);
      process.exitCode = 1;
      return;
    }

    if (action === "approve") {
      if (!code) {
        console.error("Provide a pairing code to approve: `pocketagent pairing approve <code>`");
        process.exitCode = 1;
        return;
      }
      // A running gateway does it itself: the approval applies at once and the chat is told. Without -b only,
      // as the gateway looks the code up across all bots.
      if (!opts.bot && getRunningPid(dataDir)) {
        try {
          const res = await fetch(`http://127.0.0.1:${config.gateway.port}/api/pairings/approve`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ code }),
            signal: AbortSignal.timeout(5000),
          });
          const answer = (await res.json()) as { ok?: boolean; senderId?: string; botName?: string; error?: string };
          if (answer.ok) {
            console.log(`Approved pairing code ${code} for user ${answer.senderId} (bot: ${answer.botName})`);
            return;
          }
          if (res.status === 400) {
            console.error(`Pairing code ${code} not found or already approved/expired.`);
            process.exitCode = 1;
            return;
          }
        } catch (err) {
          // No answer in time is not "no gateway": it may have taken the code already, and the files below would
          // then say it does not exist
          if (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")) {
            console.error(`The gateway did not answer in time. The code may have been approved all the same: check with \`pa pairing list\`.`);
            process.exitCode = 1;
            return;
          }
          // The gateway cannot be reached; the files below are what it reads when it can
        }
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

          if (result.groupId) {
            const groupsPath = join(dataDir, "credentials", bot.botId, "telegram-groups.json");
            let groups: Record<string, { enabled: boolean; allowFrom?: string[] }> = {};
            if (existsSync(groupsPath)) {
              try { groups = JSON.parse(readFileSync(groupsPath, "utf-8")).groups ?? {}; } catch {}
            }
            groups[result.groupId] = { enabled: true };
            writeFileSync(groupsPath, JSON.stringify({ groups }, null, 2));
          }

          approvedBotName = bot.name;
          approvedSenderId = result.senderId;
          approvedChatId = result.groupId;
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
        process.exitCode = 1;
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
        // Approving also opens the chat the code was asked for in, so say which one that is
        const where = p.chatId && p.chatId !== p.senderId ? ` | Chat: ${p.chatId}` : "";
        const minutes = Math.max(0, Math.round((p.expiresAt - Date.now()) / 60_000));
        console.log(`  • [${botName}] Code: ${p.code} | User: ${p.senderName} (${p.senderId}) | Channel: ${p.channelType}${where} | expires in ${minutes} min`);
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
