import { randomBytes, randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, test } from 'vitest';
import type { CardRecord } from '../src/backup-format.js';
import { type Card, CardStore, type NewCard } from '../src/card-store.js';
import { MemoCipher } from '../src/memo-cipher.js';
import { MemoStore } from '../src/memo-store.js';
import { connectTestRedis } from './helpers.js';

let db: Awaited<ReturnType<typeof connectTestRedis>>;
let time: number;
/** The same cards seen by a server before, during and after a key rotation. */
let before: CardStore;
let during: CardStore;
let after: CardStore;
let memos: MemoStore;

beforeEach(async () => {
  db = await connectTestRedis();
  time = Date.parse('2026-01-01T03:00:00Z'); // Noon in Seoul.
  const options = { prefix: db.prefix, now: () => new Date(time) };
  const oldCipher = new MemoCipher(1, randomBytes(32));
  const newKey = randomBytes(32);
  before = new CardStore(db.redis, oldCipher, options);
  during = new CardStore(db.redis, new MemoCipher(2, newKey, oldCipher), options);
  after = new CardStore(db.redis, new MemoCipher(2, newKey), options);
  memos = new MemoStore(db.redis, oldCipher, options);
});

afterEach(() => db.close());

/** Saves a card that must be new, one second after the previous one. */
async function save(store: CardStore, question: string, rest: Partial<NewCard> = {}): Promise<Card> {
  time += 1000;
  const result = await store.save({ question, answer: `answer to ${question}`, ...rest });
  if (result.status !== 'saved') throw new Error('expected a new card');
  return result.card;
}

async function records(store: CardStore): Promise<CardRecord[]> {
  const found = [];
  for await (const record of store.exportRecords()) found.push(record);
  return found;
}

test('reads back exactly what was saved', async () => {
  const card = await save(before, ' TCP와 UDP의\n차이? ', { deck: ' 네트워크 ', tags: ['a', ' a '] });

  expect(card).toMatchObject({ question: ' TCP와 UDP의\n차이? ', deck: '네트워크', tags: ['a'] });
  expect(card.progress.due).toBe(card.createdAt);
  expect(await before.read(card.id)).toEqual(card);
  expect(await before.read(randomUUID())).toBeNull();
  expect((await save(before, 'no deck')).deck).toBeNull();
});

test('stores only ciphertext, and keeps cards apart from memos', async () => {
  await save(before, 'question-marker', { answer: 'answer-marker', deck: 'deck-marker', tags: ['tag-marker'] });

  expect(await db.dump()).not.toContain('marker');
  expect((await memos.list(10)).memos).toEqual([]);
  expect((await memos.search(['marker'], 10)).memos).toEqual([]);
  expect((await memos.tags()).tags).toEqual([]);
});

test('a memo copied onto a card does not decrypt', async () => {
  const card = await save(before, 'question');
  const memo = await memos.save('memo');
  const data = (await db.redis.hGet(`${db.prefix}memo:${memo.id}`, 'data'))!;
  await db.redis.hSet(`${db.prefix}card:${card.id}`, 'data', data);
  await expect(before.read(card.id)).rejects.toThrow('could not be decrypted');
});

test('saves a question only once, even at the same time', async () => {
  const card = await save(before, '회의란?');
  const again = { question: ' 회의란? '.normalize('NFD'), answer: 'other', deck: 'other' };
  expect(await before.save(again)).toEqual({ status: 'duplicate', id: card.id });
  expect(await during.save(again)).toEqual({ status: 'duplicate', id: card.id });

  const results = await Promise.all(
    Array.from({ length: 20 }, () => before.save({ question: 'new', answer: 'a' })),
  );
  expect(results.filter(({ status }) => status === 'saved')).toHaveLength(1);
  expect(await records(before)).toHaveLength(2);
});

test('delete leaves nothing behind, and the question can be saved again', async () => {
  const card = await save(before, 'question', { deck: 'a' });
  expect(await before.delete(card.id)).toBe(true);
  expect(await before.delete(card.id)).toBe(false);
  expect(await before.read(card.id)).toBeNull();
  expect(await db.keys()).toEqual([]);
  await save(before, 'question');
});

test('restores a backup and leaves existing cards and questions as they are', async () => {
  const kept = await save(before, 'kept');
  const lost = await save(before, 'lost', { deck: 'a' });
  const replaced = await save(before, 'replaced');
  const backup = await records(before);
  await before.delete(lost.id);
  await before.delete(replaced.id);
  const replacement = await save(before, 'replaced', { answer: 'better' });

  expect(await before.importRecords(backup)).toEqual({ restored: 1, skipped: 2 });
  expect(await before.importRecords(backup)).toEqual({ restored: 0, skipped: 3 });
  expect(await before.read(kept.id)).toEqual(kept);
  expect(await before.read(lost.id)).toEqual(lost);
  expect(await before.read(replaced.id)).toBeNull();
  expect(await before.read(replacement.id)).toEqual(replacement);
});

