import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { MemoStore } from '../src/memo-store.js';
import { connectTestRedis } from './helpers.js';

let db: Awaited<ReturnType<typeof connectTestRedis>>;
let store: MemoStore;

beforeEach(async () => {
  db = await connectTestRedis();
  let time = Date.parse('2026-01-01T00:00:00Z');
  store = new MemoStore(db.redis, { prefix: db.prefix, now: () => new Date((time += 1000)) });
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
