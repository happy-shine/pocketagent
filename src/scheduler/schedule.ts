import { Cron } from "croner";
import type { CronJob, CronRunContext, CronSchedule } from "./types.js";

export const SILENT_TOKEN = "[SILENT]";

const INTERVAL_SAMPLE_RUNS = 6;

export function systemTimezone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

export function isValidTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export function computeNextRun(schedule: CronSchedule, after: number): number | undefined {
  if (schedule.kind === "at") {
    return schedule.at > after ? schedule.at : undefined;
  }
  const next = new Cron(schedule.expr, { timezone: schedule.tz }).nextRun(new Date(after));
  return next?.getTime();
}

/** Returns an error message, or null when the schedule is acceptable. */
export function validateSchedule(schedule: CronSchedule, opts: { now: number; minIntervalMs: number }): string | null {
  if (schedule.kind === "at") {
    if (!Number.isFinite(schedule.at)) return "Invalid `at` time";
    if (schedule.at <= opts.now) return "`at` time must be in the future";
    return null;
  }

  if (!isValidTimezone(schedule.tz)) return `Invalid timezone: ${schedule.tz}`;

  const fields = schedule.expr.trim().split(/\s+/);
  if (!schedule.expr.trim().startsWith("@") && fields.length !== 5) {
    return "Cron expression must have 5 fields: minute hour day-of-month month day-of-week";
  }

  let runs: Date[];
  try {
    runs = new Cron(schedule.expr, { timezone: schedule.tz }).nextRuns(INTERVAL_SAMPLE_RUNS, new Date(opts.now));
  } catch (err) {
    return `Invalid cron expression: ${err instanceof Error ? err.message : String(err)}`;
  }
  if (runs.length === 0) return "Cron expression never fires";

  for (let i = 1; i < runs.length; i++) {
    if (runs[i].getTime() - runs[i - 1].getTime() < opts.minIntervalMs) {
      return `Schedule fires too often (minimum interval is ${Math.round(opts.minIntervalMs / 60000)} minutes)`;
    }
  }
  return null;
}

/**
 * Parses the flat schedule fields used by the HTTP API and chat command:
 * `cron` (+ optional `tz`) for recurring jobs, or `at` (ISO string or epoch ms) for one-shot jobs.
 */
export function parseScheduleInput(
  input: { cron?: unknown; tz?: unknown; at?: unknown },
  defaultTz: string,
): { schedule?: CronSchedule; error?: string } {
  const hasCron = typeof input.cron === "string" && input.cron.trim() !== "";
  const hasAt = input.at !== undefined && input.at !== null && input.at !== "";
  if (hasCron && hasAt) return { error: "Specify either `cron` or `at`, not both" };

  const tz = typeof input.tz === "string" && input.tz.trim() ? input.tz.trim() : defaultTz;
  if (!isValidTimezone(tz)) return { error: `Invalid timezone: ${tz}` };

  if (hasCron) {
    return { schedule: { kind: "cron", expr: (input.cron as string).trim(), tz } };
  }
  if (hasAt) {
    const at = typeof input.at === "number" ? input.at : parseDateTime(String(input.at), tz);
    if (!Number.isFinite(at)) return { error: `Invalid \`at\` time: ${String(input.at)}` };
    return { schedule: { kind: "at", at } };
  }
  return { error: "Missing schedule: provide `cron` (e.g. \"0 8 * * *\") or `at` (ISO 8601 time)" };
}

// A date, then optionally a time, then (only after a time) where that time is: "Z" or an offset like +08:00, +0800
// or +08. Read by hand rather than with Date.parse, which takes "2026-10" for a date and rejects "+08".
const DATETIME_RE =
  /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?\s*(Z|[+-]\d{2}(?::?\d{2})?)?)?$/i;

/**
 * Parses an ISO 8601 time; a wall-clock time without offset ("2026-10-04 09:00") is read in `tz`, and a date alone as
 * its midnight. NaN for times that do not exist, such as 31 February. A wall-clock time skipped when the clocks go
 * forward (02:30 on that night) is moved forward by the hour skipped, to 03:30, as cron schedules do.
 */
