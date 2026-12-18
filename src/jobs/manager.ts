import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import type { Logger } from "pino";
import { engineEnv } from "../engines/env.js";
import { startedAfter } from "../util/process.js";
import { logSize, readLastLogLine, readLogTail } from "./log.js";
import type { JobStore } from "./store.js";
import {
  isJobActive,
  type BackgroundJob,
  type JobCallbackState,
  type JobCancelSource,
  type JobInput,
  type JobSettings,
  type JobStatus,
  type JobStopReason,
} from "./types.js";

const MAX_COMMAND_CHARS = 20_000;
const MAX_TITLE_CHARS = 80;
const KILL_GRACE_MS = 5000;
// A runaway command would otherwise write until the disk is full
export const MAX_LOG_BYTES = 1024 ** 3;
// The time between two checks counts as running time up to this many poll intervals: after a longer gap the
// machine was asleep, and the job with it
const MAX_ACTIVE_GAP_POLLS = 5;
// How often the running time is saved while nothing else about the jobs changes
const ACTIVE_SAVE_MS = 60_000;
// Waits before a result that could not be handed over is tried again; after the last one it counts as failed
const CALLBACK_RETRY_DELAYS_MS = [60_000, 5 * 60_000, 30 * 60_000];
const SHELL = existsSync("/bin/bash") ? "/bin/bash" : "/bin/sh";

/** Called when a job reaches a final state; resolves to whether its conversation was told. */
export type JobFinishHandler = (job: BackgroundJob) => Promise<JobCallbackState>;

export interface JobManagerOptions {
  store: JobStore;
  log: Logger;
  getSettings: () => JobSettings;
  onFinish: JobFinishHandler;
  // Log size at which a job is stopped; MAX_LOG_BYTES unless given
  maxLogBytes?: number;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Signals the job's whole process group, so commands it started go down with it. */
function signalGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch {}
}

/** Whether anything the job started is still running, even if the shell that started it is gone. */
function groupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** How a job ends that the gateway stopped. To its chat, one stopped for its output failed like any other. */
function stoppedStatus(reason: JobStopReason): JobStatus {
  return reason === "output-limit" ? "failed" : reason;
}

function formatSize(bytes: number): string {
  const units = ["bytes", "KiB", "MiB", "GiB"];
  let unit = 0;
  while (bytes >= 1024 && unit < units.length - 1) {
    bytes /= 1024;
    unit += 1;
  }
  return `${Math.round(bytes * 10) / 10} ${units[unit]}`;
}

/**
 * Runs long shell commands for the agent, outside its turn. Each job is a detached process group that writes
 * its output to a log file and its exit code to a file of its own, so a job keeps running across gateway
 * restarts and is picked up again afterwards. When a job ends, `onFinish` hands the result back to the
 * conversation that started it.
 */
export class JobManager {
  private jobs = new Map<string, BackgroundJob>();
  private seqs: Record<string, number>;
  private timer?: ReturnType<typeof setInterval>;
  private started = false;
  private log: Logger;
  // Jobs whose result is being reported right now
  private notifying = new Set<string>();
  // When a result that could not be handed over is tried next, by job id
  private callbackRetryAt = new Map<string, number>();
  // Jobs whose shell this process has seen running. Only for those is a process group with the shell's number
  // known to be the job's: after a reboot the number may belong to anything.
  private seenAlive = new Set<string>();
  private lastTickAt = Date.now();
  private lastActiveSaveAt = Date.now();

  constructor(private opts: JobManagerOptions) {
    this.log = opts.log.child({ module: "jobs" });
    const data = opts.store.load();
    this.seqs = data.seqs;
    for (const job of data.jobs) this.jobs.set(job.id, job);
  }

  start(): void {
    this.started = true;
    const now = Date.now();
    this.lastTickAt = now;
    for (const job of this.jobs.values()) {
      // Jobs that kept running while the gateway was down, or ended meanwhile
      if (job.status === "running") {
        this.disownReusedPid(job);
        // How long the gateway was down is not known to have been running time; it counts like one long gap
        this.countActiveTime(job, (job.startedAt ?? now) + (job.activeMs ?? 0), now);
        // Stopped just before the gateway went down: finish the job off
        if (job.stopReason) this.terminate(job, job.stopReason);
        this.check(job);
      }
      // Results whose follow-up was cut off by a restart
      else if (job.callback === "pending") this.notify(job);
    }
    this.pump();
    this.timer = setInterval(() => this.tick(), this.opts.getSettings().pollIntervalMs);
    this.timer.unref();
  }

