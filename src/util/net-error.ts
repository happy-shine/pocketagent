const NETWORK_CODES = new Set([
  "ECONNRESET", "ECONNREFUSED", "ECONNABORTED", "ETIMEDOUT", "ENOTFOUND", "EAI_AGAIN", "EPIPE", "EHOSTUNREACH", "ENETUNREACH",
  "ENETDOWN", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_SOCKET", "UND_ERR_HEADERS_TIMEOUT",
]);
const NETWORK_TEXT_RE =
  /socket hang up|socket disconnected|network request for .* failed|fetch failed|other side closed|connect timeout|getaddrinfo/i;

/** Whether a request failed on its way (no connection, proxy down), as opposed to being refused by the server. */
export function isNetworkError(err: unknown): boolean {
  for (let e: any = err, depth = 0; e && typeof e === "object" && depth < 5; e = e.error ?? e.cause, depth++) {
    if (typeof e.code === "string" && NETWORK_CODES.has(e.code)) return true;
    if (typeof e.message === "string" && NETWORK_TEXT_RE.test(e.message)) return true;
  }
  return false;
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
