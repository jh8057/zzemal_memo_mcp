import { randomUUID } from 'node:crypto';
import type { CardRecord } from './backup-format.js';
import { decryptAll } from './decrypt-all.js';
import {
  daysBetween,
  type Grade,
  newProgress,
  type Progress,
  review,
  seoulDay,
} from './card-schedule.js';
import type { MemoCipher } from './memo-cipher.js';
import { normalize } from './normalize.js';
import type { Redis } from './redis.js';

const BATCH_SIZE = 100;
const LOG_BATCH_SIZE = 1000;
/** Years of reviews. The oldest ones beyond this number are removed. */
const MAX_REVIEWS = 100_000;

/**
 * Adds a card, unless this id or question exists. Then it changes nothing and returns the id of the
 * existing card.
 * KEYS: card, due index, questions, deck set (if any).
 * ARGV: id, due, number of question hashes, question hashes (current first), fields and values.
 */
const ADD_SCRIPT = `
if redis.call('EXISTS', KEYS[1]) == 1 then return ARGV[1] end
local hashes = tonumber(ARGV[3])
for i = 4, 3 + hashes do
  local existing = redis.call('HGET', KEYS[3], ARGV[i])
  if existing then return existing end
end
redis.call('HSET', KEYS[1], unpack(ARGV, 4 + hashes))
redis.call('ZADD', KEYS[2], ARGV[2], ARGV[1])
redis.call('HSET', KEYS[3], ARGV[4], ARGV[1])
if KEYS[4] then redis.call('ZADD', KEYS[4], ARGV[2], ARGV[1]) end
return false`;

/**
 * Deletes a card, unless a key rotation changed it since it was read.
 * KEYS: card, due index, questions, deck set (if any). ARGV: expected data, id, question hash.
 */
const DELETE_SCRIPT = `
if redis.call('HGET', KEYS[1], 'data') ~= ARGV[1] then return 0 end
redis.call('DEL', KEYS[1])
redis.call('ZREM', KEYS[2], ARGV[2])
redis.call('HDEL', KEYS[3], ARGV[3])
if KEYS[4] then redis.call('ZREM', KEYS[4], ARGV[2]) end
return 1`;

/**
 * Replaces the ciphertext and hashes of a card, unless it was deleted or replaced meanwhile. Leaves
 * the progress alone, which a review can change at the same time.
 * KEYS: card, due index, questions, old and new deck set (if any).
 * ARGV: expected data, id, old question hash, new question hash, fields and values.
 */
const REPLACE_SCRIPT = `
if redis.call('HGET', KEYS[1], 'data') ~= ARGV[1] then return 0 end
redis.call('HSET', KEYS[1], unpack(ARGV, 5))
redis.call('HDEL', KEYS[3], ARGV[3])
redis.call('HSET', KEYS[3], ARGV[4], ARGV[2])
if KEYS[4] then
  redis.call('ZREM', KEYS[4], ARGV[2])
  redis.call('ZADD', KEYS[5], redis.call('ZSCORE', KEYS[2], ARGV[2]), ARGV[2])
end
return 1`;

/**
 * Stores the new progress of a card and logs the review, unless the card was reviewed, deleted or
 * moved to another key since it was read.
 * KEYS: card, due index, questions, deck set (if any), review log last.
 * ARGV: expected progress, expected data, id, new due, new progress, maximum log length, grade, day.
 */
const GRADE_SCRIPT = `
if redis.call('HGET', KEYS[1], 'progress') ~= ARGV[1] then return 0 end
if redis.call('HGET', KEYS[1], 'data') ~= ARGV[2] then return 0 end
redis.call('HSET', KEYS[1], 'progress', ARGV[5])
redis.call('ZADD', KEYS[2], ARGV[4], ARGV[3])
if #KEYS == 5 then redis.call('ZADD', KEYS[4], ARGV[4], ARGV[3]) end
redis.call('XADD', KEYS[#KEYS], 'MAXLEN', '~', ARGV[6], '*', 'cardId', ARGV[3], 'grade', ARGV[7], 'day', ARGV[8])
return 1`;

