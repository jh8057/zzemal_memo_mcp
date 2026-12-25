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

/**
 * Connects to REDIS_URL, or to a Redis on this computer when it is not set. Keeps trying until
 * giveUpMs. The server passes Infinity: Redis may still be starting.
 */
export async function connectRedis({ giveUpMs = 10_000 } = {}): Promise<Redis> {
  const url = process.env.REDIS_URL || 'redis://127.0.0.1:6379';
  const redis = createRedis(url);
  const connected = redis.connect();
  if (giveUpMs === Infinity) await connected;
  else if (!(await settles(connected, giveUpMs))) {
    // Still pending after a timeout. Otherwise this throws the real reason, such as WRONGPASS.
    if (!redis.isOpen) await connected;
    redis.destroy();
    // The host only: the URL has the password.
    const hint = process.env.REDIS_URL ? 'check REDIS_URL' : 'REDIS_URL is not set';
    throw new Error(`could not connect to Redis at ${new URL(url).host}: ${hint}`);
  }
  return redis;
}

/**
 * Returns a check to run before using Redis. A host may pause this process between requests, so the
 * connection can be dead without the client knowing, and the first command would fail. After a quiet
 * time this sends a PING, and waits for a new connection when there is no answer. Each step takes at
 * most waitMs, so requests still fail soon while Redis is down.
 */
export function redisGuard(redis: Redis, { quietMs = PING_INTERVAL_MS, waitMs = 3_000 } = {}) {
  let lastAnswer = Date.now();
  let checking: Promise<void> | undefined;

  async function check() {
    if (redis.isReady && !(await settles(redis.ping(), waitMs)) && redis.isReady) {
      // Nobody answers on a connection that looks open. Only then: a client that already lost its
      // connection is connecting again by itself, and must not do so twice.
      redis.destroy();
      redis.connect().catch((error: Error) => console.error(`redis: ${error.message}`));
    }
    if (!redis.isReady && !(await settles(nextReady(redis), waitMs))) {
      throw new Error('no connection to Redis');
    }
    lastAnswer = Date.now();
  }

  return async (): Promise<void> => {
    if (redis.isReady && Date.now() - lastAnswer < quietMs) return;
    // Requests that arrive together share one check.
    checking ??= check().finally(() => (checking = undefined));
    await checking;
  };
}

/** Not events.once: that fails on the first error, and every failed attempt to connect is one. */
function nextReady(redis: Redis): Promise<void> {
  return new Promise((resolve) => redis.once('ready', resolve));
}

/** False when the promise fails or takes too long. */
async function settles(promise: Promise<unknown>, waitMs: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<false>((resolve) => {
    timer = setTimeout(resolve, waitMs, false);
  });
  const done = promise.then(
    () => true,
    () => false,
  );
  return Promise.race([done, timeout]).finally(() => clearTimeout(timer));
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
