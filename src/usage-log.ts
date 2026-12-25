import type { Redis } from './redis.js';

/**
 * One use of the server. Never holds the text of memos or cards, tags, decks, search words or prompt names, because the log
 * is not encrypted.
 */
export interface UsageEntry {
  /** Name of the API key that was used. */
  client: string;
  /** Tool name, or "backup". */
  action: string;
  ok: boolean;
  memoId?: string;
  cardId?: string;
}

export interface UsageLogOptions {
  /** Prepended to every Redis key. Tests use it to stay out of real data. */
  prefix?: string;
  /** The oldest entries beyond this number are removed. */
  maxEntries?: number;
}

/**
 * Redis layout:
 *   {prefix}usage  stream  client, action, ok ("1" or "0"), memoId or cardId (optional).
 *                          The entry id holds the time.
 */
export class UsageLog {
  readonly #redis: Redis;
  readonly #key: string;
  readonly #maxEntries: number;

  constructor(redis: Redis, { prefix = '', maxEntries = 10_000 }: UsageLogOptions = {}) {
    this.#redis = redis;
    this.#key = `${prefix}usage`;
    this.#maxEntries = maxEntries;
  }

  /**
   * Never throws: the memo is already saved by now, and an error here would make the AI save it again.
   */
  async record({ client, action, ok, memoId, cardId }: UsageEntry): Promise<void> {
    try {
      await this.#redis.xAdd(
        this.#key,
        '*',
        {
          client,
          action,
          ok: ok ? '1' : '0',
          ...(memoId === undefined ? {} : { memoId }),
          ...(cardId === undefined ? {} : { cardId }),
        },
        { TRIM: { strategy: 'MAXLEN', threshold: this.#maxEntries } },
      );
    } catch (error) {
      console.error(`usage log: ${error instanceof Error ? error.message : 'unknown error'}`);
    }
  }

  /** Newest first. */
  async list(limit: number): Promise<(UsageEntry & { at: string })[]> {
    const entries = await this.#redis.xRevRange(this.#key, '+', '-', { COUNT: limit });
    return (entries ?? []).map(({ id, message: { client = '', action = '', ok, memoId, cardId } }) => ({
      at: new Date(Number(id.split('-')[0])).toISOString(),
      client,
      action,
      ok: ok === '1',
      ...(memoId === undefined ? {} : { memoId }),
      ...(cardId === undefined ? {} : { cardId }),
    }));
  }
}
