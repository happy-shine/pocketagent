import { AsyncResource } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import type { Logger } from "pino";
import { EngineTypeSchema } from "../config/schema.js";
import { computeNextRun, isValidTimezone, systemTimezone, validateSchedule } from "./schedule.js";
import type { CronStore } from "./store.js";
import type {
  CronExecutionResult,
  CronJob,
  CronJobInput,
  CronJobPatch,
  CronRunContext,
  CronRunRecord,
  CronTrigger,
  SchedulerSettings,
} from "./types.js";

const MAX_SLEEP_MS = 60_000;
const BUSY_RETRY_MS = 5_000;
const NOTICE_RETRY_MS = 60_000;
// A notice that has not gone out after this many tries is dropped: the chat is gone, or the bot is out of it
const NOTICE_MAX_TRIES = 30;
// How soon a one-time task is tried again when its bot was not connected at its time
const AT_RETRY_MS = 60_000;
const RESTART_ERROR = "Interrupted by a gateway restart";
const MAX_CONSECUTIVE_FAILURES = 3;
// Longer timers overflow (setTimeout takes about 24.8 days at most) and would fire at once
const MAX_RUN_TIMEOUT_MS = 24 * 60 * 60 * 1000;
const MAX_STORED_OUTPUT_CHARS = 20_000;
const MAX_PROMPT_CHARS = 8000;
const MAX_NAME_CHARS = 60;

export type CronExecutor = (job: CronJob, run: CronRunContext) => Promise<CronExecutionResult>;
export type CronNotifier = (job: CronJob, text: string) => Promise<void>;

export interface SchedulerOptions {
  store: CronStore;
  log: Logger;
  getSettings: () => SchedulerSettings;
  executor: CronExecutor;
  notify?: CronNotifier;
}

export class Scheduler {
  private jobs = new Map<string, CronJob>();
  private running = new Map<string, Promise<void>>();
  private timer?: ReturnType<typeof setTimeout>;
  // Bound here, or due tasks would post to the forum topic of whichever chat command set the timer last
  private onTimer = AsyncResource.bind(() => this.tick());
  private started = false;
  private log: Logger;
  // Due runs waiting for a free slot, by job id, with the time they were due
  private waitingRuns = new Map<string, number>();
  // One-shot jobs cut off by a gateway restart, to tell their chats about
  private interrupted: CronJob[] = [];
  // Jobs that stay, whose run a gateway restart cut off
  private cutOff: CronJob[] = [];
  // Notices being sent right now, and when each task's notice was last tried
  private notifying = new Set<string>();
  private noticeTriedAt = new Map<string, number>();
  private noticeTries = new Map<string, number>();

