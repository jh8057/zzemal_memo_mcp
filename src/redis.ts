import { createClient } from 'redis';

export function createRedis(url: string) {
  const client = createClient({
    url,
    // Fail a tool call right away when Redis is down instead of queueing it.
    disableOfflineQueue: true,
  });
  // Log the message only: the error object can carry the connection URL.
  client.on('error', (error: Error) => console.error(`redis: ${error.message}`));
  return client;
}

export type Redis = ReturnType<typeof createRedis>;
