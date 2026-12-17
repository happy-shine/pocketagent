// Telegram puts the bot token into request URLs, which network errors quote
const redact = (text: string) => text.replace(/bot\d+:[\w-]{20,}/g, "bot<token>");

/**
 * How errors are written to the log. Pino only knows what to do with one under the key `err`; under `error` it
 * wrote `{}`, so the reason was lost.
 */
export function serializeError(err: unknown): unknown {
  if (typeof err === "string") return redact(err);
  if (!(err instanceof Error)) return err;
  const { code, error_code, error, cause } = err as { code?: unknown; error_code?: unknown; error?: unknown; cause?: unknown };
  const inner = error ?? cause;
  return {
    type: err.name,
    message: redact(err.message),
    ...(code !== undefined ? { code } : {}),
    ...(error_code !== undefined ? { error_code } : {}),
    ...(inner instanceof Error ? { cause: redact(inner.message) } : {}),
    stack: redact(err.stack ?? "").split("\n").slice(1, 8).join("\n"),
  };
}