  /** Stops watching. Running jobs keep going and are picked up again on the next start. */
  stop(): void {
    if (this.started && this.list({ activeOnly: true }).some((j) => j.status === "running")) this.persist();
    this.started = false;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  refresh(): void {
    this.pump();
  }

  /**
   * Reports results that could not be reported before, because the bot was not connected. That includes the
   * ones given up on meanwhile: the bot coming back is the chance they were waiting for.
   */
  retryPending(botId: string): void {
    if (!this.started) return;
    for (const job of this.list({ botId })) {
      if (isJobActive(job)) continue;
      const gaveUp = job.callback === "failed" && (job.callbackAttempts ?? 0) > CALLBACK_RETRY_DELAYS_MS.length;
      if (job.callback !== "pending" && !gaveUp) continue;
      job.callback = "pending";
      job.callbackAttempts = 0;
      this.notify(job);
    }
  }

  settings(): JobSettings {
    return this.opts.getSettings();
  }

  list(filter: { botId?: string; chatId?: string; activeOnly?: boolean } = {}): BackgroundJob[] {
    return [...this.jobs.values()]
      .filter(
        (j) =>
          (!filter.botId || j.botId === filter.botId) &&
          (!filter.chatId || j.chatId === filter.chatId) &&
          (!filter.activeOnly || isJobActive(j)),
      )
      .sort((a, b) => a.createdAt - b.createdAt);
  }

  get(id: string): BackgroundJob | undefined {
    return this.jobs.get(id);
  }

  findBySeq(botId: string, chatId: string, seq: number): BackgroundJob | undefined {
    return this.list({ botId, chatId }).find((j) => j.seq === seq);
  }

  counts(botId: string, chatId: string): { running: number; queued: number } {
    const active = this.list({ botId, chatId, activeOnly: true });
    const running = active.filter((j) => j.status === "running").length;
    return { running, queued: active.length - running };
  }

  logPath(id: string): string {
    return this.opts.store.logPath(id);
  }

  readLog(id: string, lines = 40, maxChars = 4000): string {
    return readLogTail(this.opts.store.logPath(id), lines, maxChars);
  }

  lastLine(id: string): string | undefined {
    return readLastLogLine(this.opts.store.logPath(id));
  }

  create(input: JobInput): { job?: BackgroundJob; error?: string } {
    const settings = this.opts.getSettings();
    if (!settings.enabled) return { error: "Background jobs are disabled" };

    const command = input.command?.trim() ?? "";
    if (!command) return { error: "Missing command" };
    if (command.length > MAX_COMMAND_CHARS) return { error: `Command is too long (max ${MAX_COMMAND_CHARS} characters)` };
    if (!input.cwd || !isAbsolute(input.cwd)) return { error: "cwd must be an absolute path" };
    if (!existsSync(input.cwd) || !statSync(input.cwd).isDirectory()) return { error: `cwd does not exist: ${input.cwd}` };
    if (input.timeoutMs !== undefined) {
      if (!Number.isFinite(input.timeoutMs) || input.timeoutMs <= 0) return { error: "timeout must be a positive number" };
      if (input.timeoutMs > settings.maxTimeoutMs) {
        return { error: `timeout is longer than the limit of ${Math.round(settings.maxTimeoutMs / 60_000)} minutes` };
      }
    }

    const active = this.list({ botId: input.botId, chatId: input.chatId, activeOnly: true }).length;
    const limit = settings.maxPerChat + settings.maxQueuedPerChat;
    if (active >= limit) {
      return { error: `This chat already has ${active} background jobs running or waiting (limit is ${limit})` };
    }

    const seqKey = `${input.botId}:${input.chatId}`;
    const seq = (this.seqs[seqKey] ?? 0) + 1;
    this.seqs[seqKey] = seq;
    const title = (input.title?.trim() || command.split("\n")[0]).replace(/\s+/g, " ");

    const job: BackgroundJob = {
      id: this.newId(),
      seq,
      botId: input.botId,
      chatId: input.chatId,
      threadId: input.threadId,
      channelType: input.channelType,
      isGroup: input.isGroup,
      title: title.length > MAX_TITLE_CHARS ? `${title.slice(0, MAX_TITLE_CHARS - 1)}…` : title,
      command,
      cwd: input.cwd,
      then: input.then?.trim() || undefined,
      requester: input.requester,
      originMessageId: input.originMessageId,
      sessionId: input.sessionId,
      timeoutMs: input.timeoutMs,
      status: "queued",
      createdAt: Date.now(),
    };
    this.jobs.set(job.id, job);
    this.log.info({ jobId: job.id, seq, chatId: job.chatId, command: job.command, cwd: job.cwd }, "Background job created");
    this.prune();
    this.persist();
    this.pump();
    return { job };
  }

  /**
   * Stops a job. A queued one is dropped; a running one is terminated and reaches "cancelled" once it exits.
   * `by` names whoever stopped it and `via` says where from.
   */
  cancel(id: string, by?: string, via?: JobCancelSource): { ok: boolean; error?: string; job?: BackgroundJob } {
    const job = this.jobs.get(id);
    if (!job) return { ok: false, error: "Job not found" };
    if (!isJobActive(job)) return { ok: false, error: `Job #${job.seq} already finished (${job.status})`, job };

    job.cancelledBy = by;
    job.cancelledVia = via;
    if (job.status === "queued") {
      job.status = "cancelled";
      job.finishedAt = Date.now();
      // Whoever stopped it in the chat saw the confirmation there; a stop from the dashboard is news to the chat
      job.callback = via === "dashboard" ? "pending" : "skipped";
      this.persist();
      if (job.callback === "pending" && this.started) this.notify(job);
      return { ok: true, job };
    }
    this.terminate(job, "cancelled");
    return { ok: true, job };
  }

  /** Deletes a finished job's record and log. */
  remove(id: string): { ok: boolean; error?: string } {
    const job = this.jobs.get(id);
    if (!job) return { ok: false, error: "Job not found" };
    if (isJobActive(job)) return { ok: false, error: `Job #${job.seq} is still ${job.status}; stop it first` };
    this.jobs.delete(id);
    this.callbackRetryAt.delete(id);
    this.deleteFiles(id);
    this.persist();
    return { ok: true };
  }

  /** Runs on a timer, where an error would end the gateway as an uncaught exception: one job's trouble stays its own. */
  private tick(): void {
    if (!this.started) return;
    const now = Date.now();
    const since = this.lastTickAt;
    this.lastTickAt = now;
    const settings = this.opts.getSettings();
    let running = false;
    for (const job of this.list()) {
      try {
        if (job.status === "running") {
          running = true;
          this.countActiveTime(job, since, now);
          if (!job.stopReason && (job.activeMs ?? 0) > (job.timeoutMs ?? settings.defaultTimeoutMs)) {
            this.terminate(job, "timeout");
          }
          if (!job.stopReason && logSize(this.opts.store.logPath(job.id)) > this.maxLogBytes()) {
            this.terminate(job, "output-limit");
          }
          this.check(job);
        } else if (!isJobActive(job) && job.callback === "pending" && (this.callbackRetryAt.get(job.id) ?? 0) <= now) {
          this.notify(job);
        }
      } catch (err) {
        this.log.error({ error: err instanceof Error ? err.message : String(err), jobId: job.id }, "Could not check a background job");
      }
    }
    try {
      this.pump();
    } catch (err) {
      this.log.error({ error: err instanceof Error ? err.message : String(err) }, "Could not start queued background jobs");
    }
    if (running && now - this.lastActiveSaveAt >= ACTIVE_SAVE_MS) this.persist();
  }

  private maxLogBytes(): number {
    return this.opts.maxLogBytes ?? MAX_LOG_BYTES;
  }

  /**
   * Adds the time since the last check to what a job's time limit counts. A gap far longer than the checks are
   * apart means the machine slept through it (a laptop closed overnight), which must not use up the limit.
   */
  private countActiveTime(job: BackgroundJob, since: number, now: number): void {
    const gap = now - Math.max(since, job.startedAt ?? now);
    const maxGap = MAX_ACTIVE_GAP_POLLS * this.opts.getSettings().pollIntervalMs;
    job.activeMs = (job.activeMs ?? 0) + Math.max(0, Math.min(gap, maxGap));
  }

  private pump(): void {
    if (!this.started) return;
    const settings = this.opts.getSettings();
    if (!settings.enabled) return;
    for (const job of this.list().filter((j) => j.status === "queued")) {
      // Started already by a nested pump(), if the job before it ended at once
      if (job.status !== "queued") continue;
      // Counted afresh for every job: one that could not start has ended, and a nested pump() gave its slot away
      const running = [...this.jobs.values()].filter((j) => j.status === "running");
      if (running.length >= settings.maxConcurrent) break;
      if (running.filter((j) => j.botId === job.botId && j.chatId === job.chatId).length >= settings.maxPerChat) continue;
      this.launch(job);
    }
  }

  private launch(job: BackgroundJob): void {
    const exitPath = this.opts.store.exitCodePath(job.id);
    job.status = "running";
    job.startedAt = Date.now();
    job.activeMs = 0;
    let out: number | undefined;
    try {
      // On a full or read-only disk these fail, and the job with them, instead of the gateway
      mkdirSync(this.opts.store.logsDir, { recursive: true });
      rmSync(exitPath, { force: true });
      out = openSync(this.opts.store.logPath(job.id), "a");
      // The wrapper records the exit code in a file, so it can be read even after a gateway restart
      const child = spawn(SHELL, ["-c", `"${SHELL}" -c "$1"; echo $? > "$2"`, "pocketagent-job", job.command, exitPath], {
        cwd: job.cwd,
        detached: true,
        stdio: ["ignore", out, out],
        // Without the variables the bots' tokens are read from: the command is the agent's, as is what it prints
        env: engineEnv({ POCKETAGENT_JOB_ID: job.id }),
      });
      job.pid = child.pid;
      child.on("exit", () => this.check(job));
      child.on("error", (err) => {
        if (job.status !== "running") return;
        job.error = err.message;
        this.finish(job, "failed");
      });
      child.unref();
    } catch (err) {
      job.error = err instanceof Error ? err.message : String(err);
    } finally {
      if (out !== undefined) closeSync(out);
    }
    if (job.pid) this.seenAlive.add(job.id);
    this.log.info({ jobId: job.id, pid: job.pid }, "Background job started");
    this.persist();
    if (!job.pid) {
      job.error ??= "Could not start the process";
      this.finish(job, "failed");
    }
  }

  /** After a reboot the saved PID may belong to some other program; the job itself is gone then. */
  private disownReusedPid(job: BackgroundJob): void {
    if (job.pid && pidAlive(job.pid) && startedAfter(job.pid, job.startedAt)) {
      this.log.warn({ jobId: job.id, pid: job.pid }, "Background job's PID now belongs to another process");
      job.pid = undefined;
    }
  }

  private terminate(job: BackgroundJob, reason: JobStopReason): void {
    this.disownReusedPid(job);
    job.stopReason = reason;
    this.persist();
    const pid = job.pid;
    if (!pid) return;
    this.log.info({ jobId: job.id, pid, reason }, "Stopping background job");
    signalGroup(pid, "SIGTERM");
    setTimeout(() => {
      if (groupAlive(pid)) signalGroup(pid, "SIGKILL");
      this.check(job);
    }, KILL_GRACE_MS).unref();
  }

  /** Finishes a running job whose process has exited. */
  private check(job: BackgroundJob): void {
    if (!this.started || job.status !== "running") return;
    // The shell ends on the first signal; what it started may take longer, or ignore it until the SIGKILL
    if (job.stopReason && job.pid && groupAlive(job.pid)) return;
    const stopped = job.stopReason ? stoppedStatus(job.stopReason) : undefined;
    const code = this.readExitCode(job.id);
    if (code !== undefined) {
      // An exit forced by the gateway still counts as stopped, whatever code the shell reported
      this.finish(job, stopped ?? (code === 0 ? "succeeded" : "failed"), code);
      return;
    }
    if (job.pid && pidAlive(job.pid)) {
      this.seenAlive.add(job.id);
      return;
    }
    // Only the shell is gone (killed by hand, say): its command runs on, though no exit code will come of it.
    // Calling the job lost now would leave that command running with nobody watching; its time limit still holds.
    if (job.pid && this.seenAlive.has(job.id) && groupAlive(job.pid)) return;
    this.finish(job, stopped ?? "lost");
  }

  /** The exit code the job's shell wrote down, if it got that far. */
  private readExitCode(id: string): number | undefined {
    try {
      const code = Number.parseInt(readFileSync(this.opts.store.exitCodePath(id), "utf-8").trim(), 10);
      return Number.isInteger(code) ? code : undefined;
    } catch {
      return undefined;
    }
  }

  private finish(job: BackgroundJob, status: JobStatus, exitCode?: number): void {
    if (!isJobActive(job)) return;
    this.seenAlive.delete(job.id);
    job.status = status;
    job.exitCode = exitCode;
    job.finishedAt = Date.now();
    if (status === "failed" && exitCode !== undefined) job.error = `Exited with code ${exitCode}`;
    if (status === "timeout") {
      job.error = `Stopped after reaching its time limit of ${Math.round((job.timeoutMs ?? this.opts.getSettings().defaultTimeoutMs) / 60_000)} min`;
    }
    if (status === "failed" && job.stopReason === "output-limit") {
      job.error = `Stopped after writing more than ${formatSize(this.maxLogBytes())} of output`;
    }
    if (status === "lost") job.error = "The process ended without reporting an exit code (killed outside the gateway?)";
    job.callback = "pending";
    this.log.info(
      { jobId: job.id, seq: job.seq, status, exitCode, durationMs: job.finishedAt - (job.startedAt ?? job.finishedAt) },
      "Background job finished",
    );
    this.persist();
    this.pump();
    this.notify(job);
  }

  private notify(job: BackgroundJob): void {
    if (this.notifying.has(job.id)) return;
    this.notifying.add(job.id);
    this.opts
      .onFinish(job)
      .then((state) => {
        job.callback = state;
      })
      .catch((err) => {
        job.callback = "failed";
        this.log.warn({ error: err, jobId: job.id }, "Failed to report background job result");
      })
      .finally(() => {
        this.notifying.delete(job.id);
        if (job.callback === "pending" && this.jobs.get(job.id) === job) this.scheduleCallbackRetry(job);
        else this.callbackRetryAt.delete(job.id);
        this.persist();
      });
  }

  /**
   * A result that could not be handed over (the chat platform was unreachable, the bot not connected) is tried
   * again from tick(), each time after a longer wait, and counts as failed once the waits are used up.
   */
  private scheduleCallbackRetry(job: BackgroundJob): void {
    const attempts = (job.callbackAttempts ?? 0) + 1;
    job.callbackAttempts = attempts;
    const delay = CALLBACK_RETRY_DELAYS_MS[attempts - 1];
    if (delay === undefined) {
      job.callback = "failed";
      this.callbackRetryAt.delete(job.id);
      this.log.warn({ jobId: job.id, attempts }, "Giving up on reporting a background job's result");
      return;
    }
    this.callbackRetryAt.set(job.id, Date.now() + delay);
  }

  /** Keeps every active job plus the most recent finished ones. */
  private prune(): void {
    const limit = this.opts.getSettings().historyLimit;
    const finished = this.list().filter((j) => !isJobActive(j) && j.callback !== "pending");
    for (const job of finished.slice(0, Math.max(0, finished.length - limit))) {
      this.jobs.delete(job.id);
      this.deleteFiles(job.id);
    }
  }

  private deleteFiles(id: string): void {
    rmSync(this.opts.store.logPath(id), { force: true });
    rmSync(this.opts.store.exitCodePath(id), { force: true });
  }

  /**
   * Called from timers and from process exits, where an error would end the gateway as an uncaught exception: a
   * full disk (a job's own log may have filled it) must not take every bot down. The state stays in memory.
   */
  private persist(): void {
    this.lastActiveSaveAt = Date.now();
    try {
      this.opts.store.save({ seqs: this.seqs, jobs: [...this.jobs.values()] });
    } catch (err) {
      this.log.error({ error: err instanceof Error ? err.message : String(err) }, "Could not save the background jobs");
    }
  }

  private newId(): string {
    let id: string;
    do {
      id = randomBytes(4).toString("hex");
    } while (this.jobs.has(id));
    return id;
  }
}