  constructor(private opts: SchedulerOptions) {
    this.log = opts.log.child({ module: "scheduler" });
    const now = Date.now();
    for (const job of opts.store.loadJobs()) {
      if (job.enabled && job.state.nextRunAt === undefined) {
        if (job.schedule.kind === "at") {
          // A one-shot job that already started once (e.g. the gateway died mid-run) is done
          if (job.state.runCount > 0) {
            this.interrupted.push(job);
            continue;
          }
          job.state.nextRunAt = job.schedule.at;
        } else {
          try {
            job.state.nextRunAt = computeNextRun(job.schedule, now);
          } catch (err) {
            // A schedule edited by hand, or written by another version: the other tasks must still load
            this.pause(job, `Invalid schedule: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
      }
      if (job.state.runningSince !== undefined) this.cutOff.push(job);
      this.jobs.set(job.id, job);
    }
  }

  start(): void {
    this.started = true;
    this.log.info({ jobs: this.jobs.size }, "Scheduler started");
    // Not run again: half of it may be done, and its next slot comes anyway
    for (const job of this.cutOff) {
      const startedAt = job.state.runningSince!;
      job.state.runningSince = undefined;
      job.state.lastRunAt = startedAt;
      job.state.lastStatus = "error";
      job.state.lastError = RESTART_ERROR;
      this.recordRun({
        jobId: job.id,
        runNum: job.state.runCount,
        trigger: "schedule",
        scheduledAt: startedAt,
        startedAt,
        finishedAt: Date.now(),
        status: "error",
        error: RESTART_ERROR,
        transient: true,
      });
    }
    if (this.interrupted.length > 0 || this.cutOff.length > 0) this.persist();
    this.cutOff = [];
    for (const job of this.interrupted.splice(0)) {
      this.deleteRuns(job.id);
      this.opts
        .notify?.(job, `Scheduled task "${job.name}" was cut off by a gateway restart and may not have finished. Schedule it again if you still need it.`)
        .catch((err) => this.log.warn({ error: err, jobId: job.id }, "Failed to send scheduler notification"));
    }
    this.kick();
  }

  stop(): void {
    this.started = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }

  /** Re-evaluates due jobs, e.g. after a config reload changed scheduler settings. */
  refresh(): void {
    this.kick();
  }

  settings(): SchedulerSettings {
    return this.opts.getSettings();
  }

  /** Default timezone for cron expressions without `tz` and wall-clock `at` times. */
  timezone(): string {
    const tz = this.opts.getSettings().timezone;
    // A name the system does not know ("Asia/Beijing") would fail every schedule and every time shown
    return tz && isValidTimezone(tz) ? tz : systemTimezone();
  }

  list(filter: { botId?: string; chatId?: string } = {}): CronJob[] {
    return [...this.jobs.values()]
      .filter((j) => (!filter.botId || j.botId === filter.botId) && (!filter.chatId || j.chatId === filter.chatId))
      .sort((a, b) => a.createdAt - b.createdAt);
  }

  get(id: string): CronJob | undefined {
    return this.jobs.get(id);
  }

  isRunning(id: string): boolean {
    return this.running.has(id);
  }

  listRuns(id: string, limit?: number): CronRunRecord[] {
    return this.opts.store.listRuns(id, limit);
  }

  create(input: CronJobInput): { job?: CronJob; error?: string } {
    const settings = this.opts.getSettings();
    const now = Date.now();

    // Otherwise the task is confirmed to the user and then never runs
    if (!settings.enabled) return { error: "Scheduled tasks are turned off (scheduler.enabled: false in config.yaml)" };

    const prompt = input.prompt?.trim() ?? "";
    if (!prompt) return { error: "Missing prompt" };
    if (prompt.length > MAX_PROMPT_CHARS) return { error: `Prompt is too long (max ${MAX_PROMPT_CHARS} characters)` };

    const fieldError = validateJobFields(input);
    if (fieldError) return { error: fieldError };

    const scheduleError = validateSchedule(input.schedule, { now, minIntervalMs: settings.minIntervalMs });
    if (scheduleError) return { error: scheduleError };

    const existing = this.list({ botId: input.botId, chatId: input.chatId }).length;
    if (existing >= settings.maxJobsPerChat) {
      return { error: `This chat already has ${existing} scheduled tasks (limit is ${settings.maxJobsPerChat})` };
    }

    const job: CronJob = {
      id: this.newId(),
      name: normalizeName(input.name, prompt),
      botId: input.botId,
      chatId: input.chatId,
      threadId: input.threadId,
      channelType: input.channelType,
      isGroup: input.isGroup,
      prompt,
      schedule: input.schedule,
      engine: input.engine,
      model: input.model,
      effort: input.effort,
      timeoutMs: input.timeoutMs,
      enabled: true,
      createdBy: input.createdBy,
      createdAt: now,
      updatedAt: now,
      state: {
        nextRunAt: computeNextRun(input.schedule, now),
        runCount: 0,
        consecutiveFailures: 0,
      },
    };

    this.jobs.set(job.id, job);
    this.persist();
    this.log.info({ jobId: job.id, name: job.name, schedule: job.schedule, chatId: job.chatId }, "Scheduled task created");
    this.kick();
    return { job };
  }

  update(id: string, patch: CronJobPatch): { job?: CronJob; error?: string } {
    const job = this.jobs.get(id);
    if (!job) return { error: "Task not found" };
    const now = Date.now();

    if (patch.prompt !== undefined) {
      const prompt = patch.prompt.trim();
      if (!prompt) return { error: "Prompt cannot be empty" };
      if (prompt.length > MAX_PROMPT_CHARS) return { error: `Prompt is too long (max ${MAX_PROMPT_CHARS} characters)` };
      patch = { ...patch, prompt };
    }
    const fieldError = validateJobFields(patch);
    if (fieldError) return { error: fieldError };
    if (patch.schedule) {
      const scheduleError = validateSchedule(patch.schedule, { now, minIntervalMs: this.opts.getSettings().minIntervalMs });
      if (scheduleError) return { error: scheduleError };
    }
    const schedule = patch.schedule ?? job.schedule;
    if (patch.enabled && !job.enabled && schedule.kind === "at" && schedule.at <= now) {
      return { error: "its time has passed; set a new time first" };
    }
    let nextRunAt: number | undefined;
    if (patch.schedule || (patch.enabled && !job.enabled)) {
      try {
        nextRunAt = computeNextRun(schedule, now);
      } catch (err) {
        // A stored schedule edited by hand; a new one was checked above
        return { error: `Invalid schedule: ${err instanceof Error ? err.message : String(err)}` };
      }
    }

    if (patch.name !== undefined) job.name = normalizeName(patch.name, patch.prompt ?? job.prompt);
    if (patch.prompt !== undefined) job.prompt = patch.prompt;
    if ("engine" in patch) job.engine = patch.engine;
    if (patch.model !== undefined) job.model = patch.model || undefined;
    if (patch.effort !== undefined) job.effort = patch.effort || undefined;
    if ("timeoutMs" in patch) job.timeoutMs = patch.timeoutMs;
    if (patch.schedule) {
      job.schedule = patch.schedule;
      job.state.nextRunAt = nextRunAt;
    }
    if (patch.enabled !== undefined && patch.enabled !== job.enabled) {
      job.enabled = patch.enabled;
      if (job.enabled) {
        job.state.pausedReason = undefined;
        job.state.pendingNotice = undefined;
        job.state.consecutiveFailures = 0;
        job.state.nextRunAt = nextRunAt;
      }
    }
    job.updatedAt = now;

    this.persist();
    this.kick();
    return { job };
  }

  remove(id: string): boolean {
    if (!this.jobs.delete(id)) return false;
    this.waitingRuns.delete(id);
    this.noticeTriedAt.delete(id);
    this.deleteRuns(id);
    this.persist();
    this.log.info({ jobId: id }, "Scheduled task removed");
    this.kick();
    return true;
  }

  runNow(id: string): { ok: boolean; error?: string } {
    const job = this.jobs.get(id);
    if (!job) return { ok: false, error: "Task not found" };
    if (this.running.has(id)) return { ok: false, error: "Task is already running" };
    this.fire(job, "manual", Date.now());
    return { ok: true };
  }

  private kick(): void {
    if (!this.started) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(this.onTimer, 0);
  }

  /** Runs on a timer, where an error would end the gateway as an uncaught exception. */
  private tick(): void {
    this.timer = undefined;
    if (!this.started) return;

    let waiting = false;
    try {
      const settings = this.opts.getSettings();
      const now = Date.now();

      if (settings.enabled) {
        const due = [...this.jobs.values()]
          .filter((j) => j.enabled && j.state.nextRunAt !== undefined && j.state.nextRunAt <= now)
          .sort((a, b) => a.state.nextRunAt! - b.state.nextRunAt!);

        for (const job of due) {
          const scheduledAt = job.state.nextRunAt!;
          // One task's trouble must not keep the ones after it from running
          try {
            if (this.running.has(job.id)) {
              this.skip(job, scheduledAt, now, "Previous run was still in progress");
            } else if (
              job.schedule.kind === "cron" &&
              now - scheduledAt > settings.catchUpGraceMs &&
              this.waitingRuns.get(job.id) !== scheduledAt
            ) {
              // Never replay a backlog: run late only within the grace window, otherwise wait for the next slot
              this.skip(job, scheduledAt, now, "Missed while the gateway was offline or asleep");
            } else if (this.running.size >= settings.maxConcurrent) {
              waiting = true;
              this.waitingRuns.set(job.id, scheduledAt);
            } else {
              this.fire(job, "schedule", scheduledAt);
            }
          } catch (err) {
            this.log.error({ error: err instanceof Error ? err.message : String(err), jobId: job.id }, "Could not handle a due scheduled task");
          }
        }
      }

      for (const job of this.jobs.values()) {
        if (job.state.pendingNotice && now - (this.noticeTriedAt.get(job.id) ?? 0) >= NOTICE_RETRY_MS) this.sendNotice(job);
      }
    } catch (err) {
      this.log.error({ error: err instanceof Error ? err.message : String(err) }, "Scheduler check failed");
    } finally {
      // Without the next timer no task would ever fire again
      this.arm(waiting);
    }
  }

  private arm(waiting: boolean): void {
    const now = Date.now();
    let delay = waiting ? BUSY_RETRY_MS : MAX_SLEEP_MS;
    for (const job of this.jobs.values()) {
      const next = job.state.nextRunAt;
      if (job.enabled && next !== undefined && next > now) {
        delay = Math.min(delay, next - now);
      }
    }
    this.timer = setTimeout(this.onTimer, delay);
  }

  private skip(job: CronJob, scheduledAt: number, now: number, reason: string): void {
    this.log.info({ jobId: job.id, scheduledAt, reason }, "Skipping scheduled task run");
    job.state.nextRunAt = this.nextRun(job, now);
    this.recordRun({
      jobId: job.id,
      runNum: job.state.runCount,
      trigger: "schedule",
      scheduledAt,
      startedAt: now,
      finishedAt: now,
      status: "skipped",
      error: reason,
    });
    this.persist();
  }

  private fire(job: CronJob, trigger: CronTrigger, scheduledAt: number): void {
    const startedAt = Date.now();
    this.waitingRuns.delete(job.id);
    if (trigger === "schedule") {
      job.state.nextRunAt = this.nextRun(job, Math.max(startedAt, scheduledAt));
      // Paused just now, for a schedule that cannot be read
      if (!job.enabled) {
        this.persist();
        return;
      }
    }
    job.state.runCount += 1;
    job.state.runningSince = startedAt;
    this.persist();

    const run: CronRunContext = {
      runNum: job.state.runCount,
      trigger,
      scheduledAt,
      startedAt,
      timeoutMs: Math.min(job.timeoutMs ?? this.opts.getSettings().defaultTimeoutMs, MAX_RUN_TIMEOUT_MS),
    };
    this.log.info({ jobId: job.id, name: job.name, runNum: run.runNum, trigger }, "Running scheduled task");

    const execution = this.execute(job, run)
      .catch((err) => this.log.error({ error: err, jobId: job.id }, "Could not finish off a scheduled task run"))
      .finally(() => {
        this.running.delete(job.id);
        this.kick();
      });
    this.running.set(job.id, execution);
  }

  private async execute(job: CronJob, run: CronRunContext): Promise<void> {
    let result: CronExecutionResult;
    try {
      result = await this.opts.executor(job, run);
    } catch (err) {
      result = { status: "error", error: err instanceof Error ? err.message : String(err) };
    }

    const finishedAt = Date.now();
    job.state.runningSince = undefined;
    this.log.info({ jobId: job.id, runNum: run.runNum, status: result.status, error: result.error }, "Scheduled task finished");

    // The job may have been deleted while it was running
    if (this.jobs.get(job.id) !== job) return;

    // A one-time task whose bot was not connected has not had its run: it stays and is tried again shortly,
    // instead of vanishing without having done or said anything
    if (job.schedule.kind === "at" && result.notRun && run.trigger === "schedule") {
      job.state.nextRunAt = finishedAt + AT_RETRY_MS;
      this.persist();
      return;
    }

    // One-shot jobs are done after their run, whatever the outcome (the result was already posted to the chat).
    // One that still has its time ahead was only tried out with "run now", or rescheduled during this run.
    if (job.schedule.kind === "at" && (job.state.nextRunAt === undefined || job.state.nextRunAt <= run.startedAt)) {
      this.remove(job.id);
      return;
    }

    const failed = result.status === "error" || result.status === "timeout";
    // A result that could not be delivered says nothing about the task: three of those in a row are a network
    // outage, not a broken task. They neither add to the failures nor clear them.
    const counts = failed && !result.transient;
    this.recordRun({
      jobId: job.id,
      runNum: run.runNum,
      trigger: run.trigger,
      scheduledAt: run.scheduledAt,
      startedAt: run.startedAt,
      finishedAt,
      status: result.status,
      output: result.output?.slice(0, MAX_STORED_OUTPUT_CHARS),
      error: result.error,
      transient: failed && result.transient ? true : undefined,
    });

    job.state.lastRunAt = run.startedAt;
    job.state.lastStatus = result.status;
    job.state.lastError = failed ? result.error : undefined;
    job.state.lastDurationMs = finishedAt - run.startedAt;
    if (!failed) job.state.consecutiveFailures = 0;
    else if (counts) job.state.consecutiveFailures += 1;

    if (result.pauseReason) {
      this.pause(job, result.pauseReason);
    } else if (counts && job.state.consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
      this.pause(job, `${MAX_CONSECUTIVE_FAILURES} consecutive failures (last: ${result.error ?? result.status})`);
      this.sendNotice(
        job,
        `Scheduled task "${job.name}" was paused after ${MAX_CONSECUTIVE_FAILURES} consecutive failures.\nLast error: ${result.error ?? result.status}\nUse /cron to resume it.`,
      );
    }
    this.persist();
  }

  /**
   * Sends a notice to the task's chat. It stays in the task's state until it has gone out, and tick() tries it
   * again: whatever failed the task (a network outage) may well keep the notice from arriving too.
   */
  private sendNotice(job: CronJob, text?: string): void {
    const notify = this.opts.notify;
    if (!notify) return;
    if (text !== undefined) job.state.pendingNotice = text;
    const notice = job.state.pendingNotice;
    if (!notice || this.notifying.has(job.id)) return;
    this.notifying.add(job.id);
    this.noticeTriedAt.set(job.id, Date.now());
    const tries = (this.noticeTries.get(job.id) ?? 0) + 1;
    this.noticeTries.set(job.id, tries);
    notify(job, notice)
      .then(() => {
        this.noticeTriedAt.delete(job.id);
        this.noticeTries.delete(job.id);
        if (job.state.pendingNotice !== notice) return;
        job.state.pendingNotice = undefined;
        if (this.jobs.get(job.id) === job) this.persist();
      })
      .catch((err) => {
        this.log.warn({ error: err, jobId: job.id, tries }, "Failed to send scheduler notification");
        if (tries < NOTICE_MAX_TRIES || job.state.pendingNotice !== notice) return;
        this.log.warn({ jobId: job.id, notice }, "Giving up on a scheduler notification that cannot be delivered");
        this.noticeTries.delete(job.id);
        job.state.pendingNotice = undefined;
        if (this.jobs.get(job.id) === job) this.persist();
      })
      .finally(() => this.notifying.delete(job.id));
  }

  /** The next run of a task; one whose stored schedule cannot be read (edited by hand) is paused instead. */
  private nextRun(job: CronJob, after: number): number | undefined {
    try {
      return computeNextRun(job.schedule, after);
    } catch (err) {
      this.pause(job, `Invalid schedule: ${err instanceof Error ? err.message : String(err)}`);
      return undefined;
    }
  }

  /** Run history is a record, not state: when it cannot be written (a full disk), the task carries on. */
  private recordRun(record: CronRunRecord): void {
    try {
      this.opts.store.appendRun(record);
    } catch (err) {
      this.log.error({ error: err instanceof Error ? err.message : String(err), jobId: record.jobId }, "Could not save a scheduled task's run");
    }
  }

  private deleteRuns(id: string): void {
    try {
      this.opts.store.deleteRuns(id);
    } catch (err) {
      this.log.warn({ error: err instanceof Error ? err.message : String(err), jobId: id }, "Could not delete a scheduled task's run history");
    }
  }

  private pause(job: CronJob, reason: string): void {
    this.log.warn({ jobId: job.id, reason }, "Pausing scheduled task");
    job.enabled = false;
    job.state.pausedReason = reason;
    job.updatedAt = Date.now();
  }

  /** Called from the timer, where an error (a full disk) would end the gateway as an uncaught exception. */
  private persist(): void {
    try {
      this.opts.store.saveJobs([...this.jobs.values()]);
    } catch (err) {
      this.log.error({ error: err instanceof Error ? err.message : String(err) }, "Could not save the scheduled tasks");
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

function normalizeName(name: string | undefined, prompt: string): string {
  const base = name?.trim() || prompt.split("\n")[0].trim();
  return base.length > MAX_NAME_CHARS ? `${base.slice(0, MAX_NAME_CHARS - 1)}…` : base;
}

function validateJobFields(fields: { engine?: string; timeoutMs?: number }): string | null {
  if (fields.engine !== undefined && !EngineTypeSchema.safeParse(fields.engine).success) {
    return `Unknown engine: ${fields.engine} (expected one of ${EngineTypeSchema.options.join(", ")})`;
  }
  if (fields.timeoutMs !== undefined && (!Number.isFinite(fields.timeoutMs) || fields.timeoutMs <= 0)) {
    return "timeoutMs must be a positive number";
  }
  if (fields.timeoutMs !== undefined && fields.timeoutMs > MAX_RUN_TIMEOUT_MS) {
    return `A run can take at most ${MAX_RUN_TIMEOUT_MS / 3_600_000} hours (timeout_minutes up to ${MAX_RUN_TIMEOUT_MS / 60_000})`;
  }
  return null;
}
