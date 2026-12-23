import { randomUUID } from 'node:crypto';
import type { MemoCipher } from './memo-cipher.js';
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
 *   {prefix}memo:{id}  hash  data (encrypted content), keyVersion, createdAt (ISO 8601)
 *   {prefix}memos      zset  member = id, score = creation time in ms
 */
export class MemoStore {
  readonly #redis: Redis;
  readonly #cipher: MemoCipher;
  readonly #prefix: string;
  readonly #now: () => Date;

  constructor(
    redis: Redis,
    cipher: MemoCipher,
    { prefix = '', now = () => new Date() }: MemoStoreOptions = {},
  ) {
    this.#redis = redis;
    this.#cipher = cipher;
    this.#prefix = prefix;
    this.#now = now;
  }

  async save(content: string): Promise<Memo> {
    const createdAt = this.#now();
    const memo: Memo = { id: randomUUID(), content, createdAt: createdAt.toISOString() };
    const { data, keyVersion } = this.#cipher.encrypt(memo.id, content);
    await this.#redis
      .multi()
      .hSet(this.#memoKey(memo.id), { data, keyVersion, createdAt: memo.createdAt })
      .zAdd(this.#indexKey, { score: createdAt.getTime(), value: memo.id })
      .exec();
    return memo;
  }

  async read(id: string): Promise<Memo | null> {
    const { data, keyVersion, createdAt } = await this.#redis.hGetAll(this.#memoKey(id));
    if (data === undefined || keyVersion === undefined || createdAt === undefined) return null;
    const content = this.#cipher.decrypt(id, { data, keyVersion: Number(keyVersion) });
    return { id, content, createdAt };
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
