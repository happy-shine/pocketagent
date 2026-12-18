import { tokenEnvNames } from "../config/loader.js";

// Set by a coding agent for the commands it runs. A gateway started from such a shell (an agent asked to restart
// or deploy PocketAgent) would hand another session's identity on to every CLI it starts.
const AGENT_SESSION_VARS = [
  "POCKETAGENT_SESSION_ID",
  "POCKETAGENT_STEER_URL",
  "CLAUDECODE",
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_CODE_CHILD_SESSION",
  "CLAUDE_CODE_SSE_PORT",
];

/** The gateway's environment without what belongs to an agent session that happened to start it. */
export function withoutAgentSessionVars(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const clean = { ...env };
  for (const name of AGENT_SESSION_VARS) delete clean[name];
  return clean;
}

/**
 * Environment for an engine CLI or a background job: the gateway's own, minus the variables config.yaml takes bot
 * tokens from (`token: "${TELEGRAM_BOT_TOKEN}"`). The agent runs shell commands for whoever may talk to the bot,
 * and `env` should not print the bot's token. An `undefined` in `extra` removes that variable.
 */
export function engineEnv(extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env = withoutAgentSessionVars();
  for (const name of tokenEnvNames()) delete env[name];
  for (const [name, value] of Object.entries(extra)) {
    if (value === undefined) delete env[name];
    else env[name] = value;
  }
  return env;
}
