import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { buildJobCallbackPrompt, describeJobOutcome } from "../jobs/format.js";
import { JobManager, type JobManagerOptions } from "../jobs/manager.js";
import { JobStore } from "../jobs/store.js";
import type { BackgroundJob, JobCallbackState, JobInput, JobSettings } from "../jobs/types.js";
import { Scheduler, type CronExecutor, type CronNotifier } from "../scheduler/scheduler.js";
import { computeNextRun, formatTime, isSilentOutput, isValidTimezone, parseDateTime, systemTimezone } from "../scheduler/schedule.js";
import { CronStore } from "../scheduler/store.js";
import type { CronExecutionResult, CronJob, CronJobInput, CronRunRecord, SchedulerSettings } from "../scheduler/types.js";

const log = pino({ level: "silent" });
const MIN = 60_000;

describe("background jobs (review fixes)", () => {
  let dir: string;
  let cwd: string;
  let settings: JobSettings;
  let finished: BackgroundJob[];
  const managers: JobManager[] = [];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "pa-rjobs-"));
    cwd = mkdtempSync(join(tmpdir(), "pa-rjobs-cwd-"));
    settings = {
      enabled: true,
      maxConcurrent: 3,
      maxPerChat: 5,
      maxQueuedPerChat: 5,
      maxPerTurn: 5,
      defaultTimeoutMs: 60_000,
      maxTimeoutMs: 120_000,
      historyLimit: 50,
      pollIntervalMs: 30,
    };
    finished = [];
  });

  afterEach(() => {
    vi.restoreAllMocks();
    for (const m of managers.splice(0)) {
      for (const job of m.list({ activeOnly: true })) m.cancel(job.id);
      m.stop();
    }
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  });

  function makeManager(over: Partial<JobManagerOptions> = {}) {
    const manager = new JobManager({
      store: new JobStore(dir),
      log,
      getSettings: () => settings,
      onFinish: async (job) => {
        finished.push({ ...job });
        return "done";
      },
      ...over,
    });
    managers.push(manager);
    return manager;
  }

  const input = (command: string, over: Partial<JobInput> = {}): JobInput => ({
    botId: "bot1",
    chatId: "chat1",
    channelType: "discord",
    isGroup: true,
    title: "",
    command,
    cwd,
    requester: { senderId: "u1", senderName: "Alice" },
    ...over,
  });

  const finishedJob = (over: Partial<BackgroundJob> = {}): BackgroundJob => ({
    id: "j1",
    seq: 1,
    botId: "bot1",
    chatId: "chat1",
    channelType: "discord",
    isGroup: true,
    title: "t",
    command: "true",
    cwd,
    requester: {},
    status: "succeeded",
    exitCode: 0,
    createdAt: 1,
    startedAt: 1,
    finishedAt: 2,
    callback: "pending",
    ...over,
  });

  const waitFor = (fn: () => void, timeout = 5000) => vi.waitFor(fn, { timeout, interval: 20 });
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  it("fails a job whose log cannot be opened, instead of throwing", async () => {
    // A file where the logs folder should be: creating the folder fails, as it would on a full or read-only disk
    writeFileSync(join(dir, "logs"), "");
    const manager = makeManager();
    manager.start();
    const { job } = manager.create(input("echo hi"));
    expect(job!.status).toBe("failed");
    expect(job!.pid).toBeUndefined();
    expect(job!.error).toMatch(/EEXIST|ENOTDIR/);
    await waitFor(() => expect(finished.map((j) => j.status)).toEqual(["failed"]));
  });

  it("never runs more jobs than allowed when one of them cannot start", async () => {
    settings.maxConcurrent = 2;
    const gone = mkdtempSync(join(tmpdir(), "pa-rjobs-gone-"));
    const manager = makeManager();
    // Queued, since nothing starts before start()
    const broken = manager.create(input("sleep 5", { cwd: gone })).job!;
    const others = ["b", "c", "d"].map((chatId) => manager.create(input("sleep 5", { chatId })).job!);
    rmSync(gone, { recursive: true, force: true });

    manager.start();
    expect(broken.status).toBe("failed");
    expect(others.map((j) => j.status)).toEqual(["running", "running", "queued"]);
  });

  it("tries a result again that could not be handed over, further and further apart, then gives up", async () => {
    vi.useFakeTimers();
    settings.pollIntervalMs = 1000;
    new JobStore(dir).save({ seqs: {}, jobs: [finishedJob()] });
    let answer: JobCallbackState = "pending";
    const onFinish = vi.fn(async () => answer);
    const manager = makeManager({ onFinish });
    manager.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(onFinish).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(58_000);
    expect(onFinish).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(3000);
    expect(onFinish).toHaveBeenCalledTimes(2);
    expect(new JobStore(dir).load().jobs[0]).toMatchObject({ callback: "pending", callbackAttempts: 2 });

    await vi.advanceTimersByTimeAsync(4 * MIN);
    expect(onFinish).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(MIN + 1000);
    expect(onFinish).toHaveBeenCalledTimes(3);

    await vi.advanceTimersByTimeAsync(30 * MIN + 1000);
    expect(onFinish).toHaveBeenCalledTimes(4);
    expect(manager.get("j1")).toMatchObject({ callback: "failed", callbackAttempts: 4 });
    await vi.advanceTimersByTimeAsync(120 * MIN);
    expect(onFinish).toHaveBeenCalledTimes(4);

    // The bot coming back gives it another chance
    answer = "done";
    manager.retryPending("bot1");
    await vi.advanceTimersByTimeAsync(0);
    expect(onFinish).toHaveBeenCalledTimes(5);
    expect(new JobStore(dir).load().jobs[0]).toMatchObject({ callback: "done" });
  });

  it("keeps counting the tries across a restart, and leaves a result alone that failed for another reason", async () => {
    vi.useFakeTimers();
    settings.pollIntervalMs = 1000;
    new JobStore(dir).save({
      seqs: {},
      jobs: [finishedJob({ callbackAttempts: 2 }), finishedJob({ id: "j2", seq: 2, callback: "failed", callbackAttempts: 1 })],
    });
    const onFinish = vi.fn(async (): Promise<JobCallbackState> => "pending");
    const manager = makeManager({ onFinish });
    manager.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(manager.get("j1")).toMatchObject({ callback: "pending", callbackAttempts: 3 });

    // The third wait, not the first again
    await vi.advanceTimersByTimeAsync(10 * MIN);
    expect(onFinish).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(21 * MIN);
    expect(onFinish).toHaveBeenCalledTimes(2);
    expect(manager.get("j1")!.callback).toBe("failed");
    expect(onFinish.mock.calls.every(([job]) => (job as BackgroundJob).id === "j1")).toBe(true);
  });

  it("does not count the hours a sleeping machine skipped towards the time limit", async () => {
    const manager = makeManager();
    manager.start();
    const { job } = manager.create(input("sleep 30", { timeoutMs: 60_000 }));
    await sleep(100);

    // The laptop was closed for ten hours
    const realNow = Date.now.bind(Date);
    vi.spyOn(Date, "now").mockImplementation(() => realNow() + 10 * 3_600_000);
    await sleep(200);
    expect(manager.get(job!.id)!.status).toBe("running");
    expect(manager.get(job!.id)!.activeMs).toBeLessThan(5000);

    // Nor does a gateway restart count as more than one gap
    manager.stop();
    expect(new JobStore(dir).load().jobs[0].activeMs).toBeGreaterThan(0);
    vi.spyOn(Date, "now").mockImplementation(() => realNow() + 20 * 3_600_000);
    const second = makeManager();
    second.start();
    await sleep(200);
    expect(second.get(job!.id)!.status).toBe("running");
    expect(second.get(job!.id)!.activeMs).toBeLessThan(5000);
  });

  it("stops a job whose output grows past the cap", async () => {
    const manager = makeManager({ maxLogBytes: 2000 });
    manager.start();
    const { job } = manager.create(input("head -c 5000 /dev/zero; sleep 30"));
    await waitFor(() => expect(manager.get(job!.id)!.status).toBe("failed"), 10_000);
    const done = manager.get(job!.id)!;
    expect(done).toMatchObject({ stopReason: "output-limit", error: "Stopped after writing more than 2 KiB of output" });
    expect(describeJobOutcome(done)).toBe("stopped (too much output)");
    expect(buildJobCallbackPrompt(done, "", "/l").split("\n")[0]).toMatch(/was stopped after .*: Stopped after writing more than 2 KiB of output\]$/);
    expect(finished.map((j) => j.status)).toEqual(["failed"]);
  }, 15_000);

  it("keeps watching a job whose shell alone was killed, until its command ends", async () => {
    const manager = makeManager();
    manager.start();
    const { job } = manager.create(input("echo up > up.txt; sleep 1.5; echo over > over.txt"));
    await waitFor(() => expect(existsSync(join(cwd, "up.txt"))).toBe(true));

    process.kill(job!.pid!, "SIGKILL");
    await sleep(400);
    expect(manager.get(job!.id)!.status).toBe("running");

    await waitFor(() => expect(manager.get(job!.id)!.status).toBe("lost"));
    // The command ran to its end, watched all the while
    expect(readFileSync(join(cwd, "over.txt"), "utf-8")).toBe("over\n");
  });

  it("records where a stop came from, and tells the chat about a queued job dropped from the dashboard", async () => {
    settings.maxConcurrent = 1;
    const manager = makeManager();
    manager.start();
    const running = manager.create(input("sleep 30")).job!;
    const fromChat = manager.create(input("true", { chatId: "b" })).job!;
    const fromDashboard = manager.create(input("true", { chatId: "c" })).job!;

    manager.cancel(fromChat.id, "dashboard", "chat");
    expect(fromChat).toMatchObject({ status: "cancelled", cancelledBy: "dashboard", cancelledVia: "chat", callback: "skipped" });
    manager.cancel(fromDashboard.id, "dashboard", "dashboard");
    await waitFor(() => expect(fromDashboard.callback).toBe("done"));
    expect(finished.map((j) => [j.id, j.cancelledVia])).toEqual([[fromDashboard.id, "dashboard"]]);

    manager.cancel(running.id, "Alice", "agent");
    await waitFor(() => expect(running.status).toBe("cancelled"));
    expect(running.cancelledVia).toBe("agent");
  });
});

