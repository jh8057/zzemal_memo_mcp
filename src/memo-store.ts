import { randomUUID } from 'node:crypto';
import type { MemoRecord } from './backup-format.js';
import type { MemoCipher } from './memo-cipher.js';
import type { Redis } from './redis.js';

const EXPORT_BATCH_SIZE = 100;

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
    const memo: Memo = {
      id: randomUUID(),
      content,
      tags: [...new Set(tags.map(normalizeTag))],
      createdAt: this.#now().toISOString(),
    };
    const { data, keyVersion } = this.#cipher.encrypt(
      memo.id,
      JSON.stringify({ content: memo.content, tags: memo.tags }),
    );
    const tagHashes = memo.tags.map((tag) => this.#cipher.hashTag(tag));
    await this.#write({ id: memo.id, createdAt: memo.createdAt, keyVersion, tagHashes, data });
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
    for (const hash of splitTagHashes(tagHashes)) {
      transaction.zRem(this.#tagKey(hash), id);
    }
    const [deleted] = await transaction.execTyped();
    return deleted === 1;
  }

  /** Every memo, oldest first and still encrypted, for backups. */
  async *exportRecords(): AsyncGenerator<MemoRecord> {
    const ids = await this.#redis.zRange(this.#indexKey, 0, -1);
    for (let start = 0; start < ids.length; start += EXPORT_BATCH_SIZE) {
      const batch = ids.slice(start, start + EXPORT_BATCH_SIZE);
      const hashes = await Promise.all(batch.map((id) => this.#redis.hGetAll(this.#memoKey(id))));
      for (const [i, { data, keyVersion, tagHashes, createdAt }] of hashes.entries()) {
        // Deleted since the ids were read.
        if (data === undefined || keyVersion === undefined || createdAt === undefined) continue;
        yield {
          id: batch[i]!,
          createdAt,
          keyVersion: Number(keyVersion),
          tagHashes: splitTagHashes(tagHashes),
          data,
        };
      }
    }
  }

  /**
   * Adds memos from a backup and leaves existing ones as they are, so it is safe to run again.
   * Writes nothing unless the current key can decrypt every memo.
   */
  async importRecords(records: MemoRecord[]): Promise<{ restored: number; skipped: number }> {
    for (const { id, data, keyVersion } of records) this.#cipher.decrypt(id, { data, keyVersion });

    let restored = 0;
    for (const record of records) {
      if (await this.#redis.exists(this.#memoKey(record.id))) continue;
      await this.#write(record);
      restored++;
    }
    return { restored, skipped: records.length - restored };
  }

  async #write({ id, createdAt, keyVersion, tagHashes, data }: MemoRecord): Promise<void> {
    const entry = { score: Date.parse(createdAt), value: id };
    const transaction = this.#redis
      .multi()
      .hSet(this.#memoKey(id), { data, keyVersion, tagHashes: tagHashes.join(','), createdAt })
      .zAdd(this.#indexKey, entry);
    for (const hash of tagHashes) transaction.zAdd(this.#tagKey(hash), entry);
    await transaction.exec();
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

function splitTagHashes(value: string | null | undefined): string[] {
  return value?.split(',').filter(Boolean) ?? [];
}