test('restores a backup made with the previous key under the current key', async () => {
  const card = await save(before, 'question', { deck: 'a' });
  const backup = await records(before);
  await db.redis.del(await db.keys());

  await expect(after.importRecords(backup)).rejects.toThrow('needs encryption key version 1');
  expect(await during.importRecords(backup)).toEqual({ restored: 1, skipped: 0 });
  expect(await after.read(card.id)).toEqual(card);
});

test('moves every card, deck and question to the new key', async () => {
  const cards = [];
  // More than one batch.
  for (let i = 0; i < 101; i++) cards.push(await save(before, `q ${i}`, i % 2 ? { deck: 'a' } : {}));
  const keys = await db.keys();

  expect(await during.rotateKeys()).toEqual({ rotated: 101, skipped: 0 });
  expect(await during.rotateKeys()).toEqual({ rotated: 0, skipped: 101 });
  for (const card of cards) expect(await after.read(card.id)).toEqual(card);
  expect(await after.save({ question: 'q 0', answer: 'x' })).toEqual({
    status: 'duplicate',
    id: cards[0]!.id,
  });
  // The deck set moved to its new hash.
  expect(await db.keys()).toHaveLength(keys.length);
  for (const { id } of cards) await after.delete(id);
  expect(await db.keys()).toEqual([]);
});

test('a card deleted while keys rotate leaves nothing behind', async () => {
  const cards = [];
  for (let i = 0; i < 60; i++) cards.push(await save(before, `q ${i}`, { deck: 'a' }));
  const [, deleted] = await Promise.all([
    during.rotateKeys(),
    Promise.all(cards.map(({ id }) => during.delete(id))),
  ]);
  expect(deleted.every(Boolean)).toBe(true);
  expect(await db.keys()).toEqual([]);
});

const due = async (store: CardStore, limit: number, deck?: string) =>
  (await store.due(limit, deck)).cards.map(({ question }) => question);

test('gives the cards that are due, the longest overdue first', async () => {
  await save(before, 'first', { deck: 'a' });
  await save(during, 'second');
  await save(before, 'third', { deck: 'b' });
  await save(during, 'fourth', { deck: 'a' });

  expect(await due(during, 10)).toEqual(['first', 'second', 'third', 'fourth']);
  expect(await due(during, 10, ' a ')).toEqual(['first', 'fourth']);
  expect(await due(during, 10, 'A')).toEqual([]);
  expect(await during.due(2)).toMatchObject({
    cards: [{ question: 'first' }, { question: 'second' }],
    total: 4,
  });

  await during.rotateKeys();
  expect(await due(after, 10, 'a')).toEqual(['first', 'fourth']);
});

test('a card is due from its exact time on', async () => {
  const { progress } = await save(before, 'question');
  time = Date.parse(progress.due) - 1;
  expect(await due(before, 10)).toEqual([]);
  time++;
  expect(await due(before, 10)).toEqual(['question']);
});

test('damaged cards are reported and do not hide the others', async () => {
  const damaged = [];
  for (let i = 0; i < 3; i++) {
    const { id } = await save(before, `damaged ${i}`);
    await db.redis.hSet(`${db.prefix}card:${id}`, 'data', 'damaged');
    damaged.push(id);
  }
  const card = await save(before, 'fine');
  expect(await before.due(1)).toEqual({ cards: [card], total: 4, unreadable: damaged });
});

const reviewLog = async () =>
  ((await db.redis.xRange(`${db.prefix}card:reviews`, '-', '+')) ?? []).map(({ message }) => ({ ...message }));

test('grading moves the card to its next review and logs it', async () => {
  const card = await save(before, 'question-marker', { deck: 'deck-marker' });
  const result = await before.grade(card.id, 'good');
  if (result.status !== 'graded') throw new Error('expected a grade');

  expect(result.progress).toMatchObject({ due: '2026-01-02T15:00:00.000Z', reviews: 1, correct: 1 });
  expect(await before.read(card.id)).toEqual({ ...card, progress: result.progress });
  expect(await reviewLog()).toEqual([{ cardId: card.id, grade: 'good', day: '2026-01-01' }]);
  expect(await db.dump()).not.toContain('marker');

  time = Date.parse('2026-01-02T14:59:59.999Z');
  expect(await due(before, 10)).toEqual([]);
  expect(await before.grade(card.id, 'again')).toEqual({
    status: 'not-due',
    due: '2026-01-02T15:00:00.000Z',
  });
  time++;
  expect(await due(before, 10)).toEqual(['question-marker']);
  expect(await due(before, 10, 'deck-marker')).toEqual(['question-marker']);
  expect(await before.grade(card.id, 'again')).toMatchObject({
    status: 'graded',
    progress: { due: '2026-01-03T15:00:00.000Z', reviews: 2, correct: 1 },
  });
  expect(await before.grade(randomUUID(), 'good')).toEqual({ status: 'not-found' });
});

