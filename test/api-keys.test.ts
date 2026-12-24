import { afterEach, beforeEach, expect, test } from 'vitest';
import { ApiKeys, parseRateLimit } from '../src/api-keys.js';
import { connectTestRedis } from './helpers.js';

let db: Awaited<ReturnType<typeof connectTestRedis>>;
let time: number;
let apiKeys: ApiKeys;

beforeEach(async () => {
  db = await connectTestRedis();
  time = Date.parse('2026-01-01T00:00:45Z');
  apiKeys = new ApiKeys(db.redis, {
    prefix: db.prefix,
    requestsPerMinute: 2,
    now: () => new Date(time),
  });
});

afterEach(() => db.close());

test('accepts only created keys and stores only their hash', async () => {
  const apiKey = await apiKeys.create('claude');

  expect(await apiKeys.check(apiKey)).toEqual({ status: 'allowed', name: 'claude' });
  expect(await apiKeys.check(`${apiKey}x`)).toEqual({ status: 'unknown-key' });
  expect(await db.dump()).not.toContain(apiKey);
  expect(await db.dump()).not.toContain(apiKey.slice('memo_'.length));
});

test('lists keys and revokes only the named one', async () => {
  const claude = await apiKeys.create('claude');
  time += 1000;
  const gemini = await apiKeys.create('gemini');
  expect(await apiKeys.list()).toEqual([
    { name: 'claude', createdAt: '2026-01-01T00:00:45.000Z' },
    { name: 'gemini', createdAt: '2026-01-01T00:00:46.000Z' },
  ]);

  expect(await apiKeys.revoke('claude')).toBe(true);
  expect(await apiKeys.revoke('claude')).toBe(false);
  expect(await apiKeys.check(claude)).toEqual({ status: 'unknown-key' });
  expect(await apiKeys.check(gemini)).toEqual({ status: 'allowed', name: 'gemini' });
});

test('rejects duplicate and malformed names', async () => {
  await apiKeys.create('claude');
  await expect(apiKeys.create('claude')).rejects.toThrow('already exists');
  for (const name of ['', 'a b', '가', 'a'.repeat(51)]) {
    await expect(apiKeys.create(name)).rejects.toThrow('name must be');
  }
  expect(await apiKeys.list()).toHaveLength(1);
});

test('limits each key separately and starts over the next minute', async () => {
  const busy = await apiKeys.create('busy');
  const quiet = await apiKeys.create('quiet');
  await apiKeys.check(busy);
  expect(await apiKeys.check(busy)).toEqual({ status: 'allowed', name: 'busy' });
  expect(await apiKeys.check(busy)).toEqual({ status: 'rate-limited', retryAfterSeconds: 15 });
  expect(await apiKeys.check(quiet)).toEqual({ status: 'allowed', name: 'quiet' });

  time += 15_000;
  expect(await apiKeys.check(busy)).toEqual({ status: 'allowed', name: 'busy' });

  const counters = (await db.keys()).filter((key) => key.includes(':rate:'));
  expect(counters).toHaveLength(3);
  for (const key of counters) expect(await db.redis.ttl(key)).toBeGreaterThan(0);
});

test('parses the rate limit setting', () => {
  expect(parseRateLimit(undefined)).toBeUndefined();
  expect(parseRateLimit('30')).toBe(30);
  for (const value of ['0', '-1', '1.5', 'many']) {
    expect(() => parseRateLimit(value)).toThrow('RATE_LIMIT_PER_MINUTE');
  }
});