export interface NewCard {
  question: string;
  answer: string;
  deck?: string | undefined;
  tags?: string[] | undefined;
}

export interface Card {
  id: string;
  question: string;
  answer: string;
  /** Null for a card without a deck. */
  deck: string | null;
  tags: string[];
  createdAt: string;
  progress: Progress;
}

export type SaveResult =
  | { status: 'saved'; card: Card }
  /** `id` is the card that already has this question. */
  | { status: 'duplicate'; id: string };

export type GradeResult =
  | { status: 'graded'; progress: Progress }
  | { status: 'not-found' }
  /** Not to be reviewed before that time. Most likely someone else has just graded it. */
  | { status: 'not-due'; due: string };

export interface DueCards {
  /** The longest overdue first. */
  cards: Card[];
  /** All cards that are due, not only the returned ones. */
  total: number;
  /** Ids of due cards that could not be decrypted. */
  unreadable: string[];
}

export interface CardPage {
  /** Ordered by id, which says nothing about their age. */
  cards: Card[];
  /** All cards, or all of the deck, not only those on this page. */
  total: number;
  /** Ids of cards on this page that could not be decrypted. */
  unreadable: string[];
  /** Pass it as `after` to get the next page. Missing on the last page. */
  next?: string;
}

export interface DeckStats {
  /** Null for the cards without a deck. */
  deck: string | null;
  cards: number;
  due: number;
  reviews: number;
  /** Share of the reviews that were graded good, from 0 to 1. Null before the first review. */
  correctRate: number | null;
}

export interface CardStats {
  due: number;
  /** Days in a row with a review, in all decks. Today only counts once something was reviewed. */
  streakDays: number;
  /** The deck with the most cards first. */
  decks: DeckStats[];
  /** Ids of cards that could not be decrypted. Only `due` includes them. */
  unreadable: string[];
}

export interface CardStoreOptions {
  /** Prepended to every Redis key. Tests use it to stay out of real data. */
  prefix?: string;
  now?: () => Date;
}

/**
 * Redis layout:
 *   {prefix}card:{id}              hash  data (encrypted JSON of question, answer, deck and tags),
 *                                        keyVersion, deckHash ("" without a deck), questionHash,
 *                                        createdAt (ISO 8601), progress (JSON of Progress)
 *   {prefix}card:due               zset  member = id, score = time of the next review in ms
 *   {prefix}card:deck:{deck hash}  zset  same as card:due, for the cards of that deck
 *   {prefix}card:reviews           stream  cardId, grade, day (in Seoul, like 2026-01-31)
 *   {prefix}card:questions         hash  field = question hash, value = id. Keeps questions unique
 */
export class CardStore {
  readonly #redis: Redis;
  readonly #cipher: MemoCipher;
  readonly #prefix: string;
  readonly #now: () => Date;

  constructor(
    redis: Redis,
    cipher: MemoCipher,
    { prefix = '', now = () => new Date() }: CardStoreOptions = {},
  ) {
    this.#redis = redis;
    this.#cipher = cipher;
    this.#prefix = prefix;
    this.#now = now;
  }

  /** The question must be new. Spaces around it do not count as a difference. */
  async save({ question, answer, deck, tags = [] }: NewCard): Promise<SaveResult> {
    const now = this.#now();
    const card: Card = {
      id: randomUUID(),
      question,
      answer,
      deck: deck === undefined ? null : normalize(deck),
      tags: [...new Set(tags.map(normalize))],
      createdAt: now.toISOString(),
      progress: newProgress(now),
    };
    const existing = await this.#add(card);
    return existing === null ? { status: 'saved', card } : { status: 'duplicate', id: existing };
  }

  /** Saves the cards with new questions, and skips the others. Safe to run again. */
  async saveAll(cards: NewCard[]): Promise<{ saved: number; skipped: number }> {
    // Redis handles these in order, so of two cards with one question the first is saved.
    const results = await Promise.all(cards.map((card) => this.save(card)));
    const saved = results.filter(({ status }) => status === 'saved').length;
    return { saved, skipped: cards.length - saved };
  }

