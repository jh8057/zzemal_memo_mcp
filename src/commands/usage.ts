import { fail } from '../fail.js';
import { createRedis } from '../redis.js';
import { UsageLog } from '../usage-log.js';

async function main() {
  const [limit = '50', ...rest] = process.argv.slice(2);
  if (!/^[1-9]\d{0,5}$/.test(limit) || rest.length > 0) throw new Error('usage: usage [count]');

  const redis = createRedis(process.env.REDIS_URL ?? 'redis://127.0.0.1:6379');
  await redis.connect();
  for (const { at, client, action, ok, memoId } of await new UsageLog(redis).list(Number(limit))) {
    console.log([at, client, action, ok ? 'ok' : 'failed', memoId ?? ''].join('  ').trimEnd());
  }
  await redis.close();
}

main().catch(fail);