describe("scheduler (review fixes)", () => {
  const START = Date.UTC(2026, 9, 3, 0, 0, 0);
  let dir: string;
  const schedulers: Scheduler[] = [];
  const baseSettings: SchedulerSettings = {
    enabled: true,
    maxConcurrent: 2,
    defaultTimeoutMs: 30 * MIN,
    catchUpGraceMs: 10 * MIN,
    minIntervalMs: 5 * MIN,
    maxJobsPerChat: 20,
    timezone: "UTC",
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "pa-rcron-"));
    vi.useFakeTimers({ now: START });
  });

  afterEach(() => {
    for (const s of schedulers.splice(0)) s.stop();
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
  });

  function makeScheduler(
    executor: CronExecutor,
    opts: { store?: CronStore; notify?: CronNotifier; settings?: Partial<SchedulerSettings> } = {},
  ) {
    const scheduler = new Scheduler({
      store: opts.store ?? new CronStore(dir),
      log,
      getSettings: () => ({ ...baseSettings, ...opts.settings }),
      executor,
      notify: opts.notify,
    });
    schedulers.push(scheduler);
    return scheduler;
  }

  const input = (over: Partial<CronJobInput> = {}): CronJobInput => ({
    botId: "bot1",
    chatId: "chat1",
    channelType: "telegram",
    isGroup: false,
    prompt: "Do the thing",
    schedule: { kind: "cron", expr: "*/10 * * * *", tz: "UTC" },
    createdBy: { senderId: "u1", senderName: "User", via: "command" },
    ...over,
  });

  const storedJob = (over: Partial<CronJob> = {}): CronJob => ({
    id: "job1",
    name: "Job",
    botId: "bot1",
    chatId: "chat1",
    channelType: "telegram",
    isGroup: false,
    prompt: "Do the thing",
    schedule: { kind: "cron", expr: "*/10 * * * *", tz: "UTC" },
    enabled: true,
    createdBy: { via: "command" },
    createdAt: START,
    updatedAt: START,
    state: { runCount: 0, consecutiveFailures: 0 },
    ...over,
  });

  it("keeps a one-time task whose bot was not connected at its time, and runs it once the bot is", async () => {
    let connected = false;
    const executor = vi.fn(async () =>
      connected ? { status: "ok" as const, output: "done" } : { status: "error" as const, error: "Bot is not connected", transient: true, notRun: true });
    const scheduler = makeScheduler(executor);
    scheduler.start();
    const created = scheduler.create(input({ schedule: { kind: "at", at: START + 10 * MIN } }));
    expect(created.error).toBeUndefined();
    const id = created.job!.id;
    await vi.advanceTimersByTimeAsync(12 * MIN);
    expect(executor).toHaveBeenCalled();
    expect(scheduler.get(id)).toBeDefined();
    connected = true;
    await vi.advanceTimersByTimeAsync(3 * MIN);
    expect(executor.mock.results.at(-1)).toBeDefined();
    expect(scheduler.get(id)).toBeUndefined();
  });

  it("stops retrying a notice that cannot be delivered", async () => {
    const notify = vi.fn(async () => { throw new Error("Forbidden: bot was kicked from the group chat"); });
    const scheduler = makeScheduler(async () => ({ status: "ok" as const, output: "x" }), { notify });
    scheduler.start();
    const job = scheduler.get(scheduler.create(input()).job!.id)!;
    (scheduler as any).sendNotice(job, "Task paused");
    await vi.advanceTimersByTimeAsync(3 * 60 * MIN);
    expect(notify.mock.calls.length).toBeGreaterThan(5);
    expect(notify.mock.calls.length).toBeLessThanOrEqual(30);
    expect(job.state.pendingNotice).toBeUndefined();
  });

  class FullDiskStore extends CronStore {
    override appendRun(_record: CronRunRecord): void {
      throw new Error("ENOSPC: no space left on device");
    }
  }

  it("keeps firing and still pauses a failing task when the run history cannot be written", async () => {
    const executor = vi.fn<CronExecutor>(async () => ({ status: "error", error: "boom" }));
    const scheduler = makeScheduler(executor, { store: new FullDiskStore(dir) });
    scheduler.start();
    const { job } = scheduler.create(input());
    await vi.advanceTimersByTimeAsync(30 * MIN);
    expect(executor).toHaveBeenCalledTimes(3);
    expect(scheduler.get(job!.id)).toMatchObject({ enabled: false, state: { consecutiveFailures: 3 } });
  });

  it("sets its timer again after a skipped run could not be recorded", async () => {
    const executor = vi.fn<CronExecutor>(() => new Promise(() => {}));
    const scheduler = makeScheduler(executor, { store: new FullDiskStore(dir) });
    scheduler.start();
    scheduler.create(input({ prompt: "A" }));
    const later = scheduler.create(input({ prompt: "B", schedule: { kind: "at", at: START + 25 * MIN } })).job!;
    // A's second slot at 20 min is skipped, as its first run is still going
    await vi.advanceTimersByTimeAsync(25 * MIN);
    expect(executor.mock.calls.map(([job]) => job.id)).toContain(later.id);
  });

  it("pauses a due task whose stored schedule cannot be read, and runs the others", async () => {
    new CronStore(dir).saveJobs([
      storedJob({ id: "bad", schedule: { kind: "cron", expr: "not a schedule", tz: "UTC" }, state: { nextRunAt: START - MIN, runCount: 0, consecutiveFailures: 0 } }),
      storedJob({ id: "good", state: { nextRunAt: START + 10 * MIN, runCount: 0, consecutiveFailures: 0 } }),
    ]);
    const executor = vi.fn<CronExecutor>(async () => ({ status: "ok" }));
    const scheduler = makeScheduler(executor);
    scheduler.start();
    await vi.advanceTimersByTimeAsync(10 * MIN);
    expect(scheduler.get("bad")).toMatchObject({ enabled: false, state: { runCount: 0, pausedReason: expect.stringMatching(/Invalid schedule/) } });
    expect(executor.mock.calls.map(([job]) => job.id)).toEqual(["good"]);
    expect(scheduler.update("bad", { enabled: true }).error).toMatch(/Invalid schedule/);
    expect(scheduler.update("bad", { name: "Renamed" }).job?.name).toBe("Renamed");
  });

  it("does not hold undelivered results against the task", async () => {
    let result: CronExecutionResult = { status: "error", error: "Could not deliver the result", transient: true };
    const executor = vi.fn<CronExecutor>(async () => result);
    const notify = vi.fn<CronNotifier>(async () => {});
    const scheduler = makeScheduler(executor, { notify });
    scheduler.start();
    const { job } = scheduler.create(input());

    await vi.advanceTimersByTimeAsync(50 * MIN);
    expect(executor).toHaveBeenCalledTimes(5);
    expect(scheduler.get(job!.id)).toMatchObject({ enabled: true, state: { consecutiveFailures: 0, lastStatus: "error" } });
    expect(scheduler.listRuns(job!.id).map((r) => [r.status, r.transient])).toEqual(Array(5).fill(["error", true]));
    expect(notify).not.toHaveBeenCalled();

    // Failures of the task's own still add up, with an undelivered result in between
    result = { status: "error", error: "boom" };
    await vi.advanceTimersByTimeAsync(20 * MIN);
    result = { status: "error", error: "Could not deliver the result", transient: true };
    await vi.advanceTimersByTimeAsync(10 * MIN);
    expect(scheduler.get(job!.id)).toMatchObject({ enabled: true, state: { consecutiveFailures: 2 } });
    result = { status: "error", error: "boom" };
    await vi.advanceTimersByTimeAsync(10 * MIN);
    expect(scheduler.get(job!.id)).toMatchObject({ enabled: false, state: { consecutiveFailures: 3 } });
    expect(scheduler.listRuns(job!.id).at(-1)!.transient).toBeUndefined();
  });

  it("keeps the notice of a pause until it could be sent, also across a restart", async () => {
    let online = false;
    const notify = vi.fn<CronNotifier>(async () => {
      if (!online) throw new Error("network down");
    });
    const executor = vi.fn<CronExecutor>(async () => ({ status: "error", error: "boom" }));
    const first = makeScheduler(executor, { notify });
    first.start();
    const { job } = first.create(input());

    await vi.advanceTimersByTimeAsync(30 * MIN);
    expect(first.get(job!.id)!.enabled).toBe(false);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(new CronStore(dir).loadJobs()[0].state.pendingNotice).toMatch(/paused after 3 consecutive failures/);

    await vi.advanceTimersByTimeAsync(5 * MIN);
    expect(notify.mock.calls.length).toBeGreaterThan(2);
    expect(first.get(job!.id)!.state.pendingNotice).toBeDefined();
    first.stop();

    const sent: string[] = [];
    const second = makeScheduler(executor, { notify: async (_job, text) => void sent.push(text) });
    second.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toEqual([expect.stringMatching(/paused after 3 consecutive failures/)]);
    expect(new CronStore(dir).loadJobs()[0].state.pendingNotice).toBeUndefined();
    await vi.advanceTimersByTimeAsync(10 * MIN);
    expect(sent).toHaveLength(1);

    online = true;
  });

  it("stops retrying a notice once it went out, and drops it when the task is resumed", async () => {
    let online = false;
    const notify = vi.fn<CronNotifier>(async () => {
      if (!online) throw new Error("network down");
    });
    const scheduler = makeScheduler(vi.fn<CronExecutor>(async () => ({ status: "error", error: "boom" })), { notify });
    scheduler.start();
    const a = scheduler.create(input({ prompt: "A" })).job!;
    const b = scheduler.create(input({ prompt: "B" })).job!;
    await vi.advanceTimersByTimeAsync(30 * MIN);
    expect(a.state.pendingNotice && b.state.pendingNotice).toBeTruthy();

    scheduler.update(b.id, { enabled: false });
    scheduler.update(b.id, { enabled: true });
    expect(b.state.pendingNotice).toBeUndefined();
    scheduler.update(b.id, { enabled: false });

    online = true;
    await vi.advanceTimersByTimeAsync(2 * MIN);
    expect(a.state.pendingNotice).toBeUndefined();
    const calls = notify.mock.calls.length;
    expect(notify.mock.calls.at(-1)![0].id).toBe(a.id);
    await vi.advanceTimersByTimeAsync(10 * MIN);
    expect(notify).toHaveBeenCalledTimes(calls);
  });

  it("leaves a trace of a run that a gateway restart cut off, without running it again", async () => {
    const first = makeScheduler(() => new Promise(() => {}));
    first.start();
    const { job } = first.create(input());
    await vi.advanceTimersByTimeAsync(10 * MIN);
    expect(new CronStore(dir).loadJobs()[0].state.runningSince).toBe(START + 10 * MIN);
    first.stop();

    await vi.advanceTimersByTimeAsync(MIN);
    const executor = vi.fn<CronExecutor>(async () => ({ status: "ok" }));
    const second = makeScheduler(executor);
    second.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(executor).not.toHaveBeenCalled();
    expect(second.listRuns(job!.id)).toEqual([
      expect.objectContaining({ runNum: 1, status: "error", error: "Interrupted by a gateway restart", transient: true, startedAt: START + 10 * MIN }),
    ]);
    expect(new CronStore(dir).loadJobs()[0].state).toMatchObject({
      lastStatus: "error",
      lastError: "Interrupted by a gateway restart",
      consecutiveFailures: 0,
      nextRunAt: START + 20 * MIN,
    });
    expect(new CronStore(dir).loadJobs()[0].state.runningSince).toBeUndefined();

    // A run that ends normally leaves nothing behind
    await vi.advanceTimersByTimeAsync(9 * MIN);
    expect(executor).toHaveBeenCalledTimes(1);
    expect(new CronStore(dir).loadJobs()[0].state.runningSince).toBeUndefined();
    expect(second.listRuns(job!.id).map((r) => r.status)).toEqual(["error", "ok"]);
  });

  it("deletes the run history of a one-time task dropped after a restart cut it off", async () => {
    const store = new CronStore(dir);
    store.saveJobs([storedJob({ id: "once", schedule: { kind: "at", at: START - MIN }, state: { runCount: 1, consecutiveFailures: 0 } })]);
    store.appendRun({ jobId: "once", runNum: 0, trigger: "manual", scheduledAt: START, startedAt: START, finishedAt: START, status: "ok" });
    const sent: string[] = [];
    const scheduler = makeScheduler(vi.fn(), { notify: async (_job, text) => void sent.push(text) });
    scheduler.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(scheduler.get("once")).toBeUndefined();
    expect(sent).toEqual([expect.stringMatching(/cut off by a gateway restart/)]);
    expect(existsSync(join(dir, "runs", "once.jsonl"))).toBe(false);
  });

  it("returns no runs for a limit of zero or less", () => {
    const store = new CronStore(dir);
    for (let i = 1; i <= 3; i++) {
      store.appendRun({ jobId: "j", runNum: i, trigger: "schedule", scheduledAt: i, startedAt: i, finishedAt: i, status: "ok" });
    }
    expect(store.listRuns("j").map((r) => r.runNum)).toEqual([1, 2, 3]);
    expect(store.listRuns("j", 2).map((r) => r.runNum)).toEqual([2, 3]);
    expect(store.listRuns("j", 0)).toEqual([]);
    expect(store.listRuns("j", -1)).toEqual([]);
  });

  it("falls back to the system timezone for a configured zone that does not exist", () => {
    expect(isValidTimezone("Asia/Shanghai")).toBe(true);
    expect(isValidTimezone("Asia/Beijing")).toBe(false);
    const scheduler = makeScheduler(vi.fn(), { settings: { timezone: "Asia/Beijing" } });
    expect(scheduler.timezone()).toBe(systemTimezone());
    const ts = Date.UTC(2026, 9, 3, 16, 5);
    expect(formatTime(ts, "Asia/Beijing")).toBe(formatTime(ts, systemTimezone()));
  });
});

