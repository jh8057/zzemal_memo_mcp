import { afterEach, beforeEach, expect, test } from 'vitest';
import { checkKeys, verifyKeys } from '../src/key-check.js';
import { connectTestRedis, randomCipher } from './helpers.js';

let db: Awaited<ReturnType<typeof connectTestRedis>>;
beforeEach(async () => {
  db = await connectTestRedis();
});
afterEach(() => db.close());

test('refuses another key with the same version', async () => {
  const cipher = randomCipher();
  await checkKeys(db.redis, cipher, db.prefix);
  await checkKeys(db.redis, cipher, db.prefix);
  await expect(checkKeys(db.redis, randomCipher(), db.prefix)).rejects.toThrow(
    'encryption key version 1 is not the key',
  );
  // The refused key did not take its place.
  await checkKeys(db.redis, cipher, db.prefix);
});

test('accepts a key change, but only with the real previous key', async () => {
  const old = randomCipher();
  await checkKeys(db.redis, old, db.prefix);
  await expect(checkKeys(db.redis, randomCipher(2, randomCipher()), db.prefix)).rejects.toThrow(
    'encryption key version 1',
  );
  const changed = randomCipher(3, old);
  await checkKeys(db.redis, changed, db.prefix);
  await expect(checkKeys(db.redis, randomCipher(3), db.prefix)).rejects.toThrow('version 3');
});

test('verifies keys without remembering them', async () => {
  await verifyKeys(db.redis, randomCipher(), db.prefix);
  expect(await db.keys()).toEqual([]);

  const old = randomCipher();
  await checkKeys(db.redis, old, db.prefix);
  const before = await db.dump();
  await verifyKeys(db.redis, old, db.prefix);
  await verifyKeys(db.redis, randomCipher(2, old), db.prefix);
  await expect(verifyKeys(db.redis, randomCipher(), db.prefix)).rejects.toThrow('version 1 is not');
  await expect(verifyKeys(db.redis, randomCipher(2, randomCipher()), db.prefix)).rejects.toThrow(
    'version 1 is not',
  );
  expect(await db.dump()).toBe(before);
});
