import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, test } from 'vitest';
import type { MemoCipher } from '../src/memo-cipher.js';
import { type Memo, MemoStore } from '../src/memo-store.js';
import { searchWords } from '../src/search-text.js';
import { connectTestRedis, randomCipher } from './helpers.js';

let db: Awaited<ReturnType<typeof connectTestRedis>>;
let cipher: MemoCipher;
let store: MemoStore;

beforeEach(async () => {
  db = await connectTestRedis();
  let time = Date.parse('2026-01-01T00:00:00Z');
  cipher = randomCipher();
  store = new MemoStore(db.redis, cipher, { prefix: db.prefix, now: () => new Date((time += 1000)) });
});

afterEach(() => db.close());

test('reads back exactly what was saved', async () => {
  const content = '  장보기: 우유 🥛\n"따옴표"와 줄바꿈\n';
  const saved = await store.save(content);

  expect(saved.createdAt).toBe('2026-01-01T00:00:01.000Z');
  expect(await store.read(saved.id)).toEqual({ ...saved, content });
});

test('returns null for an unknown memo', async () => {
  expect(await store.read(randomUUID())).toBeNull();
});

test('lists newest first up to the limit', async () => {
  expect((await store.list(10)).memos).toEqual([]);
  const first = await store.save('first');
  const second = await store.save('second');
  const third = await store.save('third');

  expect((await store.list(10)).memos).toEqual([third, second, first]);
  expect((await store.list(2)).memos).toEqual([third, second]);
});

test('delete removes only that memo and leaves no keys outside the trash', async () => {
  const kept = await store.save('keep');
  const removed = await store.save('remove');

  expect(await store.delete(removed.id)).toBe(true);
  expect(await store.delete(removed.id)).toBe(false);
  expect(await store.read(removed.id)).toBeNull();
  expect((await store.list(10)).memos).toEqual([kept]);

  await store.delete(kept.id);
  expect(await db.keysOutsideTrash()).toEqual([]);
});

test('stores only ciphertext and the key version in Redis', async () => {
  const content = 'plaintext-marker 비밀 메모';
  const { id } = await store.save(content, ['tag-marker', '비밀태그']);

  const dump = await db.dump();
  expect(dump).toContain(id);
  expect(dump).not.toContain('plaintext-marker');
  expect(dump).not.toContain('tag-marker');
  expect(dump).not.toContain('비밀');

  const fields = await db.redis.hGetAll(`${db.prefix}memo:${id}`);
  expect(Object.keys(fields).sort()).toEqual([
    'createdAt',
    'data',
    'keyVersion',
    'tagHashes',
    'updatedAt',
  ]);
  expect(fields.keyVersion).toBe('1');
  expect(Buffer.from(fields.data!, 'base64').includes('plaintext-marker')).toBe(false);
});

test('refuses to read memos saved with another key', async () => {
  const { id } = await store.save('secret');
  const wrongKey = new MemoStore(db.redis, randomCipher(1), { prefix: db.prefix });
  const newVersion = new MemoStore(db.redis, randomCipher(2), { prefix: db.prefix });

  await expect(wrongKey.read(id)).rejects.toThrow('could not be decrypted');
  await expect(newVersion.read(id)).rejects.toThrow('needs encryption key version 1');
});

test('finds memos by exact tag, newest first up to the limit', async () => {
  const first = await store.save('first', ['work', 'idea']);
  const second = await store.save('second', ['idea']);
  const third = await store.save('third', ['idea', 'Work']);
  await store.save('untagged');

  expect((await store.list(10, { tag: 'idea' })).memos).toEqual([third, second, first]);
  expect((await store.list(2, { tag: 'idea' })).memos).toEqual([third, second]);
  expect((await store.list(10, { tag: 'work' })).memos).toEqual([first]);
  expect((await store.list(10, { tag: 'wor' })).memos).toEqual([]);
  expect((await store.list(10)).memos).toHaveLength(4);
});

