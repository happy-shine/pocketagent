import { Bot } from "grammy";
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

export function createBot(token: string, log: Logger): Bot {
  const bot = new Bot(token, {
    client: {
      baseFetchConfig: { agent: ipv4Agent },
    },
  });
  // The throttler only avoids limits. When Telegram reports one it says how long to wait, and the message would be lost
  // otherwise.
  bot.api.config.use(async (prev, method, payload, signal) => {
    for (let attempt = 1; ; attempt++) {
      const res = await prev(method, payload, signal);
      const wait = res.ok || res.error_code !== 429 ? undefined : res.parameters?.retry_after;
      if (wait === undefined || wait > MAX_RETRY_AFTER_S || attempt >= 3 || method === "sendChatAction") return res;
      log.warn({ method, retryAfter: wait }, "Telegram rate limit, waiting");
      await new Promise((r) => setTimeout(r, wait * 1000));
    }
  });
  bot.api.config.use(apiThrottler());
  bot.catch((err) => {
    log.error({ error: err.message }, "Telegram Bot error");
  });
  return bot;
}
