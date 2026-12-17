import type { Session } from "./types.js";

const MAX_AUTO_TITLE = 40;

/** A session's first message cut down to a title; undefined if it says too little to tell the session by. */
export function titleFromMessage(text: string): string | undefined {
  const line = text
    .replace(/^\[In reply to [\s\S]*?\]\n/, "")
    .replace(/```[\s\S]*?(?:```|$)/g, " ")
    .replace(/https?:\/\/(?:www\.)?([^\s/]+)\S*/g, "$1")
    .replace(/<@!?\d+>|@\w+/g, " ")
    .split("\n")
    .map((l) => l.replace(/^[#>*\-\s]+/, "").replace(/\s+/g, " ").trim())
    .find((l) => [...l].length >= 4);
  return line && cleanTitle(line);
}

/** One line of limited length without quotes or a closing full stop. */
export function cleanTitle(title: string): string | undefined {
  const text = title.replace(/\s+/g, " ").trim().replace(/^["'“”「『《]+|["'“”」』》。.]+$/g, "").trim();
  const chars = [...text];
  return chars.length > MAX_AUTO_TITLE ? `${chars.slice(0, MAX_AUTO_TITLE - 1).join("").trim()}…` : text || undefined;
}

/** What to call a session in lists, also one from before sessions were given titles. */
export function sessionLabel(session: Session): string {
  if (session.title) return session.title;
  for (const turn of session.turns ?? []) {
    const title = turn.role === "user" ? titleFromMessage(turn.text) : undefined;
    if (title) return title;
  }
  return "Untitled";
}
