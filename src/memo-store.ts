import { randomUUID } from 'node:crypto';
import type { MemoCipher } from './memo-cipher.js';
import type { Redis } from './redis.js';

export interface Memo {
  id: string;
  content: string;
  tags: string[];
  createdAt: string;
}

export interface MemoStoreOptions {
  /** Prepended to every Redis key. Tests use it to stay out of real data. */
  prefix?: string;
  now?: () => Date;
}

/**
 * Redis layout:
 *   {prefix}memo:{id}        hash  data (encrypted JSON of content and tags), keyVersion,
 *                                  tagHashes (comma-separated), createdAt (ISO 8601)
 *   {prefix}memos            zset  member = id, score = creation time in ms
 *   {prefix}tag:{tag hash}   zset  same as memos, for the memos with that tag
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

  async save(content: string, tags: string[] = []): Promise<Memo> {
    const now = this.#now();
    const memo: Memo = {
      id: randomUUID(),
      content,
      tags: [...new Set(tags.map(normalizeTag))],
      createdAt: now.toISOString(),
    };
    const { data, keyVersion } = this.#cipher.encrypt(
      memo.id,
      JSON.stringify({ content: memo.content, tags: memo.tags }),
    );
    const tagHashes = memo.tags.map((tag) => this.#cipher.hashTag(tag));
    const entry = { score: now.getTime(), value: memo.id };

    const transaction = this.#redis
      .multi()
      .hSet(this.#memoKey(memo.id), {
        data,
        keyVersion,
        tagHashes: tagHashes.join(','),
        createdAt: memo.createdAt,
      })
      .zAdd(this.#indexKey, entry);
    for (const hash of tagHashes) transaction.zAdd(this.#tagKey(hash), entry);
    await transaction.exec();
    return memo;
  }

  async read(id: string): Promise<Memo | null> {
    const { data, keyVersion, createdAt } = await this.#redis.hGetAll(this.#memoKey(id));
    if (data === undefined || keyVersion === undefined || createdAt === undefined) return null;
    const plaintext = this.#cipher.decrypt(id, { data, keyVersion: Number(keyVersion) });
    const { content, tags } = JSON.parse(plaintext) as Pick<Memo, 'content' | 'tags'>;
    return { id, content, tags, createdAt };
  }

  /** Newest first. With a tag, only memos that have exactly that tag. */
  async list(limit: number, tag?: string): Promise<Memo[]> {
    const index =
      tag === undefined ? this.#indexKey : this.#tagKey(this.#cipher.hashTag(normalizeTag(tag)));
    const ids = await this.#redis.zRange(index, 0, limit - 1, { REV: true });
    const memos = await Promise.all(ids.map((id) => this.read(id)));
    // A memo deleted between the two reads comes back as null.
    return memos.filter((memo) => memo !== null);
  }

  /** Returns false when there was no such memo. */
  async delete(id: string): Promise<boolean> {
    // A memo's tags never change after it is saved, so reading them first is safe.
    const tagHashes = await this.#redis.hGet(this.#memoKey(id), 'tagHashes');
    const transaction = this.#redis.multi().del(this.#memoKey(id)).zRem(this.#indexKey, id);
    for (const hash of tagHashes?.split(',').filter(Boolean) ?? []) {
      transaction.zRem(this.#tagKey(hash), id);
    }
    const [deleted] = await transaction.execTyped();
    return deleted === 1;
  }

  get #indexKey(): string {
    return `${this.#prefix}memos`;
  }

  #memoKey(id: string): string {
    return `${this.#prefix}memo:${id}`;
  }

  #tagKey(hash: string): string {
    return `${this.#prefix}tag:${hash}`;
  }
}

/** The same Korean text can arrive composed or decomposed (macOS), so both must match. */
function normalizeTag(tag: string): string {
  return tag.normalize('NFC').trim();
}