test('treats differently typed forms of one tag as the same tag', async () => {
  const memo = await store.save('memo', ['회의'.normalize('NFD'), ' 회의 ']);

  expect(memo.tags).toEqual(['회의']);
  expect((await store.list(10, { tag: '회의' })).memos).toEqual([memo]);
  expect((await store.list(10, { tag: '회의'.normalize('NFD') })).memos).toEqual([memo]);
});

test('delete also removes the memo from its tags', async () => {
  const kept = await store.save('keep', ['a']);
  const removed = await store.save('remove', ['a', 'b']);

  expect(await store.delete(removed.id)).toBe(true);
  expect((await store.list(10, { tag: 'a' })).memos).toEqual([kept]);
  expect((await store.list(10, { tag: 'b' })).memos).toEqual([]);

  await store.delete(kept.id);
  expect(await db.keysOutsideTrash()).toEqual([]);
});

test('update changes only what is given and keeps the id, creation time and order', async () => {
  const first = await store.save('first', ['a']);
  const second = await store.save('second');

  const edited = { ...first, content: 'edited', updatedAt: '2026-01-01T00:00:03.000Z' };
  expect(await store.update(first.id, first.updatedAt, { content: 'edited' })).toEqual({
    status: 'updated',
    memo: edited,
  });
  expect((await store.list(10)).memos).toEqual([second, edited]);

  const retagged = { ...edited, tags: ['b', '회의'], updatedAt: '2026-01-01T00:00:04.000Z' };
  const tags = ['b', ' 회의 '.normalize('NFD'), 'b'];
  expect(await store.update(first.id, edited.updatedAt, { tags })).toEqual({
    status: 'updated',
    memo: retagged,
  });
  expect(await store.read(first.id)).toEqual(retagged);
});

test('an updated memo is found by its new tags only and can be deleted completely', async () => {
  const memo = await store.save('memo', ['old', 'kept']);
  const result = await store.update(memo.id, memo.updatedAt, { tags: ['kept', 'new'] });
  const updated = await store.read(memo.id);

  expect(result).toEqual({ status: 'updated', memo: updated });
  expect((await store.list(10, { tag: 'old' })).memos).toEqual([]);
  expect((await store.list(10, { tag: 'kept' })).memos).toEqual([updated]);
  expect((await store.list(10, { tag: 'new' })).memos).toEqual([updated]);

  await store.update(memo.id, updated!.updatedAt, { tags: [] });
  expect((await store.list(10, { tag: 'kept' })).memos).toEqual([]);
  expect(await store.delete(memo.id)).toBe(true);
  expect(await db.keysOutsideTrash()).toEqual([]);
});

test('update refuses an outdated updatedAt and unknown memos', async () => {
  const memo = await store.save('memo');
  await store.update(memo.id, memo.updatedAt, { content: 'newer' });

  expect(await store.update(memo.id, memo.updatedAt, { content: 'x' })).toEqual({ status: 'conflict' });
  expect((await store.read(memo.id))?.content).toBe('newer');
  expect(await store.update(randomUUID(), memo.updatedAt, { content: 'x' })).toEqual({
    status: 'not-found',
  });
});

test('only one of several simultaneous updates succeeds, even within one millisecond', async () => {
  const now = () => new Date('2026-01-01T00:00:00Z');
  const frozen = new MemoStore(db.redis, cipher, { prefix: db.prefix, now });
  const { id, updatedAt } = await frozen.save('memo');
  const results = await Promise.all(
    Array.from({ length: 20 }, (_, i) =>
      frozen.update(id, updatedAt, { content: `edit ${i}`, tags: [`tag ${i}`] }),
    ),
  );

  const updated = results.filter((result) => result.status === 'updated');
  expect(updated).toHaveLength(1);
  expect(results.filter(({ status }) => status === 'conflict')).toHaveLength(19);
  expect((await frozen.list(10)).memos).toEqual([updated[0]!.memo]);
  // The memo, the index and one tag set.
  expect(await db.keys()).toHaveLength(3);
});

