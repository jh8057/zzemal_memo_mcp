import { randomUUID } from 'node:crypto';
import type { MemoRecord } from './backup-format.js';
import { decryptAll } from './decrypt-all.js';
import type { MemoCipher } from './memo-cipher.js';
import { normalize } from './normalize.js';
import type { Redis } from './redis.js';
import { matchesAll } from './search-text.js';

/** How long a deleted memo can be restored. After that, Redis removes it by itself. */
export const TRASH_DAYS = 30;
const TRASH_MS = TRASH_DAYS * 24 * 60 * 60 * 1000;
const EXPORT_BATCH_SIZE = 100;
/** Smaller, because a search that has found enough does not need the rest of its batch. */
const SCAN_BATCH_SIZE = 50;

/**
 * Replaces a memo's ciphertext and tag hashes, unless the memo was deleted or changed meanwhile.
 * KEYS: memo, old tag sets, new tag sets.
 * ARGV: expected data, new data, key version, tag hashes, id, score, number of old tag sets, updatedAt.
 */
const REPLACE_SCRIPT = `
if redis.call('HGET', KEYS[1], 'data') ~= ARGV[1] then return 0 end
redis.call('HSET', KEYS[1], 'data', ARGV[2], 'keyVersion', ARGV[3], 'tagHashes', ARGV[4], 'updatedAt', ARGV[8])
local oldTags = tonumber(ARGV[7])
for i = 2, #KEYS do
  if i <= oldTags + 1 then redis.call('ZREM', KEYS[i], ARGV[5])
  else redis.call('ZADD', KEYS[i], ARGV[6], ARGV[5]) end
end
return 1`;

/**
 * Adds a memo, unless one with this id exists. Takes it out of the trash if a copy is there.
 * KEYS: memo, index, trashed memo, trash index, tag sets. ARGV: id, score, fields and values.
 */
const ADD_SCRIPT = `
if redis.call('EXISTS', KEYS[1]) == 1 then return 0 end
redis.call('HSET', KEYS[1], unpack(ARGV, 3))
redis.call('ZADD', KEYS[2], ARGV[2], ARGV[1])
redis.call('DEL', KEYS[3])
redis.call('ZREM', KEYS[4], ARGV[1])
for i = 5, #KEYS do redis.call('ZADD', KEYS[i], ARGV[2], ARGV[1]) end
return 1`;

/**
 * Moves a memo to the trash, unless its tag hashes changed since they were read.
 * KEYS: memo, index, trashed memo, trash index, tag sets.
 * ARGV: expected tag hashes, id, now in ms, ms to keep it, time before which trash has expired.
 */
const TRASH_SCRIPT = `
if redis.call('HGET', KEYS[1], 'tagHashes') ~= ARGV[1] then return 0 end
redis.call('RENAME', KEYS[1], KEYS[3])
redis.call('PEXPIRE', KEYS[3], ARGV[4])
redis.call('ZREMRANGEBYSCORE', KEYS[4], '-inf', ARGV[5])
redis.call('ZADD', KEYS[4], ARGV[3], ARGV[2])
redis.call('PEXPIRE', KEYS[4], ARGV[4])
redis.call('ZREM', KEYS[2], ARGV[2])
for i = 5, #KEYS do redis.call('ZREM', KEYS[i], ARGV[2]) end
return 1`;

/**
 * Moves a memo back out of the trash, unless its tag hashes changed since they were read.
 * KEYS: memo, index, trashed memo, trash index, tag sets. ARGV: expected tag hashes, id, score.
 */
const RESTORE_SCRIPT = `
if redis.call('HGET', KEYS[3], 'tagHashes') ~= ARGV[1] then return 0 end
redis.call('RENAME', KEYS[3], KEYS[1])
redis.call('PERSIST', KEYS[1])
redis.call('ZREM', KEYS[4], ARGV[2])
redis.call('ZADD', KEYS[2], ARGV[3], ARGV[2])
for i = 5, #KEYS do redis.call('ZADD', KEYS[i], ARGV[3], ARGV[2]) end
return 1`;

export interface Memo {
  id: string;
  content: string;
  tags: string[];
  createdAt: string;
  /** Changes with every edit. The same as createdAt until the first one. */
  updatedAt: string;
}

export interface TrashedMemo extends Memo {
  deletedAt: string;
}

