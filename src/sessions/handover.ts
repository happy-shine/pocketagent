import { readHandoverNote } from "./handover-note.js";
import type { Session, EngineType, SessionHistoryItem } from "./types.js";

// The latest messages are what the next one is about; of older ones the gist will do
const RECENT_FULL = 3;
const RECENT_CHARS = 4000;
const OLDER_CHARS = 800;

/** The session's history without the message being sent: it is recorded before its turn runs, and is in the prompt. */
function earlierTurns(session: Session, prompt?: string): SessionHistoryItem[] {
  const turns = session.turns ?? [];
  const last = turns[turns.length - 1];
  if (!prompt || last?.role !== "user") return turns;
  const text = last.text.replace(/^\[In reply to [\s\S]*?\]\n/, "");
  return text && prompt.includes(text) ? turns.slice(0, -1) : turns;
}

/**
 * Generate context handover primer when switching from one engine to another,
 * or when an engine is newly invoked mid-session.
 */
export function buildContextHandoverPrimer(
  session: Session,
  targetEngine: EngineType,
  workspaceDir: string,
  maxRecentTurns: number = 8,
  prompt?: string,
): string | null {
  const turns = earlierTurns(session, prompt);
  if (turns.length === 0) {
    return null;
  }

  const prevEngine = session.lastEngine || (session.activeEngine !== targetEngine ? session.activeEngine : null);
  const recentTurns = turns.slice(-maxRecentTurns);

  const lines: string[] = [];
  lines.push(`[Context Handover Notice]`);
  if (prevEngine && prevEngine !== targetEngine) {
    lines.push(`This session previously ran on ${prevEngine}. The user has now switched the active engine to ${targetEngine}.`);
  } else {
    lines.push(`This is an existing session continuing with ${targetEngine}.`);
  }
  lines.push(`Workspace: ${workspaceDir}`);
  const note = readHandoverNote(workspaceDir);
  if (note) {
    lines.push(
      "",
      `[Handover note, written by the previous conversation on ${new Date(note.at).toISOString().slice(0, 16).replace("T", " ")} UTC. ` +
        "The messages below may be newer]",
      note.text,
      "[End of the note]",
      "",
    );
  }
  lines.push(`Below is the recent conversation history in this session:`);
  lines.push("");

  for (const [i, turn] of recentTurns.entries()) {
    const max = i >= recentTurns.length - RECENT_FULL ? RECENT_CHARS : OLDER_CHARS;
    const roleTag = turn.role === "assistant"
      ? `Assistant (${turn.engine ?? "agent"})`
      : turn.role === "system" ? "System" : turn.author ? `User (${turn.author})` : "User";
    const textSnippet = turn.text.length > max ? `${turn.text.slice(0, max)}... [truncated]` : turn.text;
    lines.push(`--- ${roleTag} ---`);
    lines.push(textSnippet);
    lines.push("");
  }

  lines.push(`[End of Context Handover] Please continue assisting the user seamlessly based on the above context.`);
  return lines.join("\n");
}

/**
 * Calculate delta turns that occurred on other engines since targetEngine last spoke.
 */
export function getDeltaTurnsForEngine(
  session: Session,
  targetEngine: EngineType,
  prompt?: string,
): SessionHistoryItem[] {
  const turns = earlierTurns(session, prompt);
  if (turns.length === 0) return [];

  // Find the index of the last assistant turn made by targetEngine
  let lastTargetIndex = -1;
  for (let i = turns.length - 1; i >= 0; i--) {
    const t = turns[i];
    if (t.role === "assistant" && t.engine === targetEngine) {
      lastTargetIndex = i;
      break;
    }
  }

  // If targetEngine never spoke in this session, return all turns
  if (lastTargetIndex === -1) {
    return turns;
  }

  // Return turns that happened strictly after targetEngine's last response
  return turns.slice(lastTargetIndex + 1);
}
