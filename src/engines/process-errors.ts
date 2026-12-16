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
    // A process that never started emits no "exit"
    if (proc.pid === undefined) onSpawnError?.();
  });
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

/** Reads an engine's stderr, which would block the process once the pipe is full, and returns its latest lines. */
export function collectStderr(proc: ChildProcess): () => string {
  let tail = "";
  proc.stderr?.on("data", (chunk: Buffer) => {
    tail = (tail + chunk.toString()).slice(-STDERR_TAIL_CHARS);
  });
  return () => tail.trim().split("\n").slice(-3).join("\n");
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
  const how = proc.signalCode ? ` (${proc.signalCode})` : proc.exitCode !== null ? ` (code ${proc.exitCode})` : "";
  return `${name} stopped before it finished${how}${stderr ? `: ${stderr}` : ""}`;
}
