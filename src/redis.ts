import { createClient, ErrorReply } from 'redis';

const PING_INTERVAL_MS = 10_000;
// Longer than the interval, or an idle connection would be dropped before its next PING.
const SOCKET_TIMEOUT_MS = 15_000;

export function createRedis(url: string) {
  checkRedisUrl(url);
  const client = createClient({
    url,
    // Fail a tool call right away when Redis is down instead of queueing it.
    disableOfflineQueue: true,
    // Finds a connection that died silently, such as while this computer slept. Upstash does not
    // bill PING.
    pingInterval: PING_INTERVAL_MS,
    socket: { socketTimeout: SOCKET_TIMEOUT_MS, reconnectStrategy },
    // A Redis Enterprise feature. Without this, every connection asks for it.
    maintNotifications: 'disabled',
  });
  // Log the message only: the error object can carry the connection URL.
  client.on('error', (error: Error) => console.error(`redis: ${error.message}`));
  return client;
}

export type Redis = ReturnType<typeof createRedis>;

/** Connects to REDIS_URL, or to a Redis on this computer when it is not set. */
export async function connectRedis(): Promise<Redis> {
  const redis = createRedis(process.env.REDIS_URL || 'redis://127.0.0.1:6379');
  await redis.connect();
  return redis;
}

/** Upstash drops connections without TLS with a bare ECONNRESET, so say what is wrong instead. */
function checkRedisUrl(url: string): void {
  const { protocol, hostname } = new URL(url);
  if (protocol !== 'rediss:' && hostname.endsWith('.upstash.io')) {
    throw new Error('REDIS_URL must start with rediss:// for Upstash');
  }
}

/** Keeps trying, also after a socket timeout, where the client's own strategy would give up. */
export function reconnectStrategy(retries: number, cause: Error): number | Error {
  // Trying a wrong password again cannot help.
  if (cause instanceof ErrorReply && cause.message.startsWith('WRONGPASS')) return cause;
  return Math.min(2 ** retries * 50, 2000) + Math.floor(Math.random() * 200);
}