test('a memo deleted while it is updated stays deleted', async () => {
  const memos = [];
  for (let i = 0; i < 40; i++) memos.push(await store.save(`memo ${i}`, ['a']));
  const [deleted] = await Promise.all([
    Promise.all(memos.map(({ id }) => store.delete(id))),
    Promise.all(memos.map(({ id, updatedAt }) => store.update(id, updatedAt, { tags: ['b'] }))),
  ]);

  expect(deleted.every(Boolean)).toBe(true);
  expect(await db.keysOutsideTrash()).toEqual([]);
});

test('memos from before edits existed can be read and updated', async () => {
  const memo = await store.save('old memo');
  await db.redis.hDel(`${db.prefix}memo:${memo.id}`, 'updatedAt');

  expect(await store.read(memo.id)).toEqual({ ...memo, updatedAt: memo.createdAt });
  const result = await store.update(memo.id, memo.createdAt, { content: 'edited' });
  expect(result.status).toBe('updated');
});

test('search finds memos with every word in the text or tags, newest first', async () => {
  const first = await store.save('Upstash 요금 정리', ['업무']);
  const second = await store.save('업무 회의: upstash 이전'.normalize('NFD'));
  await store.save('요금만 있는 메모');

  expect((await store.search(searchWords('UPSTASH 업무'), 10)).memos).toEqual([second, first]);
  expect((await store.search(searchWords('업무 upstash'), 1)).memos).toEqual([second]);
  expect((await store.search(searchWords('업무'), 10, '업무')).memos).toEqual([first]);
  expect((await store.search(searchWords('이전'), 10, '업무')).memos).toEqual([]);
  expect((await store.search(searchWords('없는말'), 10)).memos).toEqual([]);
});

test('search reaches old memos, stops once it has enough and leaves nothing in Redis', async () => {
  const oldest = await store.save('needle oldest', ['a']);
  for (let i = 0; i < 120; i++) await store.save(`memo ${i}`, ['a']);
  const newest = await store.save('needle newest', ['a']);
  const keys = await db.keys();

  expect((await store.search(['needle'], 10)).memos).toEqual([newest, oldest]);
  expect((await store.search(['needle'], 10, 'a')).memos).toEqual([newest, oldest]);
  expect((await db.keys()).sort()).toEqual(keys.sort());

  // A search that got as far as this memo would report it.
  await db.redis.hSet(`${db.prefix}memo:${oldest.id}`, 'data', 'damaged');
  expect(await store.search(['needle'], 1)).toEqual({
    memos: [newest],
    unreadable: [],
    mayHaveMore: true,
  });
});

test('search tells when it stopped before the end', async () => {
  const mayHaveMore = async (limit: number, tag?: string) =>
    (await store.search(['needle'], limit, tag)).mayHaveMore;
  await store.save('needle 1', ['a']);
  await store.save('needle 2', ['a']);
  await store.save('needle 3');

  // All memos fit in one batch, so the answer is exact.
  expect(await mayHaveMore(2)).toBe(true);
  expect(await mayHaveMore(3)).toBe(false);
  expect(await mayHaveMore(4)).toBe(false);
  expect(await mayHaveMore(1, 'a')).toBe(true);
  expect(await mayHaveMore(2, 'a')).toBe(false);

  // The three matches are now in the last of two batches, behind a full one without any.
  for (let i = 0; i < 50; i++) await store.save(`memo ${i}`);
  expect(await mayHaveMore(2)).toBe(true);
  expect(await mayHaveMore(3)).toBe(false);

  // Found enough in the first batch, and the second one was not looked at.
  await store.save('needle 4');
  expect(await mayHaveMore(1)).toBe(true);
});