test('several AIs grading one review at the same time count once', async () => {
  const card = await save(before, 'question', { deck: 'a' });
  const results = await Promise.all(
    Array.from({ length: 20 }, (_, i) => before.grade(card.id, i % 2 ? 'good' : 'again')),
  );
  expect(results.filter(({ status }) => status === 'graded')).toHaveLength(1);
  expect(results.filter(({ status }) => status === 'not-due')).toHaveLength(19);
  expect((await before.read(card.id))!.progress.reviews).toBe(1);
  expect(await reviewLog()).toHaveLength(1);
});

test('cards graded or deleted while keys rotate keep the result', async () => {
  const cards = [];
  for (let i = 0; i < 60; i++) cards.push(await save(before, `q ${i}`, { deck: 'a' }));
  const [removed, ...rest] = cards;
  const [, results] = await Promise.all([
    during.rotateKeys(),
    Promise.all(rest.map(({ id }) => during.grade(id, 'good'))),
    during.delete(removed!.id),
  ]);
  expect(results.every(({ status }) => status === 'graded')).toBe(true);
  await during.rotateKeys();

  expect(await due(after, 100)).toEqual([]);
  time += 2 * 24 * 60 * 60 * 1000;
  expect(await due(after, 100, 'a')).toHaveLength(59);
  expect((await after.read(rest[0]!.id))!.progress.reviews).toBe(1);
  // 59 cards, the due index, one deck, the questions and the review log.
  expect(await db.keys()).toHaveLength(63);
});

test('a backup keeps the progress', async () => {
  const card = await save(before, 'question');
  await before.grade(card.id, 'hard');
  const graded = await before.read(card.id);
  const lines = [];
  for await (const record of before.exportRecords()) lines.push(record);
  await db.redis.del(await db.keys());

  await before.importRecords(lines);
  expect(await before.read(card.id)).toEqual(graded);
  expect(await due(before, 10)).toEqual([]);
  time += 24 * 60 * 60 * 1000;
  // Still accepted by the script that compares the stored progress.
  expect(await before.grade(card.id, 'good')).toMatchObject({ status: 'graded' });
});

test('saves many cards at once and skips questions that exist', async () => {
  await save(before, 'known');
  const list = [
    { question: 'a', answer: 'first a' },
    { question: ' known ', answer: 'x' },
    { question: 'b', answer: 'b', deck: 'deck' },
    { question: 'a', answer: 'second a' },
  ];
  expect(await before.saveAll(list)).toEqual({ saved: 2, skipped: 2 });
  expect(await before.saveAll(list)).toEqual({ saved: 0, skipped: 4 });

  const { cards } = await before.due(10);
  expect(cards.map(({ answer }) => answer).sort()).toEqual(['answer to known', 'b', 'first a']);
  expect(await due(before, 10, 'deck')).toEqual(['b']);
});

test('lists every card, also one that is not due, and filters by deck', async () => {
  const graded = await save(before, 'graded', { deck: 'a' });
  const other = await save(before, 'other');
  await before.grade(graded.id, 'good');
  expect(await due(before, 10)).toEqual(['other']);

  const page = await before.list(10);
  expect(page).toMatchObject({ total: 2, unreadable: [] });
  expect(page).not.toHaveProperty('next');
  expect(page.cards.map(({ id }) => id)).toEqual([graded.id, other.id].sort());
  expect(await before.list(10, { deck: ' a ' })).toMatchObject({ cards: [{ id: graded.id }], total: 1 });
  expect(await before.list(10, { deck: 'A' })).toEqual({ cards: [], total: 0, unreadable: [] });
});

/** All pages of three cards, with something happening after each page. */
async function listPages(store: CardStore, deck: string, between: (page: Card[]) => Promise<unknown>) {
  const seen: string[] = [];
  let after: string | undefined;
  do {
    const { cards, next } = await store.list(3, { deck, after });
    seen.push(...cards.map(({ id }) => id));
    after = next;
    await between(cards);
  } while (after !== undefined);
  return seen;
}

