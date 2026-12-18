import { Bot, InputFile } from "grammy";
import { apiThrottler } from "@grammyjs/transformer-throttler";
import https from "node:https";
import type { Logger } from "pino";

const ipv4Agent = new https.Agent({
  family: 4,
  keepAlive: true,
  keepAliveMsecs: 10000,
});

// A longer wait than this would hold up the chat for good
const MAX_RETRY_AFTER_S = 60;

// Not messages, so they do not count towards the 20 a minute a group allows; queued with them, they would hold up
// the answer. Drafts have a limit of their own, which the progress tracker stays under.
const UNTHROTTLED = new Set(["sendMessageDraft", "sendRichMessageDraft", "sendChatAction", "deleteMessage"]);

// Out of date by the time the limit is over
const NOT_REPEATED = new Set(["sendMessageDraft", "sendRichMessageDraft", "sendChatAction"]);

// grammY waits 500 s for an answer, and on a dead connection that is how long it takes until a message is sent again.
// Telegram answers at once, and the request that waits for updates within 30 s.
const CALL_TIMEOUT_MS = 60_000;

export function createBot(token: string, log: Logger): Bot {
  const bot = new Bot(token, {
    client: {
      baseFetchConfig: { agent: ipv4Agent },
    },
  });
  // The innermost step, so that the time a request waits for its turn does not count. A large file may take longer.
  bot.api.config.use(async (prev, method, payload, signal) => {
    if (Object.values(payload).some((value) => value instanceof InputFile)) return prev(method, payload, signal);
    const controller = new AbortController();
    const abort = () => controller.abort();
    const timer = setTimeout(abort, CALL_TIMEOUT_MS);
    if (signal?.aborted) abort();
    signal?.addEventListener("abort", abort);
    try {
      return await prev(method, payload, controller.signal as unknown as typeof signal);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
    }
  });
  // The throttler only avoids limits. When Telegram reports one it says how long to wait, and the message would be lost
  // otherwise.
  bot.api.config.use(async (prev, method, payload, signal) => {
    for (let attempt = 1; ; attempt++) {
      const res = await prev(method, payload, signal);
      const wait = res.ok || res.error_code !== 429 ? undefined : res.parameters?.retry_after;
      if (wait === undefined || wait > MAX_RETRY_AFTER_S || attempt >= 3 || NOT_REPEATED.has(method)) return res;
      log.warn({ method, retryAfter: wait }, "Telegram rate limit, waiting");
      await new Promise((r) => setTimeout(r, wait * 1000));
    }
  });
  const throttle = apiThrottler();
  bot.api.config.use((prev, method, payload, signal) =>
    UNTHROTTLED.has(method) ? prev(method, payload, signal) : throttle(prev, method, payload, signal));
  bot.catch((err) => {
    log.error({ error: err.message }, "Telegram Bot error");
  });
  return bot;
}