describe("schedule parsing (review fixes)", () => {
  it("moves a wall-clock time the clocks skip forward, as cron does, never back", () => {
    // 02:00-03:00 does not exist in New York on 8 March 2026
    const viaCron = computeNextRun({ kind: "cron", expr: "30 2 8 3 *", tz: "America/New_York" }, Date.UTC(2026, 2, 1));
    expect(parseDateTime("2026-03-08 02:30", "America/New_York")).toBe(Date.UTC(2026, 2, 8, 7, 30)); // 03:30 EDT
    expect(parseDateTime("2026-03-08 02:30", "America/New_York")).toBe(viaCron);
    expect(parseDateTime("2026-03-29 02:30", "Europe/Berlin")).toBe(Date.UTC(2026, 2, 29, 1, 30)); // 03:30 CEST
    // Times around the gap, and the hour that happens twice in autumn, are untouched
    expect(parseDateTime("2026-03-08 01:30", "America/New_York")).toBe(Date.UTC(2026, 2, 8, 6, 30));
    expect(parseDateTime("2026-03-08 03:30", "America/New_York")).toBe(Date.UTC(2026, 2, 8, 7, 30));
    expect(parseDateTime("2026-11-01 02:30", "America/New_York")).toBe(Date.UTC(2026, 10, 1, 7, 30));
    expect(formatTime(parseDateTime("2026-11-01 01:30", "America/New_York"), "America/New_York")).toBe("2026-11-01 01:30");
  });

  it("takes an offset only after a full date and time, in any of its spellings", () => {
    for (const bad of ["2026-10", "2026-10-04Z", "2026-10-04+08:00", "09:00+08:00", "2026-02-31T09:00Z", "2026-10-04T09:00+25:00"]) {
      expect(parseDateTime(bad, "UTC"), bad).toBeNaN();
    }
    const nine = Date.UTC(2026, 9, 4, 1, 0);
    for (const good of ["2026-10-04T09:00+08", "2026-10-04T09:00+0800", "2026-10-04T09:00:00+08:00", "2026-10-04 09:00 +08:00", "2026-10-04T01:00z"]) {
      expect(parseDateTime(good, "America/New_York"), good).toBe(nine);
    }
    expect(parseDateTime("2026-10-04T09:00-03:30", "UTC")).toBe(Date.UTC(2026, 9, 4, 12, 30));
    expect(parseDateTime("2026-10-04T09:00:00.250Z", "UTC")).toBe(Date.UTC(2026, 9, 4, 9, 0, 0, 250));
  });

  it("posts a scheduled report that only mentions the silent token", () => {
    expect(isSilentOutput("[SILENT]")).toBe(true);
    expect(isSilentOutput("Nothing changed.\n[SILENT]\n")).toBe(true);
    expect(isSilentOutput("Nothing new today. [SILENT]")).toBe(true);
    expect(isSilentOutput("`[SILENT]`.")).toBe(true);
    expect(isSilentOutput("The watcher replied [SILENT] on 3 of 5 runs.\nTwo alerts went out.")).toBe(false);
    expect(isSilentOutput("[SILENT] was returned twice, see below.")).toBe(false);
    expect(isSilentOutput("")).toBe(false);
  });
});
