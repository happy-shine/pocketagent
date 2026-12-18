import type { Session, SessionHistoryItem } from "./types.js";

const MAX_AUTO_TITLE = 40;
const REPLY_PREFIX = "[In reply to ";


/**
 * What a reply as recorded in history ("[In reply to Name: quote]\nmessage") may be without the quote, longest
 * first. A quote can hold "]\n" itself, so the text alone does not say where it ends.
 */
export function replyBodies(text: string): string[] {
  if (!text.startsWith(REPLY_PREFIX)) return [text];
  const bodies: string[] = [];
  for (let at = text.indexOf("]\n"); at >= 0; at = text.indexOf("]\n", at + 1)) bodies.push(text.slice(at + 2));
  return bodies.length > 0 ? bodies : [text];
}

/**
 * A reply without the quoted message in front of it. Exact with the length of that prefix; without it the quote is
 * taken to end as late as it can, so that whatever is left is the sender's own words.
 */
export function stripReplyPrefix(text: string, prefixLength?: number): string {
  if (prefixLength !== undefined) return text.startsWith(REPLY_PREFIX) ? text.slice(prefixLength) : text;
  const bodies = replyBodies(text);
  return bodies.filter(Boolean).at(-1) ?? bodies[0];
}

/** A session's first message cut down to a title; undefined if it says too little to tell the session by. */
export function titleFromMessage(text: string, replyPrefix?: number): string | undefined {
  const line = stripReplyPrefix(text, replyPrefix)
    // The mark the Telegram adapter puts on a forwarded message says whose words follow, not what they are about
    .replace(/^\[Forwarded from [^\]\n]*\]\n/, "")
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
  const turns: SessionHistoryItem[] = session.turns ?? [];
  for (const turn of turns) {
    const title = turn.role === "user" ? titleFromMessage(turn.text, turn.replyPrefix) : undefined;
    if (title) return title;
  }
  return "Untitled";
}
