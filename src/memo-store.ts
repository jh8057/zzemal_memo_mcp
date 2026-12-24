import { randomUUID } from 'node:crypto';
import type { MemoRecord } from './backup-format.js';
import type { MemoCipher } from './memo-cipher.js';
import type { Redis } from './redis.js';

const EXPORT_BATCH_SIZE = 100;

/**
 * Replaces a memo's ciphertext and tag hashes, unless the memo was deleted or changed meanwhile.
 * KEYS: memo, old tag sets, new tag sets.
 * ARGV: expected data, new data, key version, tag hashes, id, score, number of old tag sets.
 */
const REPLACE_SCRIPT = `
if redis.call('HGET', KEYS[1], 'data') ~= ARGV[1] then return 0 end
redis.call('HSET', KEYS[1], 'data', ARGV[2], 'keyVersion', ARGV[3], 'tagHashes', ARGV[4])
local oldTags = tonumber(ARGV[7])
for i = 2, #KEYS do
  if i <= oldTags + 1 then redis.call('ZREM', KEYS[i], ARGV[5])
  else redis.call('ZADD', KEYS[i], ARGV[6], ARGV[5]) end
end
return 1`;

/**
 * Deletes a memo, unless its tag hashes changed since they were read.
 * KEYS: memo, index, tag sets. ARGV: expected tag hashes, id.
 */
const DELETE_SCRIPT = `
if redis.call('HGET', KEYS[1], 'tagHashes') ~= ARGV[1] then return 0 end
redis.call('DEL', KEYS[1])
for i = 2, #KEYS do redis.call('ZREM', KEYS[i], ARGV[2]) end
return 1`;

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
    const ids =
      tag === undefined
        ? await this.#redis.zRange(this.#indexKey, 0, limit - 1, { REV: true })
        : await this.#idsWithTag(limit, normalizeTag(tag));
    const memos = await Promise.all(ids.map((id) => this.read(id)));
    // A memo deleted between the two reads comes back as null.
    return memos.filter((memo) => memo !== null);
  }

  /** Returns false when there was no such memo. */
  async delete(id: string): Promise<boolean> {
    while (true) {
      const tagHashes = await this.#redis.hGet(this.#memoKey(id), 'tagHashes');
      if (tagHashes === null) return false;
      const tagKeys = splitTagHashes(tagHashes).map((hash) => this.#tagKey(hash));
      const deleted = await this.#redis.eval(DELETE_SCRIPT, {
        keys: [this.#memoKey(id), this.#indexKey, ...tagKeys],
        arguments: [tagHashes, id],
      });
      // 0 means a key rotation replaced the tag hashes, or someone else deleted the memo.
      if (deleted === 1) return true;
    }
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
   * Writes nothing unless the configured keys can decrypt every memo.
   */
  async importRecords(records: MemoRecord[]): Promise<{ restored: number; skipped: number }> {
    for (const { id, data, keyVersion } of records) this.#cipher.decrypt(id, { data, keyVersion });

    let restored = 0;
    for (const record of records) {
      if (await this.#redis.exists(this.#memoKey(record.id))) continue;
      await this.#write(this.#withCurrentKey(record));
      restored++;
    }
    return { restored, skipped: records.length - restored };
  }

  /**
   * Encrypts every memo that still uses the previous key with the current one, and rebuilds its tag
   * hashes. Each memo changes in one step, so it is safe to stop, run again, or use the server
   * meanwhile.
   */
  async rotateKeys(): Promise<{ rotated: number; skipped: number }> {
    let rotated = 0;
    let skipped = 0;
    for await (const record of this.exportRecords()) {
      if (record.keyVersion !== this.#cipher.keyVersion && (await this.#replace(record))) rotated++;
      else skipped++;
    }
    return { rotated, skipped };
  }

  #withCurrentKey(record: MemoRecord): MemoRecord {
    if (record.keyVersion === this.#cipher.keyVersion) return record;
    const { id, createdAt } = record;
    const plaintext = this.#cipher.decrypt(id, record);
    const { tags } = JSON.parse(plaintext) as Pick<Memo, 'tags'>;
    const tagHashes = tags.map((tag) => this.#cipher.hashTag(tag));
    return { id, createdAt, tagHashes, ...this.#cipher.encrypt(id, plaintext) };
  }

  /** Returns false when the memo was deleted or already replaced. */
  async #replace(old: MemoRecord): Promise<boolean> {
    const { id, createdAt, keyVersion, tagHashes, data } = this.#withCurrentKey(old);
    const replaced = await this.#redis.eval(REPLACE_SCRIPT, {
      keys: [
        this.#memoKey(id),
        ...[...old.tagHashes, ...tagHashes].map((hash) => this.#tagKey(hash)),
      ],
      arguments: [
        old.data,
        data,
        String(keyVersion),
        tagHashes.join(','),
        id,
        String(Date.parse(createdAt)),
        String(old.tagHashes.length),
      ],
    });
    return replaced === 1;
  }

  async #idsWithTag(limit: number, tag: string): Promise<string[]> {
    // One transaction, so a memo moving between the two sets is seen exactly once.
    const transaction = this.#redis.multi();
    for (const hash of this.#cipher.searchHashes(tag)) {
      transaction.zRangeWithScores(this.#tagKey(hash), 0, limit - 1, { REV: true });
    }
    const sets = (await transaction.exec()) as unknown as { value: string; score: number }[][];
    return sets
      .flat()
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map(({ value }) => value);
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
