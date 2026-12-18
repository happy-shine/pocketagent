import type { ChildProcess } from "node:child_process";
import type { Logger } from "pino";

/**
 * Logs an engine process's own failures. Without a listener, Node throws them as uncaught exceptions, which stops the
 * whole gateway: EPIPE when the CLI quits before it has read its prompt, ENOENT when its binary cannot be started.
 */
export function handleProcessErrors(proc: ChildProcess, log: Logger, sessionId: string, onSpawnError?: () => void): void {
  proc.stdin?.on("error", (err) => {
    log.warn({ sessionId, error: err.message }, "Could not write to the engine process");
  });
  proc.on("error", (err) => {
    log.error({ sessionId, error: err.message }, "Engine process error");
    if (proc.pid === undefined) spawnErrors.set(proc, err);
    // A process that never started emits no "exit"
    if (proc.pid === undefined) onSpawnError?.();
  });
}

// Why a process never started, kept for the message the user gets
const spawnErrors = new WeakMap<ChildProcess, NodeJS.ErrnoException>();

/**
 * What to tell the user when an engine's CLI could not be started at all, or undefined if it did start. "spawn agy
 * ENOENT" or an exit code says nothing to someone in a chat; the missing program and where to set it does.
 */
export function describeSpawnFailure(name: string, proc: ChildProcess, err?: unknown): string | undefined {
  const failure = (err as NodeJS.ErrnoException | undefined) ?? spawnErrors.get(proc);
  if (!failure || proc.pid !== undefined) return undefined;
  const binary = proc.spawnfile || name;
  if (failure.code === "ENOENT") {
    return `Could not start ${name}: the program "${binary}" was not found on this machine. Install it, or set its path under engines in config.yaml, or pick another engine with /engine.`;
  }
  if (failure.code === "EACCES") {
    return `Could not start ${name}: "${binary}" is not allowed to run (check its file permissions).`;
  }
  return `Could not start ${name}: ${failure.message}`;
}

const KILL_GRACE_MS = 5000;
const STDERR_TAIL_CHARS = 2000;

export function isRunning(proc: ChildProcess): boolean {
  return proc.exitCode === null && proc.signalCode === null;
}

/** Ends an engine process, by force if it does not go on its own. */
export function terminate(proc: ChildProcess): void {
  if (!isRunning(proc)) return;
  proc.kill("SIGTERM");
  setTimeout(() => {
    if (isRunning(proc)) proc.kill("SIGKILL");
  }, KILL_GRACE_MS).unref();
}

/**
 * Ends several engine processes and returns once they are gone: asks first, forces what is still there after
 * `graceMs`. For shutdown, where the caller exits right afterwards and a timer that kills later would never fire.
 */
export async function terminateAll(procs: Iterable<ChildProcess>, graceMs = 2000): Promise<void> {
  const running = [...procs].filter((proc) => proc.pid !== undefined && isRunning(proc));
  if (running.length === 0) return;
  const exited = (proc: ChildProcess) =>
    new Promise<void>((resolve) => {
      if (!isRunning(proc)) resolve();
      else proc.once("exit", () => resolve());
    });
  const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms).unref());
  for (const proc of running) proc.kill("SIGTERM");
  await Promise.race([Promise.all(running.map(exited)), wait(graceMs)]);
  const stubborn = running.filter(isRunning);
  if (stubborn.length === 0) return;
  for (const proc of stubborn) proc.kill("SIGKILL");
  await Promise.race([Promise.all(stubborn.map(exited)), wait(500)]);
}

/**
 * Reads an engine's stderr, which would block the process once the pipe is full, and returns its latest lines.
 * Command-line tools put the reason first ("error: unexpected argument ...") and usage hints after it, so the first
 * such line is kept in front of the tail. `reset()` forgets what was read so far.
 */
export function collectStderr(proc: ChildProcess): (() => string) & { reset(): void } {
  let tail = "";
  let firstError = "";
  proc.stderr?.on("data", (chunk: Buffer) => {
    const text = chunk.toString();
    if (!firstError) firstError = /^\s*error:.*$/im.exec(tail + text)?.[0].trim().slice(0, 300) ?? "";
    tail = (tail + text).slice(-STDERR_TAIL_CHARS);
  });
  const read = () => {
    const last = tail.trim().split("\n").slice(-3).join("\n");
    return firstError && !last.includes(firstError) ? `${firstError}\n${last}` : last;
  };
  // A process kept between turns: what it wrote during an earlier turn does not explain a later failure
  return Object.assign(read, {
    reset: () => {
      tail = "";
      firstError = "";
    },
  });
}

/** Why a turn got no result: the process ended during it. */
export async function describeExit(name: string, proc: ChildProcess, stderr: string): Promise<string> {
  if (isRunning(proc) && proc.pid !== undefined) {
    // The output ends a moment before the process does
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 2000);
      proc.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
  const notStarted = describeSpawnFailure(name, proc);
  if (notStarted) return notStarted;
  const how = proc.signalCode ? ` (${proc.signalCode})` : proc.exitCode !== null ? ` (code ${proc.exitCode})` : "";
  return `${name} stopped before it finished${how}${stderr ? `: ${stderr}` : ""}`;
}
