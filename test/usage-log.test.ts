import { afterEach, beforeEach, expect, test } from 'vitest';
import { UsageLog } from '../src/usage-log.js';
import { connectTestRedis } from './helpers.js';

let db: Awaited<ReturnType<typeof connectTestRedis>>;

beforeEach(async () => {
  db = await connectTestRedis();
});

afterEach(() => db.close());

test('lists newest first with the time, and keeps only the newest entries', async () => {
  const usage = new UsageLog(db.redis, { prefix: db.prefix, maxEntries: 3 });
  expect(await usage.list(10)).toEqual([]);
  const start = Date.now();
  for (const client of ['a', 'b', 'c', 'd']) {
    await usage.record({ client, action: 'memo_list', ok: true });
  }

  const entries = await usage.list(10);
  expect(entries.map(({ client }) => client)).toEqual(['d', 'c', 'b']);
  expect(Math.abs(Date.parse(entries[0]!.at) - start)).toBeLessThan(60_000);
  expect((await usage.list(1)).map(({ client }) => client)).toEqual(['d']);
});
