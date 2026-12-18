import { redactSecrets } from "../memory/store.js";
import { readHandoverNote } from "./handover-note.js";
import { replyBodies, stripReplyPrefix } from "./title.js";
import type { Session, EngineType, SessionHistoryItem } from "./types.js";

// The latest messages are what the next one is about; of older ones the gist will do
const RECENT_TURNS = 8;
const RECENT_FULL = 3;
const RECENT_CHARS = 4000;
const OLDER_CHARS = 800;

/** The session's history without the message being sent: it is recorded before its turn runs, and is in the prompt. */
function earlierTurns(session: Session, prompt?: string): SessionHistoryItem[] {
  const turns = session.turns ?? [];
  const last: SessionHistoryItem | undefined = turns[turns.length - 1];
  if (!prompt || last?.role !== "user") return turns;
  // The prompt quotes a replied-to message in another form, so only the message itself is looked for
  const bodies = last.replyPrefix === undefined ? replyBodies(last.text) : [stripReplyPrefix(last.text, last.replyPrefix)];
  return bodies.some((body) => body && prompt.includes(body)) ? turns.slice(0, -1) : turns;
}

function roleTag(turn: SessionHistoryItem): string {
  if (turn.role === "assistant") return `Assistant (${turn.engine ?? "agent"})`;
  if (turn.role === "system") return "System";
  return turn.author ? `User (${turn.author})` : "User";
}

/**
 * The last `max` turns as another engine gets them: long texts cut, and credentials taken out, since the other
 * engine is another provider.
 */
function shownTurns(turns: SessionHistoryItem[], max: number): SessionHistoryItem[] {
  const recent = turns.slice(-max);
  return recent.map((turn, i) => {
    const limit = i >= recent.length - RECENT_FULL ? RECENT_CHARS : OLDER_CHARS;
    const text = redactSecrets(turn.text).text;
    return { ...turn, text: text.length > limit ? `${text.slice(0, limit)}... [truncated]` : text };
  });
}

/**
 * Generate context handover primer when switching from one engine to another,
 * or when an engine is newly invoked mid-session.
 */
export function buildContextHandoverPrimer(
  session: Session,
  targetEngine: EngineType,
  workspaceDir: string,
  maxRecentTurns: number = RECENT_TURNS,
  prompt?: string,
): string | null {
  const turns = earlierTurns(session, prompt);
  if (turns.length === 0) {
    return null;
  }

  const prevEngine = session.lastEngine || (session.activeEngine !== targetEngine ? session.activeEngine : null);
  const recentTurns = shownTurns(turns, maxRecentTurns);

  const lines: string[] = [];
  lines.push(`[Context Handover Notice]`);
  if (prevEngine && prevEngine !== targetEngine) {
    lines.push(`This session previously ran on ${prevEngine}. The user has now switched the active engine to ${targetEngine}.`);
  } else {
    lines.push(`This is an existing session continuing with ${targetEngine}.`);
  }
  lines.push(`Workspace: ${workspaceDir}`);
  const note = readHandoverNote(workspaceDir);
  // The note sums up what came before the few messages shown, so it stays however old it is; one from before
  // the session is a leftover in a reused workspace
  if (note && note.at >= (session.createdAt ?? 0)) {
    lines.push(
      "",
      `[Handover note, written by the previous conversation on ${new Date(note.at).toISOString().slice(0, 16).replace("T", " ")} UTC. ` +
        "The messages below may be newer]",
      redactSecrets(note.text).text,
      "[End of the note]",
      "",
    );
  }
  lines.push(`Below is the recent conversation history in this session:`);
  lines.push("");

  for (const turn of recentTurns) {
    lines.push(`--- ${roleTag(turn)} ---`);
    lines.push(turn.text);
    lines.push("");
  }

  lines.push(`[End of Context Handover] Please continue assisting the user seamlessly based on the above context.`);
  return lines.join("\n");
}

/** The turns that occurred on other engines since targetEngine last spoke; all of them if it never did. */
function turnsSince(session: Session, targetEngine: EngineType, prompt?: string): SessionHistoryItem[] {
  const turns = earlierTurns(session, prompt);
  for (let i = turns.length - 1; i >= 0; i--) {
    if (turns[i].role === "assistant" && turns[i].engine === targetEngine) return turns.slice(i + 1);
  }
  return turns;
}

/**
 * Calculate delta turns that occurred on other engines since targetEngine last spoke, as they are to be shown to
 * it: the latest ones only, cut and redacted like those of the primer.
 */
export function getDeltaTurnsForEngine(
  session: Session,
  targetEngine: EngineType,
  prompt?: string,
): SessionHistoryItem[] {
  return shownTurns(turnsSince(session, targetEngine, prompt), RECENT_TURNS);
}

/** What an engine missed while others ran the session, as a block to put before its next prompt; null if nothing. */
export function buildContextUpdate(session: Session, targetEngine: EngineType, prompt?: string): string | null {
  const missed = turnsSince(session, targetEngine, prompt);
  if (missed.length === 0) return null;
  const shown = shownTurns(missed, RECENT_TURNS);
  const lines = ["[Context Update while you were away]"];
  if (missed.length > shown.length) lines.push(`[${missed.length - shown.length} earlier messages are left out]`);
  for (const turn of shown) lines.push(`[${roleTag(turn)}]: ${turn.text}`);
  return lines.join("\n");
}
