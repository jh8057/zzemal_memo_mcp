import { randomBytes, randomUUID } from 'node:crypto';
import { MemoCipher } from '../src/memo-cipher.js';
import { createRedis, type Redis } from '../src/redis.js';

/** A cipher with a random key, so no key is ever written in the tests. */
export function randomCipher(keyVersion = 1, previous?: MemoCipher) {
  return new MemoCipher(keyVersion, randomBytes(32), previous);
}

/** Connects to a real Redis. Each call gets its own key prefix, and close() removes only those keys. */
export async function connectTestRedis() {
  const redis: Redis = createRedis(process.env.REDIS_URL ?? 'redis://127.0.0.1:6379');
  await redis.connect();
  const prefix = `test:${randomUUID()}:`;

  const keys = async () => {
    const found: string[] = [];
    for await (const batch of redis.scanIterator({ MATCH: `${prefix}*` })) found.push(...batch);
    return found;
  };

  /** Without the trash, to check that a deleted memo leaves nothing else behind. */
  const keysOutsideTrash = async () =>
    (await keys()).filter((key) => !key.startsWith(`${prefix}trash`));

  /** Every key name and value as readable text, to check what Redis can see. */
  const dump = async () => {
    const lines: string[] = [];
    for (const key of await keys()) {
      const type = await redis.type(key);
      if (type === 'hash') lines.push(key, JSON.stringify(await redis.hGetAll(key)));
      else if (type === 'zset') lines.push(key, JSON.stringify(await redis.zRange(key, 0, -1)));
      else if (type === 'stream') lines.push(key, JSON.stringify(await redis.xRange(key, '-', '+')));
      else if (type === 'string') lines.push(key, (await redis.get(key)) ?? '');
      else throw new Error(`dump() does not know Redis type ${type}`);
    }
    return lines.join('\n');
  };

  const close = async () => {
    const leftover = await keys();
    if (leftover.length > 0) await redis.del(leftover);
    await redis.close();
  };

  return { redis, prefix, keys, keysOutsideTrash, dump, close };
}
