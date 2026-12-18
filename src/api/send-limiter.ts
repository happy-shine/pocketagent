export interface SendLimits {
  // Messages the agent may send through the API in one turn
  maxPerTurn: number;
  // Minimum gap between two of them; a faster call waits instead of failing
  minIntervalMs: number;
}

export const DEFAULT_SEND_LIMITS: SendLimits = { maxPerTurn: 12, minIntervalMs: 800 };

export type SendLimitResult<T> = { ok: true; value: T } | { ok: false; sent: number; max: number };

interface TurnState {
  sent: number;
  lastSentAt: number;
  // Sends of a turn run one after another, so the interval holds for concurrent calls too
  queue: Promise<void>;
}

/**
 * Keeps an agent from flooding its chat: per session and turn, at most `maxPerTurn` messages, spaced at least
 * `minIntervalMs` apart. A send reports how many chat messages it produced (long texts are split), and all count.
 */
export class SendLimiter {
  // Counts live as long as their turn does, so nothing has to be reset or cleaned up when a turn ends
  private turns = new WeakMap<object, Map<string, TurnState>>();
  // Sessions sending while no turn of theirs runs (a command left behind by an earlier turn): one allowance until
  // their next turn
  private between = new Map<string, TurnState>();
  private getLimits: () => SendLimits;
  private now: () => number;
  private sleep: (ms: number) => Promise<void>;

  constructor(opts: { getLimits?: () => SendLimits; now?: () => number; sleep?: (ms: number) => Promise<void> } = {}) {
    this.getLimits = opts.getLimits ?? (() => DEFAULT_SEND_LIMITS);
    this.now = opts.now ?? Date.now;
    this.sleep = opts.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  private stateFor(sessionId: string, turn: unknown): TurnState {
    const fresh = (): TurnState => ({ sent: 0, lastSentAt: 0, queue: Promise.resolve() });
    if (turn && typeof turn === "object") {
      this.between.delete(sessionId);
      let sessions = this.turns.get(turn);
      if (!sessions) this.turns.set(turn, (sessions = new Map()));
      let state = sessions.get(sessionId);
      if (!state) sessions.set(sessionId, (state = fresh()));
      return state;
    }
    let state = this.between.get(sessionId);
    if (!state) this.between.set(sessionId, (state = fresh()));
    return state;
  }

  /** Runs `send` once the session may send again, or refuses it when the turn has used up its messages. */
  run<T>(sessionId: string, turn: unknown, send: () => Promise<{ value: T; count: number }>): Promise<SendLimitResult<T>> {
    const current = this.stateFor(sessionId, turn);
    const result = current.queue.then(async (): Promise<SendLimitResult<T>> => {
      const { maxPerTurn, minIntervalMs } = this.getLimits();
      if (current.sent >= maxPerTurn) return { ok: false, sent: current.sent, max: maxPerTurn };
      const wait = current.lastSentAt + minIntervalMs - this.now();
      if (current.lastSentAt > 0 && wait > 0) await this.sleep(wait);
      try {
        const { value, count } = await send();
        // A send that put nothing in the chat (the platform refused it) leaves the allowance as it was
        current.sent += Math.max(0, count);
        return { ok: true, value };
      } finally {
        current.lastSentAt = this.now();
      }
    });
    current.queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
}
