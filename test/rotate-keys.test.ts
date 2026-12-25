import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { MemoCipher } from '../src/memo-cipher.js';
import { MemoStore } from '../src/memo-store.js';
import { connectTestRedis } from './helpers.js';

let db: Awaited<ReturnType<typeof connectTestRedis>>;
/** The same notebook seen by a server before, during and after the rotation. */
let before: MemoStore;
let during: MemoStore;
let after: MemoStore;

beforeEach(async () => {
  db = await connectTestRedis();
  let time = Date.parse('2026-01-01T00:00:00Z');
  const options = { prefix: db.prefix, now: () => new Date((time += 1000)) };
  const oldCipher = new MemoCipher(1, randomBytes(32));
  const newKey = randomBytes(32);
  before = new MemoStore(db.redis, oldCipher, options);
  during = new MemoStore(db.redis, new MemoCipher(2, newKey, oldCipher), options);
  after = new MemoStore(db.redis, new MemoCipher(2, newKey), options);
});

afterEach(() => db.close());

async function records(store: MemoStore) {
  const found = [];
  for await (const record of store.exportRecords()) found.push(record);
  return found;
}

test('moves every memo and tag to the new key', async () => {
  const memos = [];
  // More than one export batch.
  for (let i = 0; i < 101; i++) memos.unshift(await before.save(`memo ${i}`, ['all', `${i % 2}`]));
  const untagged = await before.save('untagged');
  const oldKeys = await db.keys();

  expect(await during.rotateKeys()).toEqual({ rotated: 102, skipped: 0 });
  expect((await after.list(200)).memos).toEqual([untagged, ...memos]);
  expect((await after.list(200, { tag: 'all' })).memos).toEqual(memos);
  expect((await after.list(200, { tag: '1' })).memos).toEqual(memos.filter(({ tags }) => tags.includes('1')));
  await expect(before.read(untagged.id)).rejects.toThrow('needs encryption key version 2');

  // The sets of the three old tag hashes are gone.
  const newKeys = await db.keys();
  expect(newKeys).toHaveLength(oldKeys.length);
  expect(oldKeys.filter((key) => !newKeys.includes(key))).toHaveLength(3);
  expect(await during.rotateKeys()).toEqual({ rotated: 0, skipped: 102 });
});

test('the server finds, saves and deletes memos of both keys during a rotation', async () => {
  const old1 = await before.save('old 1', ['work']);
  const new1 = await during.save('new 1', ['work']);
  const old2 = await before.save('old 2', ['work']);
  const new2 = await during.save('new 2', ['work']);

  expect((await during.list(10)).memos).toEqual([new2, old2, new1, old1]);
  expect((await during.list(10, { tag: 'work' })).memos).toEqual([new2, old2, new1, old1]);
  expect((await during.list(2, { tag: 'work' })).memos).toEqual([new2, old2]);
  expect((await during.search(['old'], 10, 'work')).memos).toEqual([old2, old1]);
  expect(await during.delete(old2.id)).toBe(true);
  expect(await during.rotateKeys()).toEqual({ rotated: 2, skipped: 2 });
  expect((await after.list(10, { tag: 'work' })).memos).toEqual([new2, new1, old1]);
});

test('a memo deleted while keys rotate stays deleted and leaves nothing outside the trash', async () => {
  const ids = [];
  for (let i = 0; i < 60; i++) ids.push((await before.save(`memo ${i}`, ['a', 'b'])).id);

  const [, deleted] = await Promise.all([
    during.rotateKeys(),
    Promise.all(ids.map((id) => during.delete(id))),
  ]);
  expect(deleted.every(Boolean)).toBe(true);
  expect(await db.keysOutsideTrash()).toEqual([]);
});

test('two rotations at the same time do not harm each other', async () => {
  for (let i = 0; i < 30; i++) await before.save(`memo ${i}`, ['a']);
  const results = await Promise.all([during.rotateKeys(), during.rotateKeys()]);

  expect(results[0]!.rotated + results[1]!.rotated).toBe(30);
  expect((await after.list(100, { tag: 'a' })).memos).toHaveLength(30);
});

