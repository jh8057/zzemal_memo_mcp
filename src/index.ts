import { createHttpServer } from './http.js';
import { MemoStore } from './memo-store.js';
import { createRedis } from './redis.js';

// Loopback only until API key authentication exists (BACKLOG item 4).
const HOST = '127.0.0.1';

async function main() {
  const port = Number(process.env.PORT ?? 3000);
  const redis = createRedis(process.env.REDIS_URL ?? 'redis://127.0.0.1:6379');
  await redis.connect();

  const server = createHttpServer(new MemoStore(redis));
  server.on('error', fail);
  server.listen(port, HOST, () => console.log(`memo server: http://${HOST}:${port}/mcp`));

  const shutdown = () => {
    server.close(() => void redis.close());
    server.closeIdleConnections();
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

function fail(error: unknown): never {
  // Message only: an "Invalid URL" error object includes the URL and its password.
  console.error(error instanceof Error ? error.message : 'unknown error');
  process.exit(1);
}

main().catch(fail);
