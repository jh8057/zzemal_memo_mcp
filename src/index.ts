import { ApiKeys, parseRateLimit } from './api-keys.js';
import { fail } from './fail.js';
import { createHttpServer } from './http.js';
import { parseEncryptionKey } from './memo-cipher.js';
import { MemoStore } from './memo-store.js';
import { createRedis } from './redis.js';
import { UsageLog } from './usage-log.js';

// Loopback only until the deployment settings exist (BACKLOG item 7).
const HOST = '127.0.0.1';

async function main() {
  const port = Number(process.env.PORT ?? 3000);
  const cipher = parseEncryptionKey(
    process.env.MEMO_ENCRYPTION_KEY,
    process.env.MEMO_PREVIOUS_ENCRYPTION_KEY,
  );
  const requestsPerMinute = parseRateLimit(process.env.RATE_LIMIT_PER_MINUTE);
  const redis = createRedis(process.env.REDIS_URL ?? 'redis://127.0.0.1:6379');
  await redis.connect();

  const server = createHttpServer(
    new MemoStore(redis, cipher),
    new ApiKeys(redis, { requestsPerMinute }),
    new UsageLog(redis),
  );
  server.on('error', fail);
  server.listen(port, HOST, () => console.log(`memo server: http://${HOST}:${port}/mcp`));

  const shutdown = () => {
    server.close(() => void redis.close());
    server.closeIdleConnections();
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

main().catch(fail);