test('stops at a damaged memo without losing it, and continues when run again', async () => {
  const first = await before.save('first');
  const damaged = await before.save('damaged');
  const last = await before.save('last');
  const key = `${db.prefix}memo:${damaged.id}`;
  const data = (await db.redis.hGet(key, 'data'))!;
  await db.redis.hSet(key, 'data', randomBytes(64).toString('base64'));

  await expect(during.rotateKeys()).rejects.toThrow(`${damaged.id} could not be decrypted`);
  await db.redis.hSet(key, 'data', data);
  expect(await during.rotateKeys()).toEqual({ rotated: 2, skipped: 1 });
  expect((await after.list(10)).memos).toEqual([last, damaged, first]);
});

test('restores a backup made with the previous key under the current key', async () => {
  const memo = await before.save('memo', ['work']);
  const backup = await records(before);
  await db.redis.del(await db.keys());

  await expect(after.importRecords(backup)).rejects.toThrow('needs encryption key version 1');
  expect(await during.importRecords(backup)).toEqual({ restored: 1, skipped: 0 });
  expect((await after.list(10, { tag: 'work' })).memos).toEqual([memo]);
});

test('memos updated while keys rotate keep the edit and end up under the new key', async () => {
  const memos = [];
  for (let i = 0; i < 60; i++) memos.push(await before.save(`memo ${i}`, ['old']));

  const [, results] = await Promise.all([
    during.rotateKeys(),
    Promise.all(
      memos.map(({ id, updatedAt }) =>
        during.update(id, updatedAt, { content: `edited ${id}`, tags: ['new'] }),
      ),
    ),
  ]);
  expect(results.every(({ status }) => status === 'updated')).toBe(true);
  await during.rotateKeys();

  const { memos: found } = await after.list(100, { tag: 'new' });
  expect(found).toHaveLength(60);
  expect(found.every(({ id, content }) => content === `edited ${id}`)).toBe(true);
  expect((await after.list(100, { tag: 'old' })).memos).toEqual([]);
  // 60 memos, the index and one tag set.
  expect(await db.keys()).toHaveLength(62);
});

test('key rotation keeps the time of the last edit', async () => {
  const { id, updatedAt } = await before.save('memo');
  await before.update(id, updatedAt, { content: 'edited' });
  const edited = await before.read(id);

  await during.rotateKeys();
  expect(await after.read(id)).toEqual(edited);
});

test('paging through a tag finds memos of both keys once while keys rotate', async () => {
  const memos = [];
  for (let i = 0; i < 12; i++) memos.unshift(await (i % 2 ? before : during).save(`memo ${i}`, ['a']));

  const first = await during.list(5, { tag: 'a' });
  await during.rotateKeys();
  const second = await during.list(5, { tag: 'a', after: first.next });
  const third = await during.list(5, { tag: 'a', after: second.next });
  expect([...first.memos, ...second.memos, ...third.memos]).toEqual(memos);
  expect(third.next).toBeUndefined();
});

test('rotates the trash too, without changing how long it is kept', async () => {
  const memo = await before.save('memo', ['a']);
  await before.delete(memo.id);
  const key = `${db.prefix}trash:${memo.id}`;
  await db.redis.pExpire(key, 5_000_000);

  expect(await during.rotateKeys()).toEqual({ rotated: 1, skipped: 0 });
  const ttl = await db.redis.pTTL(key);
  expect(ttl).toBeGreaterThan(4_900_000);
  expect(ttl).toBeLessThanOrEqual(5_000_000);
  expect((await after.list(10, { tag: 'a' })).memos).toEqual([]);
  expect((await after.listTrash(10)).memos).toMatchObject([{ content: 'memo' }]);
  expect(await after.restore(memo.id)).toBe(true);
  expect((await after.list(10, { tag: 'a' })).memos).toEqual([memo]);
});