/** Every page of a list. `between` runs after each page. */
async function allPages(from: MemoStore, limit: number, tag?: string, between = async () => {}) {
  const found = [];
  let after;
  do {
    const page = await from.list(limit, { tag, after });
    found.push(...page.memos);
    after = page.next;
    await between();
  } while (after);
  return found;
}

test('pages through every memo once, even those saved in the same millisecond', async () => {
  const now = () => new Date('2026-01-01T00:00:00Z');
  const frozen = new MemoStore(db.redis, cipher, { prefix: db.prefix, now });
  const older = await store.save('older', ['a']);
  for (let i = 0; i < 7; i++) await frozen.save(`memo ${i}`, ['a']);
  const { memos } = await store.list(10);

  expect(memos).toHaveLength(8);
  expect(memos[0]).toEqual(older);
  for (const limit of [1, 2, 3, 8]) {
    expect(await allPages(store, limit)).toEqual(memos);
    expect(await allPages(store, limit, 'a')).toEqual(memos);
  }
  expect(await store.list(8)).toEqual({ memos, unreadable: [] });
  expect((await store.list(7)).next).toBeDefined();
});

test('paging neither skips nor repeats memos when others are saved or deleted meanwhile', async () => {
  const memos: Memo[] = [];
  for (let i = 0; i < 9; i++) memos.unshift(await store.save(`memo ${i}`));

  // Each time, a newer memo appears and the last memo that was shown goes away.
  const shown = [2, 5];
  const found = await allPages(store, 3, undefined, async () => {
    await store.save('new');
    const last = shown.shift();
    if (last !== undefined) await store.delete(memos[last]!.id);
  });
  expect(found).toEqual(memos);
});

test('a memo that cannot be decrypted is reported and does not hide the others', async () => {
  const first = await store.save('needle first', ['a']);
  const damaged = await store.save('needle damaged', ['a']);
  const otherKey = new MemoStore(db.redis, randomCipher(2), { prefix: db.prefix });
  const foreign = await otherKey.save('needle foreign');
  const last = await store.save('needle last', ['a']);
  await db.redis.hSet(`${db.prefix}memo:${damaged.id}`, 'data', 'damaged');

  const all = { memos: [last, first], unreadable: expect.arrayContaining([damaged.id, foreign.id]) };
  expect(await store.list(10)).toEqual(all);
  expect(await store.search(['needle'], 10)).toEqual({ ...all, mayHaveMore: false });
  const tagged = { memos: [last, first], unreadable: [damaged.id] };
  expect(await store.list(10, { tag: 'a' })).toEqual(tagged);
  expect(await store.search(['first'], 10, 'a')).toEqual({
    memos: [first],
    unreadable: [damaged.id],
    mayHaveMore: false,
  });
  // Paging goes on past it.
  const page = await store.list(1, { tag: 'a', after: (await store.list(1, { tag: 'a' })).next });
  expect(page).toMatchObject({ memos: [], unreadable: [damaged.id], next: { id: damaged.id } });

  await expect(store.read(damaged.id)).rejects.toThrow('could not be decrypted');
  await expect(store.rotateKeys()).rejects.toThrow('needs encryption key version 2');
});

test('list still fails when Redis does', async () => {
  const { id } = await store.save('memo');
  await db.redis.del(`${db.prefix}memo:${id}`);
  await db.redis.set(`${db.prefix}memo:${id}`, 'not a hash');
  await expect(store.list(10)).rejects.toThrow('WRONGTYPE');
});

test('counts the memos of each tag, the most used first', async () => {
  expect(await store.tags()).toEqual({ tags: [], unreadable: [] });
  // More than one batch.
  for (let i = 0; i < 51; i++) await store.save(`memo ${i}`, ['업무']);
  const removed = await store.save('removed', ['gone', 'b']);
  await store.save('untagged');
  await store.save('two', ['b', ' 업무 '.normalize('NFD')]);
  await store.save('one', ['a']);
  const damaged = await store.save('damaged', ['a']);
  await store.delete(removed.id);
  await db.redis.hSet(`${db.prefix}memo:${damaged.id}`, 'data', 'damaged');

  expect(await store.tags()).toEqual({
    tags: [
      { tag: '업무', memos: 52 },
      { tag: 'a', memos: 1 },
      { tag: 'b', memos: 1 },
    ],
    unreadable: [damaged.id],
  });
});

