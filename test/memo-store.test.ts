import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, test } from 'vitest';
import type { MemoCipher } from '../src/memo-cipher.js';
import { MemoStore } from '../src/memo-store.js';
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
  expect(await store.list(10)).toEqual([]);
  const first = await store.save('first');
  const second = await store.save('second');
  const third = await store.save('third');

  expect(await store.list(10)).toEqual([third, second, first]);
  expect(await store.list(2)).toEqual([third, second]);
});

test('delete removes only that memo and leaves no keys behind', async () => {
  const kept = await store.save('keep');
  const removed = await store.save('remove');

  expect(await store.delete(removed.id)).toBe(true);
  expect(await store.delete(removed.id)).toBe(false);
  expect(await store.read(removed.id)).toBeNull();
  expect(await store.list(10)).toEqual([kept]);

  await store.delete(kept.id);
  expect(await db.keys()).toEqual([]);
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
  expect(Object.keys(fields).sort()).toEqual(['createdAt', 'data', 'keyVersion', 'tagHashes']);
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

  expect(await store.list(10, 'idea')).toEqual([third, second, first]);
  expect(await store.list(2, 'idea')).toEqual([third, second]);
  expect(await store.list(10, 'work')).toEqual([first]);
  expect(await store.list(10, 'wor')).toEqual([]);
  expect(await store.list(10)).toHaveLength(4);
});

test('treats differently typed forms of one tag as the same tag', async () => {
  const memo = await store.save('memo', ['회의'.normalize('NFD'), ' 회의 ']);

  expect(memo.tags).toEqual(['회의']);
  expect(await store.list(10, '회의')).toEqual([memo]);
  expect(await store.list(10, '회의'.normalize('NFD'))).toEqual([memo]);
});

test('delete also removes the memo from its tags', async () => {
  const kept = await store.save('keep', ['a']);
  const removed = await store.save('remove', ['a', 'b']);

  expect(await store.delete(removed.id)).toBe(true);
  expect(await store.list(10, 'a')).toEqual([kept]);
  expect(await store.list(10, 'b')).toEqual([]);

  await store.delete(kept.id);
  expect(await db.keys()).toEqual([]);
});
