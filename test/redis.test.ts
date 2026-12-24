import { ErrorReply } from 'redis';
import { expect, test } from 'vitest';
import { createRedis, reconnectStrategy } from '../src/redis.js';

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