export interface MemoChanges {
  content?: string | undefined;
  /** Replaces all tags. */
  tags?: string[] | undefined;
}

type ZRangeOptions = NonNullable<Parameters<Redis['zRangeWithScores']>[3]>;

/** Where a page of a list ended. */
export interface Position {
  id: string;
  /** Score in the sorted set: the time in ms that the list is ordered by. */
  score: number;
}

export interface Memos<T extends Memo = Memo> {
  memos: T[];
  /** Ids of memos that could not be decrypted, so that one of them does not hide all the others. */
  unreadable: string[];
}

export interface SearchResult extends Memos {
  /** The search stopped at its limit, and memos beyond it match or were not looked at. */
  mayHaveMore: boolean;
}

export interface Page<T extends Memo = Memo> extends Memos<T> {
  /** Pass it as `after` to get the next page. Missing on the last page. */
  next?: Position;
}

export type UpdateResult =
  | { status: 'updated'; memo: Memo }
  | { status: 'not-found' }
  /** Someone changed the memo after the caller read it. */
  | { status: 'conflict' };

export interface MemoStoreOptions {
  /** Prepended to every Redis key. Tests use it to stay out of real data. */
  prefix?: string;
  now?: () => Date;
}

/**
 * Redis layout:
 *   {prefix}memo:{id}        hash  data (encrypted JSON of content and tags), keyVersion,
 *                                  tagHashes (comma-separated), createdAt (ISO 8601),
 *                                  updatedAt (missing on memos from before edits existed)
 *   {prefix}memos            zset  member = id, score = creation time in ms
 *   {prefix}tag:{tag hash}   zset  same as memos, for the memos with that tag
 *   {prefix}trash:{id}       hash  a deleted memo, same as memo:{id}. Expires by itself
 *   {prefix}trash            zset  member = id, score = deletion time in ms. Can still hold expired ids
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
    const createdAt = this.#now().toISOString();
    const memo: Memo = {
      id: randomUUID(),
      content,
      tags: normalizeTags(tags),
      createdAt,
      updatedAt: createdAt,
    };
    await this.#add(this.#encrypt(memo));
    return memo;
  }

  /**
   * Changes only what is given. `updatedAt` must be the value from when the caller read the memo, so
   * an edit made by another AI in the meantime is never overwritten.
   */
  async update(id: string, updatedAt: string, changes: MemoChanges): Promise<UpdateResult> {
    while (true) {
      const record = await this.#readRecord(id);
      if (record === null) return { status: 'not-found' };
      if (record.updatedAt !== updatedAt) return { status: 'conflict' };

      const old = this.#decrypt(record);
      const memo: Memo = {
        ...old,
        content: changes.content ?? old.content,
        tags: changes.tags === undefined ? old.tags : normalizeTags(changes.tags),
        // Always later than before, or a second edit in the same millisecond would go unnoticed.
        updatedAt: new Date(
          Math.max(this.#now().getTime(), Date.parse(old.updatedAt) + 1),
        ).toISOString(),
      };
      if (await this.#replace(record, this.#encrypt(memo))) return { status: 'updated', memo };
      // The memo changed since it was read here. Look again: a key rotation is no conflict.
    }
  }

  async read(id: string): Promise<Memo | null> {
    const record = await this.#readRecord(id);
    return record && this.#decrypt(record);
  }

  /**
   * Newest first. With a tag, only memos that have exactly that tag. A page can hold fewer memos than
   * the limit when some are deleted while it is read, so only `next` tells whether there are more.
   */
  async list(limit: number, { tag, after }: { tag?: string; after?: Position } = {}): Promise<Page> {
    const wanted = tag === undefined ? undefined : normalize(tag);
    // One more than asked for, to know whether there is a next page.
    const entries = await this.#newest(this.#listKeys(wanted), { limit: limit + 1, after });
    const page = entries.slice(0, limit);
    const found = await this.#readAll(page.map(({ id }) => id), wanted);
    return entries.length > limit ? { ...found, next: page.at(-1)! } : found;
  }

  /** Deleted memos that can still be restored, the last deleted first. */
  async listTrash(limit: number, after?: Position): Promise<Page<TrashedMemo>> {
    const newerThan = this.#now().getTime() - TRASH_MS;
    const entries = await this.#newest([this.#trashIndexKey], { limit: limit + 1, after, newerThan });
    const page = entries.slice(0, limit);
    const deletedAt = new Map(page.map(({ id, score }) => [id, new Date(score).toISOString()]));
    const { found: memos, unreadable } = decryptAll(
      await Promise.all(page.map(({ id }) => this.#readRecord(id, this.#trashKey(id)))),
      (record) => this.#decrypt(record),
    );
    return {
      memos: memos.map((memo) => ({ ...memo, deletedAt: deletedAt.get(memo.id)! })),
      unreadable,
      ...(entries.length > limit ? { next: page.at(-1)! } : {}),
    };
  }

  /**
   * Memos that have every word in their text or tags, newest first. `words` come from searchWords.
   * Decrypts memo after memo, because an index of the words would reveal the text to Redis.
   * `unreadable` has the memos that the search came across, whether they would match or not.
   */
  async search(words: string[], limit: number, tag?: string): Promise<SearchResult> {
    const wanted = tag === undefined ? undefined : normalize(tag);
    const found: Memos = { memos: [], unreadable: [] };
    let mayHaveMore = false;
    for await (const { memos, unreadable, last } of this.#scan(wanted)) {
      found.unreadable.push(...unreadable);
      found.memos.push(
        ...memos.filter(({ content, tags }) => matchesAll(words, [content, ...tags])),
      );
      if (found.memos.length >= limit) {
        // Looking for one more match to be sure could mean reading every memo.
        mayHaveMore = found.memos.length > limit || !last;
        break;
      }
    }
    return { ...found, memos: found.memos.slice(0, limit), mayHaveMore };
  }

  /** Every tag in use, the most used first. Decrypts every memo, because Redis only has hashes. */
  async tags(): Promise<{ tags: { tag: string; memos: number }[]; unreadable: string[] }> {
    const counts = new Map<string, number>();
    const unreadable: string[] = [];
    for await (const batch of this.#scan()) {
      unreadable.push(...batch.unreadable);
      for (const tag of batch.memos.flatMap(({ tags }) => tags)) {
        counts.set(tag, (counts.get(tag) ?? 0) + 1);
      }
    }
    const tags = [...counts]
      .map(([tag, memos]) => ({ tag, memos }))
      .sort((a, b) => b.memos - a.memos || a.tag.localeCompare(b.tag));
    return { tags, unreadable };
  }

  /** Every memo, or every memo with the tag, newest first and in batches. `last` marks the final one. */
  async *#scan(tag?: string): AsyncGenerator<Memos & { last: boolean }> {
    // All ids at once, so memos saved or deleted meanwhile do not shift the next batch.
    const ids = (await this.#newest(this.#listKeys(tag))).map(({ id }) => id);
    for (let start = 0; start < ids.length; start += SCAN_BATCH_SIZE) {
      const end = start + SCAN_BATCH_SIZE;
      yield { ...(await this.#readAll(ids.slice(start, end), tag)), last: end >= ids.length };
    }
  }

  /** Reads the memos in the given order. With a tag, `ids` must come from that tag. */
  async #readAll(ids: string[], tag?: string): Promise<Memos> {
    const records = await Promise.all(ids.map((id) => this.#readRecord(id)));
    const { found: memos, unreadable } = decryptAll(records, (record) => this.#decrypt(record));
    // A memo can have lost the tag since the ids were read.
    return { memos: memos.filter(({ tags }) => tag === undefined || tags.includes(tag)), unreadable };
  }

  /** Moves the memo to the trash. Returns false when there was no such memo. */
  async delete(id: string): Promise<boolean> {
    while (true) {
      const tagHashes = await this.#redis.hGet(this.#memoKey(id), 'tagHashes');
      if (tagHashes === null) return false;
      const now = this.#now().getTime();
      const deleted = await this.#redis.eval(TRASH_SCRIPT, {
        keys: this.#allKeys(id, splitTagHashes(tagHashes)),
        arguments: [tagHashes, id, String(now), String(TRASH_MS), String(now - TRASH_MS)],
      });
      // 0 means an edit or a key rotation replaced the tag hashes, or someone else deleted the memo.
      if (deleted === 1) return true;
    }
  }

  /** Takes a memo out of the trash, unchanged. Returns false when it is not there. */
  async restore(id: string): Promise<boolean> {
    while (true) {
      const record = await this.#readRecord(id, this.#trashKey(id));
      if (record === null) return false;
      const { tagHashes, createdAt } = record;
      const restored = await this.#redis.eval(RESTORE_SCRIPT, {
        keys: this.#allKeys(id, tagHashes),
        arguments: [tagHashes.join(','), id, String(Date.parse(createdAt))],
      });
      // 0 means a key rotation replaced the tag hashes, or someone else restored the memo.
      if (restored === 1) return true;
    }
  }

  /** Every memo, oldest first and still encrypted, for backups. Leaves out the trash. */
  exportRecords(): AsyncGenerator<MemoRecord> {
    return this.#records(this.#indexKey, (id) => this.#memoKey(id));
  }

  async *#records(indexKey: string, keyOf: (id: string) => string): AsyncGenerator<MemoRecord> {
    const ids = await this.#redis.zRange(indexKey, 0, -1);
    for (let start = 0; start < ids.length; start += EXPORT_BATCH_SIZE) {
      const batch = ids.slice(start, start + EXPORT_BATCH_SIZE);
      const records = await Promise.all(batch.map((id) => this.#readRecord(id, keyOf(id))));
      // A memo deleted since the ids were read comes back as null.
      for (const record of records) if (record !== null) yield record;
    }
  }

  /** Throws unless the configured keys can decrypt every memo. */
  checkRecords(records: MemoRecord[]): void {
    for (const { id, data, keyVersion } of records) this.#cipher.decrypt(id, { data, keyVersion });
  }

  /**
   * Adds memos from a backup and leaves existing ones as they are, so it is safe to run again.
   * Memos in the trash come back as they were in the backup.
   * Writes nothing unless the configured keys can decrypt every memo.
   */
  async importRecords(records: MemoRecord[]): Promise<{ restored: number; skipped: number }> {
    this.checkRecords(records);

    let restored = 0;
    for (const record of records) {
      if (await this.#add(this.#withCurrentKey(record))) restored++;
    }
    return { restored, skipped: records.length - restored };
  }

  /**
   * Encrypts every memo that still uses the previous key with the current one, and rebuilds its tag
   * hashes. Includes the trash, where the time left does not change. Each memo changes in one step, so it is safe to stop, run again, or use the server
   * meanwhile.
   */
  async rotateKeys(): Promise<{ rotated: number; skipped: number }> {
    let rotated = 0;
    let skipped = 0;
    const rotate = async (record: MemoRecord, trashed: boolean) => {
      const outdated = record.keyVersion !== this.#cipher.keyVersion;
      if (outdated && (await this.#replace(record, this.#withCurrentKey(record), trashed))) rotated++;
      else skipped++;
    };
    for await (const record of this.exportRecords()) await rotate(record, false);
    const trash = this.#records(this.#trashIndexKey, (id) => this.#trashKey(id));
    for await (const record of trash) await rotate(record, true);
    return { rotated, skipped };
  }

  #withCurrentKey(record: MemoRecord): MemoRecord {
    if (record.keyVersion === this.#cipher.keyVersion) return record;
    return this.#encrypt(this.#decrypt(record));
  }

  #encrypt({ id, content, tags, createdAt, updatedAt }: Memo): MemoRecord {
    const tagHashes = tags.map((tag) => this.#cipher.hashTag(tag));
    const encrypted = this.#cipher.encrypt(id, JSON.stringify({ content, tags }));
    return { id, createdAt, updatedAt, tagHashes, ...encrypted };
  }

  #decrypt(record: MemoRecord): Memo {
    const { id, createdAt, updatedAt } = record;
    const plaintext = this.#cipher.decrypt(id, record);
    const { content, tags } = JSON.parse(plaintext) as Pick<Memo, 'content' | 'tags'>;
    return { id, content, tags, createdAt, updatedAt };
  }

  /** Still encrypted. Returns null when there is no such memo. */
  async #readRecord(id: string, key = this.#memoKey(id)): Promise<MemoRecord | null> {
    const fields = await this.#redis.hGetAll(key);
    const { data, keyVersion, createdAt, updatedAt = createdAt, tagHashes } = fields;
    if (
      data === undefined ||
      keyVersion === undefined ||
      createdAt === undefined ||
      updatedAt === undefined
    ) {
      return null;
    }
    return {
      id,
      createdAt,
      updatedAt,
      keyVersion: Number(keyVersion),
      tagHashes: splitTagHashes(tagHashes),
      data,
    };
  }

  /** Returns false when the memo was deleted or changed since `old` was read. */
  async #replace(old: MemoRecord, replacement: MemoRecord, trashed = false): Promise<boolean> {
    const { id, createdAt, updatedAt, keyVersion, tagHashes, data } = replacement;
    const replaced = await this.#redis.eval(REPLACE_SCRIPT, {
      // A memo in the trash is in no tag set.
      keys: trashed
        ? [this.#trashKey(id)]
        : [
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
        String(trashed ? 0 : old.tagHashes.length),
        updatedAt,
      ],
    });
    return replaced === 1;
  }

  async #readRanges(
    ranges: (readonly [string, string | number, string | number, ZRangeOptions])[],
  ): Promise<{ value: string; score: number }[][]> {
    // Upstash bills MULTI and EXEC as well.
    if (ranges.length === 1) return [await this.#redis.zRangeWithScores(...ranges[0]!)];
    // One transaction, so a memo moving between the sets of two keys is seen exactly once.
    const transaction = this.#redis.multi();
    for (const range of ranges) transaction.zRangeWithScores(...range);
    return (await transaction.exec()) as unknown as { value: string; score: number }[][];
  }

  /** The sorted sets that together list every memo, or every memo with the tag. */
  #listKeys(tag?: string): string[] {
    if (tag === undefined) return [this.#indexKey];
    return this.#cipher.searchHashes(tag).map((hash) => this.#tagKey(hash));
  }

  /**
   * Without a limit, every entry. Memos saved in the same millisecond are in descending order of id,
   * as Redis sorts them, so `after` continues at the right one of them.
   */
  async #newest(
    keys: string[],
    { limit, after, newerThan }: { limit?: number; after?: Position; newerThan?: number } = {},
  ): Promise<Position[]> {
    const end = newerThan === undefined ? '-inf' : `(${newerThan}`;
    const options = {
      BY: 'SCORE',
      REV: true,
      ...(limit === undefined ? {} : { LIMIT: { offset: 0, count: limit } }),
    } as const;
    const ranges =
      after === undefined
        ? keys.map((key) => [key, '+inf', end, options] as const)
        : keys.flatMap((key) => [
            [key, after.score, after.score, { BY: 'SCORE' }] as const,
            [key, `(${after.score}`, end, options] as const,
          ]);
    const entries = (await this.#readRanges(ranges)).flat();
    return entries
      .map(({ value, score }) => ({ id: value, score }))
      .filter(({ id, score }) => after === undefined || score < after.score || id < after.id)
      .sort((a, b) => b.score - a.score || (a.id < b.id ? 1 : -1))
      .slice(0, limit);
  }

  /** Returns false, and changes nothing, when there is a memo with this id outside the trash. */
  async #add(record: MemoRecord): Promise<boolean> {
    const { id, createdAt, updatedAt, keyVersion, tagHashes, data } = record;
    const fields = {
      data,
      keyVersion: String(keyVersion),
      tagHashes: tagHashes.join(','),
      createdAt,
      updatedAt,
    };
    const added = await this.#redis.eval(ADD_SCRIPT, {
      keys: this.#allKeys(id, tagHashes),
      arguments: [id, String(Date.parse(createdAt)), ...Object.entries(fields).flat()],
    });
    return added === 1;
  }

  /** Every key a memo can be in, in the order that the scripts expect. */
  #allKeys(id: string, tagHashes: string[]): string[] {
    return [
      this.#memoKey(id),
      this.#indexKey,
      this.#trashKey(id),
      this.#trashIndexKey,
      ...tagHashes.map((hash) => this.#tagKey(hash)),
    ];
  }

  get #indexKey(): string {
    return `${this.#prefix}memos`;
  }

  #memoKey(id: string): string {
    return `${this.#prefix}memo:${id}`;
  }

  get #trashIndexKey(): string {
    return `${this.#prefix}trash`;
  }

  #trashKey(id: string): string {
    return `${this.#prefix}trash:${id}`;
  }

  #tagKey(hash: string): string {
    return `${this.#prefix}tag:${hash}`;
  }
}

function normalizeTags(tags: string[]): string[] {
  return [...new Set(tags.map(normalize))];
}

function splitTagHashes(value: string | null | undefined): string[] {
  return value?.split(',').filter(Boolean) ?? [];
}
