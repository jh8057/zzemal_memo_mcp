import { randomUUID } from 'node:crypto';
import type { Redis } from './redis.js';

export interface Memo {
  id: string;
  content: string;
  createdAt: string;
}

export interface MemoStoreOptions {
  /** Prepended to every Redis key. Tests use it to stay out of real data. */
  prefix?: string;
  now?: () => Date;
}

/**
 * Redis layout:
 *   {prefix}memo:{id}  hash  content, createdAt (ISO 8601)
 *   {prefix}memos      zset  member = id, score = creation time in ms
 */
export class MemoStore {
  readonly #redis: Redis;
  readonly #prefix: string;
  readonly #now: () => Date;

  constructor(redis: Redis, { prefix = '', now = () => new Date() }: MemoStoreOptions = {}) {
    this.#redis = redis;
    this.#prefix = prefix;
    this.#now = now;
  }

  async save(content: string): Promise<Memo> {
    const createdAt = this.#now();
    const memo: Memo = { id: randomUUID(), content, createdAt: createdAt.toISOString() };
    await this.#redis
      .multi()
      .hSet(this.#memoKey(memo.id), { content: memo.content, createdAt: memo.createdAt })
      .zAdd(this.#indexKey, { score: createdAt.getTime(), value: memo.id })
      .exec();
    return memo;
  }

  async read(id: string): Promise<Memo | null> {
    return toMemo(id, await this.#redis.hGetAll(this.#memoKey(id)));
  }

  /** Newest first. */
  async list(limit: number): Promise<Memo[]> {
    const ids = await this.#redis.zRange(this.#indexKey, 0, limit - 1, { REV: true });
    const memos = await Promise.all(ids.map((id) => this.read(id)));
    // A memo deleted between the two reads comes back as null.
    return memos.filter((memo) => memo !== null);
  }

  /** Returns false when there was no such memo. */
  async delete(id: string): Promise<boolean> {
    const [deleted] = await this.#redis
      .multi()
      .del(this.#memoKey(id))
      .zRem(this.#indexKey, id)
      .execTyped();
    return deleted === 1;
  }

  get #indexKey(): string {
    return `${this.#prefix}memos`;
  }

  #memoKey(id: string): string {
    return `${this.#prefix}memo:${id}`;
  }
}

function toMemo(id: string, fields: Record<string, string>): Memo | null {
  const { content, createdAt } = fields;
  if (content === undefined || createdAt === undefined) return null;
  return { id, content, createdAt };
}