const DAY = 24 * 60 * 60 * 1000;

test('a deleted memo is only in the trash and comes back unchanged', async () => {
  const kept = await store.save('needle kept', ['a']);
  const memo = await store.save('needle memo', ['a', 'b']);
  await store.delete(memo.id);

  expect(await store.read(memo.id)).toBeNull();
  expect((await store.list(10)).memos).toEqual([kept]);
  expect((await store.search(['needle'], 10)).memos).toEqual([kept]);
  expect((await store.tags()).tags).toEqual([{ tag: 'a', memos: 1 }]);
  expect((await store.update(memo.id, memo.updatedAt, { content: 'x' })).status).toBe('not-found');
  expect(await store.listTrash(10)).toEqual({
    memos: [{ ...memo, deletedAt: '2026-01-01T00:00:03.000Z' }],
    unreadable: [],
  });

  expect(await store.restore(kept.id)).toBe(false);
  expect(await store.restore(memo.id)).toBe(true);
  expect(await store.restore(memo.id)).toBe(false);
  expect((await store.list(10)).memos).toEqual([memo, kept]);
  expect((await store.list(10, { tag: 'b' })).memos).toEqual([memo]);
  expect(await db.redis.ttl(`${db.prefix}memo:${memo.id}`)).toBe(-1);
  expect(await db.redis.hExists(`${db.prefix}memo:${memo.id}`, 'deletedAt')).toBe(0);
  expect(await db.keys()).toEqual(await db.keysOutsideTrash());
});

test('the trash lists the last deleted first, in pages', async () => {
  const memos = [];
  for (const content of ['a', 'b', 'c']) memos.push(await store.save(content));
  for (const i of [1, 2, 0]) await store.delete(memos[i]!.id);

  const first = await store.listTrash(2);
  const second = await store.listTrash(2, first.next);
  expect([...first.memos, ...second.memos].map(({ content }) => content)).toEqual(['a', 'c', 'b']);
  expect(second.next).toBeUndefined();
});

test('Redis removes a deleted memo after 30 days, and the list leaves it out', async () => {
  let time = Date.now();
  const clock = new MemoStore(db.redis, cipher, { prefix: db.prefix, now: () => new Date(time) });
  const old = await clock.save('old');
  await clock.delete(old.id);
  for (const key of [`trash:${old.id}`, 'trash']) {
    const ttl = await db.redis.pTTL(db.prefix + key);
    expect(ttl).toBeGreaterThan(30 * DAY - 60_000);
    expect(ttl).toBeLessThanOrEqual(30 * DAY);
  }

  time += 30 * DAY;
  expect((await clock.listTrash(10)).memos).toEqual([]);
  const recent = await clock.save('recent');
  await clock.delete(recent.id);
  // Deleting also tidies away the ids of expired memos.
  expect(await db.redis.zRange(`${db.prefix}trash`, 0, -1)).toEqual([recent.id]);
});

test('deleting and restoring at the same time never loses or doubles a memo', async () => {
  const memos = [];
  for (let i = 0; i < 30; i++) memos.push(await store.save(`memo ${i}`, ['a']));
  await Promise.all(
    memos.flatMap(({ id }) => [store.delete(id), store.restore(id), store.delete(id), store.restore(id)]),
  );
  const listed = (await store.list(100, { tag: 'a' })).memos;
  const trashed = (await store.listTrash(100)).memos;
  expect([...listed, ...trashed].map(({ id }) => id).sort()).toEqual(memos.map(({ id }) => id).sort());
  expect((await store.list(100)).memos).toHaveLength(listed.length);
});
