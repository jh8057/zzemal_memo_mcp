import type { MemoCipher } from './memo-cipher.js';
import type { Redis } from './redis.js';

/**
 * Remembers which encryption key each key version stands for, and refuses any other key with the same
 * version. Without this, a server with a newly made key would save memos next to the old ones, and no
 * single key could read them all.
 *
 * Redis layout:
 *   {prefix}keycheck  hash  key version = fingerprint of the key. Reveals nothing about the key
 */
export async function checkKeys(redis: Redis, cipher: MemoCipher, prefix = ''): Promise<void> {
  for (const { keyVersion, fingerprint } of cipher.fingerprints()) {
    if ((await redis.hSetNX(hashName(prefix), String(keyVersion), fingerprint)) === 1) continue;
    const known = await redis.hGet(hashName(prefix), String(keyVersion));
    if (known !== fingerprint) throw wrongKey(keyVersion);
  }
}

/** Refuses the same keys as checkKeys, but remembers nothing: for a check before a deploy. */
export async function verifyKeys(redis: Redis, cipher: MemoCipher, prefix = ''): Promise<void> {
  for (const { keyVersion, fingerprint } of cipher.fingerprints()) {
    const known = await redis.hGet(hashName(prefix), String(keyVersion));
    if (known !== null && known !== fingerprint) throw wrongKey(keyVersion);
  }
}

function hashName(prefix: string): string {
  return `${prefix}keycheck`;
}

function wrongKey(keyVersion: number): Error {
  return new Error(
    `encryption key version ${keyVersion} is not the key this Redis was used with before: put the original key back, or follow the key change steps in README.md`,
  );
}
