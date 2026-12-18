import { renameSync, statSync } from "node:fs";

const MIN_NODE_MAJOR = 22;

export interface DoctorInput {
  nodeVersion: string;
  // Why the config could not be read, if it could not
  configError?: string;
  configWarnings: string[];
  engines: Array<{ name: string; binary: string; found: boolean; isDefault: boolean }>;
  bots: Array<{ name: string; hasToken: boolean }>;
  port?: { number: number; state: "free" | "gateway" | "taken" };
}

export interface DoctorReport {
  lines: string[];
  problems: number;
}

/**
 * What `pa doctor` prints. It ends with a verdict that follows from the checks: it used to say "Ready to run"
 * whatever they had found.
 */
export function doctorReport(input: DoctorInput): DoctorReport {
  const lines: string[] = [];
  let problems = 0;
  const bad = (text: string) => {
    problems++;
    lines.push(`  ✗ ${text}`);
  };
  const good = (text: string) => lines.push(`  ✓ ${text}`);
  const note = (text: string) => lines.push(`  - ${text}`);

  const major = Number(input.nodeVersion.replace(/^v/, "").split(".")[0]);
  if (major >= MIN_NODE_MAJOR) good(`Node.js ${input.nodeVersion}`);
  else bad(`Node.js ${input.nodeVersion} is too old: PocketAgent needs ${MIN_NODE_MAJOR} or newer`);

  if (input.configError !== undefined) {
    bad(`Config: ${input.configError}`);
    return { lines, problems };
  }
  good("Config file parsed");
  for (const warning of input.configWarnings) note(`Config: ${warning}`);

  lines.push("", "Engines:");
  for (const engine of input.engines) {
    if (engine.found) good(`${engine.name} (${engine.binary})`);
    else if (engine.isDefault) bad(`${engine.name} (${engine.binary}) is the default engine but was not found`);
    else note(`${engine.name} not found (${engine.binary})`);
  }
  if (input.engines.every((engine) => !engine.found)) bad("No engine CLI is installed: the bots would have nothing to talk to");

  lines.push("", "Bots:");
  if (input.bots.length === 0) bad("No bots configured: add one under bots: in config.yaml or in the dashboard");
  for (const bot of input.bots) {
    if (bot.hasToken) good(bot.name);
    else bad(`${bot.name} has no token, so it cannot connect`);
  }

  if (input.port) {
    lines.push("");
    if (input.port.state === "free") good(`Port ${input.port.number} is free`);
    else if (input.port.state === "gateway") good(`Port ${input.port.number} is in use by the running gateway`);
    else bad(`Port ${input.port.number} is in use by another program: change gateway.port or stop that program`);
  }

  return { lines, problems };
}

/** Moves a log aside once it has grown past `maxBytes`, keeping one old copy; logs were appended to without end. */
export function rotateLog(path: string, maxBytes = 20 * 1024 * 1024): boolean {
  try {
    if (statSync(path).size <= maxBytes) return false;
    renameSync(path, `${path}.1`);
    return true;
  } catch {
    return false;
  }
}
