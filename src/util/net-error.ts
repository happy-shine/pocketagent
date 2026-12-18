const NETWORK_CODES = new Set([
  "ECONNRESET", "ECONNREFUSED", "ECONNABORTED", "ETIMEDOUT", "ENOTFOUND", "EAI_AGAIN", "EPIPE", "EHOSTUNREACH", "ENETUNREACH",
  "ENETDOWN", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_SOCKET", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT", "UND_ERR_ABORTED",
]);
const NETWORK_TEXT_RE =
  /socket hang up|socket disconnected|network request for .* failed|fetch failed|other side closed|connect timeout|getaddrinfo/i;

/**
 * Whether a request failed on its way (no connection, proxy down), as opposed to being refused by the server.
 * A request given up on counts: discord.js aborts one that stalls for 15 seconds, which is what a proxy going down
 * looks like. No caller cancels requests itself; one that does must check its own signal before asking here.
 */
export function isNetworkError(err: unknown): boolean {
  for (let e: any = err, depth = 0; e && typeof e === "object" && depth < 5; e = e.error ?? e.cause, depth++) {
    if (typeof e.code === "string" && NETWORK_CODES.has(e.code)) return true;
    if (e.name === "AbortError") return true;
    if (typeof e.message === "string" && NETWORK_TEXT_RE.test(e.message)) return true;
  }
  return false;
}

/**
 * Marks the error of a message that was sent in several parts of which the first ones arrived. `unsentText` is
 * what is left to send, where the adapter can say it in the form it was given the text in.
 */
export function markPartlySent<E extends Error>(err: E, sentIds: string[], unsentText?: string): E {
  if (sentIds.length === 0) return err;
  return Object.assign(err, { sentIds: [...sentIds], unsentText });
}

/** The parts of a message that arrived before the error, if any did. */
export function partlySent(err: unknown): { sentIds: string[]; unsentText?: string } | undefined {
  const e = err as { sentIds?: unknown; unsentText?: unknown } | null;
  if (!e || typeof e !== "object" || !Array.isArray(e.sentIds) || e.sentIds.length === 0) return undefined;
  return { sentIds: e.sentIds.map(String), unsentText: typeof e.unsentText === "string" ? e.unsentText : undefined };
}

// What a reply is tried again after. The short list is for callers that wait for an answer themselves, such as
// the agent's own API calls; a turn's final answer gets the long one, which outlasts a proxy restart.
const SHORT_WAITS_MS = [1000, 3000, 8000];
const LONG_WAITS_MS = [1000, 3000, 8000, 15_000, 30_000, 60_000, 60_000, 60_000, 120_000, 120_000, 120_000];

/**
 * Runs a request again when the network failed. One whose response got lost may have arrived, so a message can
 * appear twice in rare cases, which beats losing it.
 */
export async function retryNetwork<T>(
  run: () => Promise<T>,
  opts: { persistent?: boolean; stopped?: () => boolean; onRetry?: (err: unknown, waitMs: number) => void } = {},
): Promise<T> {
  const waits = opts.persistent ? LONG_WAITS_MS : SHORT_WAITS_MS;
  for (let attempt = 0; ; attempt++) {
    try {
      return await run();
    } catch (err) {
      if (attempt >= waits.length || opts.stopped?.() || !isNetworkError(err)) throw err;
      opts.onRetry?.(err, waits[attempt]);
      await new Promise((r) => setTimeout(r, waits[attempt]));
      if (opts.stopped?.()) throw err;
    }
  }
}
