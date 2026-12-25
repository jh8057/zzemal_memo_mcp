import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { MemoCipher } from '../src/memo-cipher.js';
import { MemoStore } from '../src/memo-store.js';
import { PromptStore } from '../src/prompt-store.js';
import { connectTestRedis } from './helpers.js';

let db: Awaited<ReturnType<typeof connectTestRedis>>;
let memos: MemoStore;
/** The same prompts seen by a server before, during and after a key rotation. */
let before: PromptStore;
let during: PromptStore;
let after: PromptStore;
let oldCipher: MemoCipher;

beforeEach(async () => {
  db = await connectTestRedis();
  let time = Date.parse('2026-01-01T00:00:00Z');
  const options = { prefix: db.prefix, now: () => new Date((time += 1000)) };
  oldCipher = new MemoCipher(1, randomBytes(32));
  const newKey = randomBytes(32);
  memos = new MemoStore(db.redis, oldCipher, options);
  before = new PromptStore(db.redis, oldCipher, options);
  during = new PromptStore(db.redis, new MemoCipher(2, newKey, oldCipher), options);
  after = new PromptStore(db.redis, new MemoCipher(2, newKey), options);
});

afterEach(() => db.close());

test('finds a name only when it matches exactly, however its Korean is composed', async () => {
  const prompt = await before.save(' 이력서 다듬기'.normalize('NFD'), 'text');
  expect(prompt?.name).toBe('이력서 다듬기'.normalize('NFC'));
  expect(await before.get('이력서 다듬기')).toEqual(prompt);
  expect(await before.get('이력서 다듬기 '.normalize('NFD'))).toEqual(prompt);
  expect(await before.get('이력서')).toBeNull();
});

test('replaces a prompt only when asked to, and lists the last change first', async () => {
  await before.save('a', 'first');
  const b = await before.save('b', 'text');
  expect(await before.save('a', 'second')).toBeNull();
  expect((await before.get('a'))?.content).toBe('first');

  const a = await before.save('a', 'second', true);
  expect(await before.list()).toEqual([a, b]);
  expect(await before.delete('a')).toBe(true);
  expect(await before.delete('a')).toBe(false);
  expect(await before.list()).toEqual([b]);
});

test('only one of several saves at the same time gets the name', async () => {
  const saved = await Promise.all(Array.from({ length: 10 }, (_, i) => before.save('a', `${i}`)));
  const winners = saved.filter((prompt) => prompt !== null);
  expect(winners).toHaveLength(1);
  expect(await before.get('a')).toEqual(winners[0]);
});

test('Redis sees neither names nor text, nor that a tag has the same text as a name', async () => {
  await before.save('name-marker 비밀', 'text-marker 본문');
  const dump = await db.dump();
  for (const secret of ['marker', '비밀', '본문']) expect(dump).not.toContain(secret);
  expect(oldCipher.promptNameHashes('work')).not.toContain(oldCipher.hashTag('work'));
});

test('a memo cannot pass as a prompt, a prompt as a memo, or a prompt as another one', async () => {
  const memo = await memos.save('memo');
  await before.save('a', 'text');
  await before.save('b', 'text');
  const memoKey = `${db.prefix}memo:${memo.id}`;
  const promptsKey = `${db.prefix}prompts`;
  const memoData = (await db.redis.hGet(memoKey, 'data'))!;
  const hashes = ['a', 'b'].map((name) => oldCipher.promptNameHashes(name)[0]!);
  const [a] = await db.redis.hmGet(promptsKey, hashes);

  await db.redis.hSet(promptsKey, hashes[1]!, a!);
  await expect(before.get('b')).rejects.toThrow('could not be decrypted');
  const { data: promptData, ...rest } = JSON.parse(a!);
  await db.redis.hSet(promptsKey, hashes[1]!, JSON.stringify({ ...rest, data: memoData }));
  await expect(before.get('b')).rejects.toThrow('could not be decrypted');
  await db.redis.hSet(memoKey, 'data', promptData);
  await expect(memos.read(memo.id)).rejects.toThrow('could not be decrypted');
});

test('moves every prompt to the new key and still finds it by name', async () => {
  const a = await before.save('a', 'text a');
  const b = await before.save('b', 'text b');
  expect(await during.rotateKeys()).toEqual({ rotated: 2, skipped: 0 });
  expect(await after.get('a')).toEqual(a);
  expect(await after.list()).toEqual([b, a]);
  expect(await during.rotateKeys()).toEqual({ rotated: 0, skipped: 2 });
});

test('during a rotation a name stays unique under both keys', async () => {
  const old = await before.save('a', 'old');
  await before.save('gone', 'old');
  expect(await during.get('a')).toEqual(old);
  expect(await during.save('a', 'new')).toBeNull();
  const replaced = await during.save('a', 'new', true);
  expect(await during.delete('gone')).toBe(true);
  expect(await during.list()).toEqual([replaced]);
  expect(await during.rotateKeys()).toEqual({ rotated: 0, skipped: 1 });
});

test('a rotation never undoes a change or a delete made at the same time', async () => {
  const names = Array.from({ length: 60 }, (_, i) => `prompt ${i}`);
  await Promise.all(names.map((name) => before.save(name, 'old')));
  await Promise.all([
    during.rotateKeys(),
    ...names.map((name, i) => (i % 2 ? during.delete(name) : during.save(name, 'new', true))),
  ]);
  const left = await after.list();
  expect(left).toHaveLength(30);
  expect(left.every(({ content }) => content === 'new')).toBe(true);
});

test('restores a backup made with the previous key under the current key', async () => {
  const prompt = await before.save('a', 'text');
  const records = await before.exportRecords();
  await db.redis.del(await db.keys());
  await expect(after.importRecords(records)).rejects.toThrow('needs encryption key version 1');
  expect(await during.importRecords(records)).toEqual({ restored: 1, skipped: 0 });
  expect(await after.get('a')).toEqual(prompt);
});
