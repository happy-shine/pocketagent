import type { EngineType } from "../config/schema.js";

export type CronSchedule =
  | { kind: "cron"; expr: string; tz: string }
  | { kind: "at"; at: number };

export type CronRunStatus = "ok" | "silent" | "error" | "timeout" | "skipped";

export interface CronJobState {
  nextRunAt?: number;
  lastRunAt?: number;
  lastStatus?: CronRunStatus;
  lastError?: string;
  lastDurationMs?: number;
  runCount: number;
  consecutiveFailures: number;
  pausedReason?: string;
  // Set while a run is in progress, so that one cut off by a gateway restart leaves a trace
  runningSince?: number;
  // A notice for the task's chat that could not be sent yet; tried again until it goes out
  pendingNotice?: string;
}

export interface CronCreator {
  senderId?: string;
  senderName?: string;
  via: "agent" | "command" | "api";
}

export interface CronJob {
  id: string;
  name: string;
  botId: string;
  chatId: string;
  // Topic of the chat the results go to
  threadId?: string;
  channelType: string;
  isGroup: boolean;
  prompt: string;
  schedule: CronSchedule;
  engine?: EngineType;
  model?: string;
  effort?: string;
  timeoutMs?: number;
  enabled: boolean;
  createdBy: CronCreator;
  createdAt: number;
  updatedAt: number;
  state: CronJobState;
}

export type CronJobInput = Pick<CronJob, "botId" | "chatId" | "channelType" | "isGroup" | "prompt" | "schedule" | "createdBy"> &
  Partial<Pick<CronJob, "threadId" | "name" | "engine" | "model" | "effort" | "timeoutMs">>;

export type CronJobPatch = Partial<Pick<CronJob, "name" | "prompt" | "schedule" | "engine" | "model" | "effort" | "timeoutMs" | "enabled">>;

export type CronTrigger = "schedule" | "manual";

export interface CronRunContext {
  runNum: number;
  trigger: CronTrigger;
  scheduledAt: number;
  startedAt: number;
  timeoutMs: number;
}

export interface CronExecutionResult {
  status: Exclude<CronRunStatus, "skipped">;
  output?: string;
  error?: string;
  // With status "error" or "timeout": the failure was not the task's own (its result could not be delivered,
  // the bot was not connected). The run is recorded as failed but does not count towards pausing the task.
  transient?: boolean;
  // The task did not run at all (its bot was not connected). A one-time task is then kept and tried again soon,
  // where any other outcome is its one run.
  notRun?: boolean;
  // Set when the job can no longer run at all (bot removed, chat de-authorized) and should be paused
  pauseReason?: string;
}

export interface CronRunRecord {
  jobId: string;
  runNum: number;
  trigger: CronTrigger;
  scheduledAt: number;
  startedAt: number;
  finishedAt: number;
  status: CronRunStatus;
  output?: string;
  /** Legacy: records written before full output was kept only have the first 500 characters */
  outputPreview?: string;
  error?: string;
  /** A failure that did not count towards pausing the task: an undelivered result, a gateway restart */
  transient?: boolean;
}

export interface SchedulerSettings {
  enabled: boolean;
  maxConcurrent: number;
  defaultTimeoutMs: number;
  catchUpGraceMs: number;
  minIntervalMs: number;
  maxJobsPerChat: number;
  timezone?: string;
}