  async read(id: string): Promise<Card | null> {
    const record = await this.#readRecord(id);
    return record && this.#decrypt(record);
  }

  /** Cards to review now. With a deck, only those of exactly that deck. */
  async due(limit: number, deck?: string): Promise<DueCards> {
    const now = this.#now().getTime();
    const ids = await this.#ids(deck, now);
    const due: DueCards = { cards: [], total: ids.length, unreadable: [] };
    // Goes on past damaged cards, or a few of them could hide all the others.
    for (let start = 0; start < ids.length && due.cards.length < limit; start += limit) {
      const { found, unreadable } = await this.#readAll(ids.slice(start, start + limit));
      // A card can have been reviewed since the ids were read.
      due.cards.push(...found.filter(({ progress }) => Date.parse(progress.due) <= now));
      due.unreadable.push(...unreadable);
    }
    return { ...due, cards: due.cards.slice(0, limit) };
  }

  /**
   * Every card, due or not. With a deck, only those of exactly that deck. Goes by id, because the
   * review times change with every grade and cards would move between pages.
   */
  async list(limit: number, { deck, after }: { deck?: string; after?: string } = {}): Promise<CardPage> {
    const ids = (await this.#ids(deck)).sort();
    const rest = after === undefined ? ids : ids.filter((id) => id > after);
    const page = rest.slice(0, limit);
    const { found: cards, unreadable } = await this.#readAll(page);
    return {
      cards,
      total: ids.length,
      unreadable,
      ...(rest.length > limit ? { next: page.at(-1)! } : {}),
    };
  }

  /**
   * Records a review and sets the time of the next one. Only a card that is due can be graded, and
   * afterwards it is not due before tomorrow, so two AIs grading the same review count once.
   */
  async grade(id: string, grade: Grade): Promise<GradeResult> {
    while (true) {
      const record = await this.#readRecord(id);
      if (record === null) return { status: 'not-found' };
      const now = this.#now();
      const { due } = record.progress;
      if (Date.parse(due) > now.getTime()) return { status: 'not-due', due };

      const progress = review(record.progress, grade, now);
      const graded = await this.#redis.eval(GRADE_SCRIPT, {
        keys: [...this.#keysOf(record), this.#reviewsKey],
        arguments: [
          JSON.stringify(record.progress),
          record.data,
          id,
          String(Date.parse(progress.due)),
          JSON.stringify(progress),
          String(MAX_REVIEWS),
          grade,
          seoulDay(now),
        ],
      });
      // 0 means the card changed since it was read here. Look again.
      if (graded === 1) return { status: 'graded', progress };
    }
  }

  /** Decrypts every card, or those of one deck, because Redis does not know the names of decks. */
  async stats(deck?: string): Promise<CardStats> {
    const now = this.#now();
    const [ids, dueIds, streakDays] = await Promise.all([
      this.#ids(deck),
      this.#ids(deck, now.getTime()),
      this.#streak(seoulDay(now)),
    ]);
    const decks = new Map<string | null, { cards: number; due: number; reviews: number; correct: number }>();
    const unreadable: string[] = [];
    for (let start = 0; start < ids.length; start += BATCH_SIZE) {
      const batch = await this.#readAll(ids.slice(start, start + BATCH_SIZE));
      unreadable.push(...batch.unreadable);
      for (const { deck: name, progress } of batch.found) {
        const sum = decks.get(name) ?? { cards: 0, due: 0, reviews: 0, correct: 0 };
        sum.cards++;
        if (Date.parse(progress.due) <= now.getTime()) sum.due++;
        sum.reviews += progress.reviews;
        sum.correct += progress.correct;
        decks.set(name, sum);
      }
    }
    return {
      due: dueIds.length,
      streakDays,
      decks: [...decks]
        .map(([name, { cards, due, reviews, correct }]) => ({
          deck: name,
          cards,
          due,
          reviews,
          correctRate: reviews === 0 ? null : Math.round((correct / reviews) * 100) / 100,
        }))
        .sort((a, b) => b.cards - a.cards || (a.deck ?? '').localeCompare(b.deck ?? '')),
      unreadable,
    };
  }

