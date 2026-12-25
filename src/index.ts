import { ApiKeys, parseRateLimit } from './api-keys.js';
import { CardStore } from './card-store.js';
import { fail } from './fail.js';
import { createHttpServer, parsePublicHost } from './http.js';
import { parseEncryptionKey } from './memo-cipher.js';
import { MemoStore } from './memo-store.js';
import { OAuthStore } from './oauth-store.js';
import { PromptStore } from './prompt-store.js';
import { connectRedis } from './redis.js';
import { UsageLog } from './usage-log.js';

async function main() {
  // Loopback unless the host asks otherwise. The Dockerfile does.
  const host = process.env.HOST || '127.0.0.1';
  const port = Number(process.env.PORT ?? 3000);
  // Render sets its variable by itself.
  const publicHost = parsePublicHost(process.env.PUBLIC_HOST || process.env.RENDER_EXTERNAL_HOSTNAME);
  const cipher = parseEncryptionKey(
    process.env.MEMO_ENCRYPTION_KEY,
    process.env.MEMO_PREVIOUS_ENCRYPTION_KEY,
  );
  const requestsPerMinute = parseRateLimit(process.env.RATE_LIMIT_PER_MINUTE);
  const redis = await connectRedis();

  const server = createHttpServer({
    store: new MemoStore(redis, cipher),
    prompts: new PromptStore(redis, cipher),
    cards: new CardStore(redis, cipher),
    apiKeys: new ApiKeys(redis, { requestsPerMinute }),
    oauth: new OAuthStore(redis),
    usage: new UsageLog(redis),
    publicHost,
  });
  server.on('error', fail);
  server.listen(port, host, () => console.log(`memo server: http://${host}:${port}/mcp`));

  const shutdown = () => {
    server.close(() => void redis.close());
    server.closeIdleConnections();
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

main().catch(fail);
