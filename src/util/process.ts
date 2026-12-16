import { spawnSync } from "node:child_process";

/**
 * Whether a process started after `time` (ms). A PID saved earlier then no longer means the same process: after a
 * crash or reboot the system hands the number to an unrelated program, which must be neither trusted nor killed.
 * False when the start time cannot be told (no usable `ps`).
 */
export function startedAfter(pid: number, time: unknown): boolean {
  if (typeof time !== "number") return false;
  const ps = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf-8", env: { ...process.env, LC_ALL: "C" } });
  const started = ps.status === 0 ? Date.parse(ps.stdout.trim()) : NaN;
  // Some slack for clock adjustments
  return Number.isFinite(started) && started > time + 60_000;
}