test('pages neither skip nor repeat cards that are graded or deleted meanwhile', async () => {
  const ids: string[] = [];
  for (let i = 0; i < 10; i++) ids.push((await save(before, `q ${i}`, { deck: 'a' })).id);
  ids.sort();

  // The seventh card is deleted before its page, and the last card of each page after it was seen.
  await before.delete(ids[6]!);
  const seen = await listPages(before, 'a', async (page) => {
    for (const { id } of page.slice(0, 2)) await before.grade(id, 'good');
    await before.delete(page.at(-1)!.id);
    // One from a later page moves to the end of the review order.
    await before.grade(ids[8]!, 'again');
  });
  expect(seen).toEqual(ids.filter((id) => id !== ids[6]));
});

test('pages through a deck while its cards move to a new key', async () => {
  const ids: string[] = [];
  for (let i = 0; i < 5; i++) ids.push((await save(before, `old ${i}`, { deck: 'a' })).id);
  await during.rotateKeys();
  // In the set of the old key, as when a rotation is only half done.
  for (let i = 0; i < 5; i++) ids.push((await save(before, `late ${i}`, { deck: 'a' })).id);
  ids.sort();

  expect((await during.list(3, { deck: 'a' })).total).toBe(10);
  expect(await listPages(during, 'a', async () => {})).toEqual(ids);
  expect(await listPages(during, 'a', () => during.rotateKeys())).toEqual(ids);
  expect(await listPages(after, 'a', async () => {})).toEqual(ids);
});

test('the list names damaged cards and goes on past them', async () => {
  const ids: string[] = [];
  for (let i = 0; i < 4; i++) ids.push((await save(before, `q ${i}`)).id);
  ids.sort();
  for (const id of ids.slice(0, 2)) await db.redis.hSet(`${db.prefix}card:${id}`, 'data', 'damaged');

  const first = await before.list(2);
  expect(first).toEqual({ cards: [], total: 4, unreadable: ids.slice(0, 2), next: ids[1] });
  const second = await before.list(2, { after: first.next! });
  expect(second.cards.map(({ id }) => id)).toEqual(ids.slice(2));
  expect(second.unreadable).toEqual([]);
});

const DAY = 24 * 60 * 60 * 1000;

test('counts cards, due cards and correct answers for each deck', async () => {
  expect(await before.stats()).toEqual({ due: 0, streakDays: 0, decks: [], unreadable: [] });
  const cards = [];
  for (const deck of ['a', 'a', 'a', 'b', undefined]) {
    cards.push(await save(during, `q ${cards.length}`, { deck }));
  }
  await during.grade(cards[0]!.id, 'good');
  await during.grade(cards[1]!.id, 'hard');
  await during.grade(cards[2]!.id, 'again');
  await during.grade(cards[3]!.id, 'good');

  const a = { deck: 'a', cards: 3, due: 0, reviews: 3, correctRate: 0.33 };
  const b = { deck: 'b', cards: 1, due: 0, reviews: 1, correctRate: 1 };
  const none = { deck: null, cards: 1, due: 1, reviews: 0, correctRate: null };
  expect(await during.stats()).toEqual({
    due: 1,
    streakDays: 1,
    decks: [a, none, b],
    unreadable: [],
  });
  expect(await during.stats(' a ')).toEqual({ due: 0, streakDays: 1, decks: [a], unreadable: [] });

  await db.redis.hSet(`${db.prefix}card:${cards[4]!.id}`, 'data', 'damaged');
  expect(await during.stats()).toMatchObject({ due: 1, decks: [a, b], unreadable: [cards[4]!.id] });
});

test('counts the days in a row with a review, by the calendar in Seoul', async () => {
  const streak = async () => (await before.stats()).streakDays;
  const { id } = await save(before, 'daily');
  const other = await save(before, 'other');

  time = Date.parse('2026-01-01T14:59:00Z'); // 23:59 in Seoul.
  await before.grade(id, 'again');
  await before.grade(other.id, 'again');
  expect(await streak()).toBe(1);
  time += 2 * 60 * 1000; // 00:01 the next day.
  expect(await streak()).toBe(1);
  await before.grade(id, 'again');
  expect(await streak()).toBe(2);
  time += DAY;
  await before.grade(id, 'again');
  expect(await streak()).toBe(3);

  // A day off ends it only once the whole day has passed.
  time += DAY;
  expect(await streak()).toBe(3);
  time += DAY;
  expect(await streak()).toBe(0);
  await before.grade(id, 'good');
  expect(await streak()).toBe(1);
});

test('a streak can be longer than one batch of the review log', async () => {
  const transaction = db.redis.multi();
  // 3 reviews on each of the 700 days up to yesterday.
  for (let i = 2099; i >= 0; i--) {
    const day = new Date(time - (Math.floor(i / 3) + 1) * DAY).toISOString().slice(0, 10);
    transaction.xAdd(`${db.prefix}card:reviews`, '*', { cardId: randomUUID(), grade: 'good', day });
  }
  await transaction.exec();
  expect((await before.stats()).streakDays).toBe(700);
});