export function parseDateTime(text: string, tz: string): number {
  // Anything else would be read in the machine's timezone rather than `tz`
  const m = DATETIME_RE.exec(text.trim());
  // Another notation that names its own zone ("Sat, 31 Jan 2026 15:00:00 +0000") means one moment wherever it is read
  if (!m) return /(?:\bGMT|\bUTC|\bZ|[+-]\d{2}:?\d{2})\)?\s*$/i.test(text.trim()) ? Date.parse(text.trim()) : NaN;
  const [y, mo, d, h, mi, sec] = m.slice(1, 7).map((v) => Number(v ?? 0));
  const ms = m[7] ? Math.floor(Number(`0.${m[7]}`) * 1000) : 0;
  const asUtc = Date.UTC(y, mo - 1, d, h, mi, sec);
  // Date.UTC rolls 02-31 over to 3 March and 25:00 to the next day
  const check = new Date(asUtc);
  if (check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d || check.getUTCHours() !== h || mi > 59 || sec > 59) return NaN;

  const zone = m[8];
  if (zone) {
    if (zone.toUpperCase() === "Z") return asUtc + ms;
    const hours = Number(zone.slice(1, 3));
    const minutes = Number(zone.slice(-2)) * (zone.length > 3 ? 1 : 0);
    if (hours > 23 || minutes > 59) return NaN;
    return asUtc + ms - (zone[0] === "-" ? -1 : 1) * (hours * 60 + minutes) * 60_000;
  }

  // Second pass corrects the offset when the first guess lands on the other side of a DST change
  const guess = asUtc - tzOffsetMs(asUtc, tz);
  const exact = asUtc - tzOffsetMs(guess, tz);
  // Reads back differently only for a time the clocks skipped; of the two readings the earlier one would fire an
  // hour before the time asked for
  if (exact + tzOffsetMs(exact, tz) !== asUtc) return Math.max(guess, exact) + ms;
  return exact + ms;
}

function wallClockParts(ts: number, tz: string): Record<string, number> {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(new Date(ts));
  const out: Record<string, number> = {};
  for (const p of parts) {
    if (p.type !== "literal") out[p.type] = Number(p.value);
  }
  return out;
}

function tzOffsetMs(ts: number, tz: string): number {
  const p = wallClockParts(ts, tz);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - (ts - (((ts % 1000) + 1000) % 1000));
}

/** Falls back to the system timezone for a zone name the system does not know, rather than failing the view. */
export function formatTime(ts: number, tz: string): string {
  let p: Record<string, number>;
  try {
    p = wallClockParts(ts, tz);
  } catch {
    p = wallClockParts(ts, systemTimezone());
  }
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${p.year}-${pad(p.month)}-${pad(p.day)} ${pad(p.hour)}:${pad(p.minute)}`;
}

export function describeSchedule(schedule: CronSchedule, displayTz: string): string {
  if (schedule.kind === "at") return `once at ${formatTime(schedule.at, displayTz)} (${displayTz})`;
  return `\`${schedule.expr}\` (${schedule.tz})`;
}

export function scheduleTimezone(schedule: CronSchedule, fallback: string): string {
  return schedule.kind === "cron" ? schedule.tz : fallback;
}

export function buildCronPrompt(job: CronJob, run: CronRunContext, displayTz: string): string {
  const tz = scheduleTimezone(job.schedule, displayTz);
  let header = `[Scheduled task "${job.name}" (id: ${job.id}) · run #${run.runNum} · ${formatTime(run.scheduledAt, tz)} ${tz}`;
  if (run.trigger === "manual") {
    header += " · triggered manually";
  } else if (run.startedAt - run.scheduledAt > 2 * 60 * 1000) {
    header += ` · delayed, started at ${formatTime(run.startedAt, tz)}`;
  }
  header += "]";

  return [
    header,
    "This run was started automatically by the scheduler and nobody is waiting at the keyboard. " +
      "Do not ask questions or wait for confirmation: complete the task and reply with the final result, which will be posted to the chat.",
    `If there is nothing worth reporting this time, reply with exactly ${SILENT_TOKEN} and nothing will be sent.`,
    "Files in the current working directory persist between runs of this task, so you can keep state there.",
    "---",
    job.prompt,
  ].join("\n");
}

/**
 * Whether a scheduled run's result asks to post nothing: it is the silent token, or ends with it ("Nothing new
 * today. [SILENT]", which models write often). A report that only mentions the token on its way is posted.
 */
export function isSilentOutput(output: string): boolean {
  // Models also wrap the token in code or bold marks, or put a full stop after it
  return output.replace(/[\s`*_.。]+$/u, "").endsWith(SILENT_TOKEN);
}

/**
 * Whether a chat turn's final text asks to post nothing: it is the silent token, or ends with it on a line of
 * its own. Stricter than isSilentOutput, since a chat reply may well end a sentence with the token.
 */
export function isSilentReply(output: string): boolean {
  const lines = output.trim().split("\n");
  return lines[lines.length - 1].trim() === SILENT_TOKEN;
}

/** Scheduled runs use a stable session id so each task keeps its own workspace directory. */
export function cronSessionId(jobId: string): string {
  return `cron-${jobId}`;
}
