import { once } from 'node:events';
import { type AddressInfo, connect, createServer, type Socket } from 'node:net';
import { ErrorReply } from 'redis';
import { expect, onTestFinished, test } from 'vitest';
import { createRedis, reconnectStrategy, redisGuard } from '../src/redis.js';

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
  const proxy = createServer((near) => {
    connections++;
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
  return { redis, drop, silence, stop, connections: () => connections };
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

test('gives up soon while Redis is down', async () => {
  const { redis, stop } = await connectThroughProxy();
  const ready = redisGuard(redis, { quietMs: 0, waitMs: 200 });
  stop();
  await expect(ready()).rejects.toThrow('no connection to Redis');
  await expect(ready()).rejects.toThrow('no connection to Redis');
});
