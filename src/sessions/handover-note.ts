import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * What an engine conversation wrote down for its successor before it was replaced (see the Antigravity adapter).
 * Kept in the session's workspace, so any engine that continues the session gets it.
 */
const FILE = "pocketagent-handover.md";
const MAX_CHARS = 8000;
// Anything shorter is no note but an acknowledgement
const MIN_CHARS = 40;

export const HANDOVER_NOTE_PROMPT = `[PocketAgent, not a chat message] This conversation has become too long and is about to be replaced by a new one. The new one knows nothing of it except what you write now, plus the last few chat messages.

Write the handover note for yourself, in the language of the chat, at most 600 words:
1. What each open task is about and where it stands; what you said you would still do.
2. Decisions made, and what people asked for, corrected or said they prefer, in their words.
3. Exact things that are hard to find again: file paths, commands, ids, numbers, links.
4. What was tried and did not work, and why.

Leave out what is finished and no longer matters, and what a person could not want repeated (passwords, tokens). Reply with the note only. Do not call tools, continue any task or send messages: nobody in the chat sees this.`;

export function saveHandoverNote(workspaceDir: string, note: string): boolean {
  const text = note.trim();
  if (text.length < MIN_CHARS) return false;
  const dir = join(workspaceDir, ".agents");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, FILE), text.slice(0, MAX_CHARS));
  return true;
}

/** `at` is when the note was written. */
export function readHandoverNote(workspaceDir: string): { text: string; at: number } | undefined {
  const path = join(workspaceDir, ".agents", FILE);
  try {
    const text = readFileSync(path, "utf-8").trim();
    return text ? { text, at: statSync(path).mtimeMs } : undefined;
  } catch {
    return undefined;
  }
}

/** Removes the note, for a conversation that was replaced without writing one: an older note is not its handover. */
export function clearHandoverNote(workspaceDir: string): void {
  rmSync(join(workspaceDir, ".agents", FILE), { force: true });
}
