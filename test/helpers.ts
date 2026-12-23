import { randomUUID } from 'node:crypto';
import { createRedis, type Redis } from '../src/redis.js';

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

  const close = async () => {
    const leftover = await keys();
    if (leftover.length > 0) await redis.del(leftover);
    await redis.close();
  };

  return { redis, prefix, keys, close };
}