  /** Reads the review log from the newest entry back to the first day without a review. */
  async #streak(today: string): Promise<number> {
    let streak = 0;
    let expected = today;
    let end = '+';
    while (true) {
      const entries =
        (await this.#redis.xRevRange(this.#reviewsKey, end, '-', { COUNT: LOG_BATCH_SIZE })) ?? [];
      for (const { message } of entries) {
        const gap = daysBetween(message.day!, expected);
        if (gap < 0) continue; // The day that was counted last.
        // No review yet today does not end the streak.
        if (gap > (streak === 0 ? 1 : 0)) return streak;
        streak++;
        expected = previousDay(message.day!);
      }
      if (entries.length < LOG_BATCH_SIZE) return streak;
      end = `(${entries.at(-1)!.id}`;
    }
  }

  /** Returns false when there was no such card. */
  async delete(id: string): Promise<boolean> {
    while (true) {
      const record = await this.#readRecord(id);
      if (record === null) return false;
      const deleted = await this.#redis.eval(DELETE_SCRIPT, {
        keys: this.#keysOf(record),
        arguments: [record.data, id, record.questionHash],
      });
      // 0 means a key rotation replaced the card, or someone else deleted it.
      if (deleted === 1) return true;
    }
  }

  /** Every card, still encrypted, for backups. */
  async *exportRecords(): AsyncGenerator<CardRecord> {
    const ids = await this.#redis.zRange(this.#dueKey, 0, -1);
    for (let start = 0; start < ids.length; start += BATCH_SIZE) {
      const batch = ids.slice(start, start + BATCH_SIZE);
      const records = await Promise.all(batch.map((id) => this.#readRecord(id)));
      // A card deleted since the ids were read comes back as null.
      for (const record of records) if (record !== null) yield record;
    }
  }

  /** Throws unless the configured keys can decrypt every card. */
  checkRecords(records: CardRecord[]): void {
    for (const record of records) this.#decrypt(record);
  }

  /**
   * Adds cards from a backup, with their progress. Leaves existing cards and questions as they are,
   * so it is safe to run again. Writes nothing unless the configured keys can decrypt every card.
   */
  async importRecords(records: CardRecord[]): Promise<{ restored: number; skipped: number }> {
    const cards = records.map((record) => this.#decrypt(record));
    let restored = 0;
    for (const card of cards) if ((await this.#add(card)) === null) restored++;
    return { restored, skipped: records.length - restored };
  }

  /**
   * Encrypts every card that still uses the previous key with the current one, and rebuilds its
   * hashes. Each card changes in one step, so it is safe to stop, run again, or use the server
   * meanwhile.
   */
  async rotateKeys(): Promise<{ rotated: number; skipped: number }> {
    let rotated = 0;
    let skipped = 0;
    for await (const record of this.exportRecords()) {
      const outdated = record.keyVersion !== this.#cipher.keyVersion;
      if (outdated && (await this.#replace(record, this.#encrypt(this.#decrypt(record))))) rotated++;
      else skipped++;
    }
    return { rotated, skipped };
  }

  /** Every card, or those of a deck, that is due by the given time in ms. The first due comes first. */
  async #ids(deck?: string, dueBy: number | '+inf' = '+inf'): Promise<string[]> {
    const range = ['-inf', dueBy, { BY: 'SCORE' }] as const;
    if (deck === undefined) return this.#redis.zRange(this.#dueKey, ...range);

    const keys = this.#cipher.deckHashes(normalize(deck)).map((hash) => this.#deckKey(hash));
    // Upstash bills MULTI and EXEC as well.
    if (keys.length === 1) return this.#redis.zRange(keys[0]!, ...range);
    // One transaction, so a card moving between the sets of two keys is seen exactly once.
    const transaction = this.#redis.multi();
    for (const key of keys) transaction.zRangeWithScores(key, ...range);
    const sets = (await transaction.exec()) as unknown as { value: string; score: number }[][];
    return sets
      .flat()
      .sort((a, b) => a.score - b.score)
      .map(({ value }) => value);
  }

  async #readAll(ids: string[]) {
    const records = await Promise.all(ids.map((id) => this.#readRecord(id)));
    return decryptAll(records, (record) => this.#decrypt(record));
  }

  /** Returns null when the card was added, or else the id of the card that is in the way. */
  async #add(card: Card): Promise<string | null> {
    const record = this.#encrypt(card);
    const questionHashes = this.#cipher.questionHashes(normalize(card.question));
    const fields = {
      ...ciphertextFields(record),
      createdAt: record.createdAt,
      progress: JSON.stringify(record.progress),
    };
    const existing = await this.#redis.eval(ADD_SCRIPT, {
      keys: this.#keysOf(record),
      arguments: [
        record.id,
        String(Date.parse(record.progress.due)),
        String(questionHashes.length),
        ...questionHashes,
        ...Object.entries(fields).flat(),
      ],
    });
    return typeof existing === 'string' ? existing : null;
  }

  /** Returns false when the card was deleted or replaced since `old` was read. */
  async #replace(old: CardRecord, replacement: CardRecord): Promise<boolean> {
    const { id, questionHash, deckHash } = replacement;
    const replaced = await this.#redis.eval(REPLACE_SCRIPT, {
      keys: [...this.#keysOf(old), ...(deckHash === null ? [] : [this.#deckKey(deckHash)])],
      arguments: [
        old.data,
        id,
        old.questionHash,
        questionHash,
        ...Object.entries(ciphertextFields(replacement)).flat(),
      ],
    });
    return replaced === 1;
  }

  #encrypt({ id, question, answer, deck, tags, createdAt, progress }: Card): CardRecord {
    return {
      id,
      createdAt,
      progress,
      deckHash: deck === null ? null : this.#cipher.deckHashes(deck)[0]!,
      questionHash: this.#cipher.questionHashes(normalize(question))[0]!,
      ...this.#cipher.encrypt(cipherId(id), JSON.stringify({ question, answer, deck, tags })),
    };
  }

  #decrypt(record: CardRecord): Card {
    const { id, createdAt, progress } = record;
    const plaintext = this.#cipher.decrypt(cipherId(id), record);
    const { question, answer, deck, tags } = JSON.parse(plaintext) as Omit<
      Card,
      'id' | 'createdAt' | 'progress'
    >;
    return { id, question, answer, deck, tags, createdAt, progress };
  }

  /** Still encrypted. Returns null when there is no such card. */
  async #readRecord(id: string): Promise<CardRecord | null> {
    const fields = await this.#redis.hGetAll(this.#cardKey(id));
    const { data, keyVersion, deckHash, questionHash, createdAt, progress } = fields;
    if (
      data === undefined ||
      keyVersion === undefined ||
      questionHash === undefined ||
      createdAt === undefined ||
      progress === undefined
    ) {
      return null;
    }
    return {
      id,
      createdAt,
      keyVersion: Number(keyVersion),
      deckHash: deckHash || null,
      questionHash,
      progress: JSON.parse(progress) as Progress,
      data,
    };
  }

  /** The keys a card is in, in the order that the scripts expect. */
  #keysOf({ id, deckHash }: CardRecord): string[] {
    return [
      this.#cardKey(id),
      this.#dueKey,
      `${this.#prefix}card:questions`,
      ...(deckHash === null ? [] : [this.#deckKey(deckHash)]),
    ];
  }

  get #dueKey(): string {
    return `${this.#prefix}card:due`;
  }

  get #reviewsKey(): string {
    return `${this.#prefix}card:reviews`;
  }

  #cardKey(id: string): string {
    return `${this.#prefix}card:${id}`;
  }

  #deckKey(hash: string): string {
    return `${this.#prefix}card:deck:${hash}`;
  }
}

/** The Redis fields that change with the encryption key. */
function ciphertextFields({ data, keyVersion, deckHash, questionHash }: CardRecord) {
  return { data, keyVersion: String(keyVersion), deckHash: deckHash ?? '', questionHash };
}

function previousDay(day: string): string {
  return new Date(Date.parse(day) - 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

/** Authenticated with the ciphertext. Never equal to a memo id, so the two cannot be swapped. */
function cipherId(id: string): string {
  return `card:${id}`;
}
