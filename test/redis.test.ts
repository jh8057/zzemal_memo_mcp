import { once } from 'node:events';
import { type AddressInfo, connect, createServer, type Socket } from 'node:net';
import { ErrorReply } from 'redis';
import { expect, onTestFinished, test, vi } from 'vitest';
import { connectRedis, createRedis, reconnectStrategy, redisGuard } from '../src/redis.js';

test('asks for TLS with an Upstash address, and does not show the password', () => {
  expect(() => createRedis('redis://default:secret@example.upstash.io:6379')).toThrow(
    /^REDIS_URL must start with rediss:\/\/ for Upstash$/,
  );
  expect(() => createRedis('rediss://default:secret@example.upstash.io:6379')).not.toThrow();
  expect(() => createRedis('redis://127.0.0.1:6379')).not.toThrow();
});

test('reconnects after any failure except a wrong password', () => {
  expect(reconnectStrategy(0, new Error('Socket timeout'))).toBeLessThan(300);
  expect(reconnectStrategy(50, new ErrorReply('LOADING'))).toBeLessThanOrEqual(2200);
  const wrongPassword = new ErrorReply('WRONGPASS invalid password');
  expect(reconnectStrategy(0, wrongPassword)).toBe(wrongPassword);
});

/** A client whose connection runs through a proxy that can break it. */
async function connectThroughProxy() {
  const target = new URL(process.env.REDIS_URL ?? 'redis://127.0.0.1:6379');
  const pairs: [Socket, Socket][] = [];
  let connections = 0;
  let refusing = 0;
  const proxy = createServer((near) => {
    connections++;
    if (refusing > 0) {
      refusing--;
      near.destroy();
      return;
    }
    const far = connect(Number(target.port || 6379), target.hostname);
    for (const socket of [near, far]) socket.on('error', () => {});
    near.pipe(far).pipe(near);
    pairs.push([near, far]);
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  const url = new URL(target);
  url.hostname = '127.0.0.1';
  url.port = String((proxy.address() as AddressInfo).port);
  const redis = createRedis(url.href);
  await redis.connect();

  const drop = () => pairs.splice(0).forEach((pair) => pair.forEach((socket) => socket.destroy()));
  const stop = () => {
    proxy.close();
    drop();
  };
  /** Open connections stay open, but nothing gets through. New ones work. */
  const silence = () =>
    pairs.forEach(([near, far]) => {
      near.unpipe(far);
      far.unpipe(near);
      near.resume();
    });
  onTestFinished(() => {
    redis.destroy();
    stop();
  });
  const refuse = (attempts: number) => (refusing = attempts);
  return { redis, refuse, drop, silence, stop, connections: () => connections };
}

test('uses a connection that died while the process was paused only after connecting again', async () => {
  const { redis, drop, silence, connections } = await connectThroughProxy();
  const ready = redisGuard(redis, { quietMs: 0, waitMs: 1_000 });
  await ready();
  expect(connections()).toBe(1);

  silence();
  await Promise.all([ready(), ready(), ready()]);
  expect(await redis.ping()).toBe('PONG');
  expect(connections()).toBe(2);

  drop();
  await ready();
  expect(await redis.ping()).toBe('PONG');
  expect(connections()).toBe(3);
});

test('keeps waiting when the first attempts to connect again fail', async () => {
  const { redis, refuse, drop, connections } = await connectThroughProxy();
  const ready = redisGuard(redis, { quietMs: 0, waitMs: 3_000 });
  refuse(2);
  const lost = once(redis, 'reconnecting');
  drop();
  await lost.catch(() => {});
  await ready();
  expect(await redis.ping()).toBe('PONG');
  expect(connections()).toBe(4);
});

test('a command says what is wrong instead of trying forever', async () => {
  vi.stubEnv('REDIS_URL', 'redis://default:secret@127.0.0.1:1');
  onTestFinished(() => void vi.unstubAllEnvs());
  const error = await connectRedis({ giveUpMs: 200 }).catch((error: Error) => error);
  expect(String(error)).toBe(
    'Error: could not connect to Redis at 127.0.0.1:1: check REDIS_URL',
  );
});

test('gives up soon while Redis is down', async () => {
  const { redis, stop } = await connectThroughProxy();
  const ready = redisGuard(redis, { quietMs: 0, waitMs: 200 });
  stop();
  await expect(ready()).rejects.toThrow('no connection to Redis');
  await expect(ready()).rejects.toThrow('no connection to Redis');
});
