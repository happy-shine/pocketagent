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
