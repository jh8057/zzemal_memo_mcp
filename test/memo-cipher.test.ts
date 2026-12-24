import { createHash, randomBytes } from 'node:crypto';
import { expect, test } from 'vitest';
import { parseEncryptionKey } from '../src/memo-cipher.js';
import { randomCipher } from './helpers.js';

test('decrypts what it encrypted and never repeats a ciphertext', () => {
  const cipher = randomCipher(3);
  const first = cipher.encrypt('id', '메모 🥛');
  const second = cipher.encrypt('id', '메모 🥛');

  expect(first.keyVersion).toBe(3);
  expect(first.data).not.toBe(second.data);
  expect(cipher.decrypt('id', first)).toBe('메모 🥛');
});

test('rejects changed, truncated or moved ciphertext', () => {
  const cipher = randomCipher();
  const encrypted = cipher.encrypt('id', 'memo');
  const bytes = Buffer.from(encrypted.data, 'base64');

  for (let i = 0; i < bytes.length; i++) {
    const changed = Buffer.from(bytes);
    changed[i]! ^= 1;
    const data = changed.toString('base64');
    expect(() => cipher.decrypt('id', { ...encrypted, data })).toThrow('could not be decrypted');
  }
  for (const length of [0, 12, 20, bytes.length - 1]) {
    const data = bytes.subarray(0, length).toString('base64');
    expect(() => cipher.decrypt('id', { ...encrypted, data })).toThrow('could not be decrypted');
  }
  expect(() => cipher.decrypt('other-id', encrypted)).toThrow('could not be decrypted');
});

test('reads the key and its version from the environment value', () => {
  const key = randomBytes(32).toString('base64');
  const encrypted = parseEncryptionKey(`2:${key}`).encrypt('id', 'memo');

  expect(encrypted.keyVersion).toBe(2);
  expect(parseEncryptionKey(`2:${key}`).decrypt('id', encrypted)).toBe('memo');
});

test('rejects a missing or malformed key without printing it', () => {
  expect(() => parseEncryptionKey(undefined)).toThrow('MEMO_ENCRYPTION_KEY is not set');
  const key = randomBytes(32).toString('base64');
  const short = randomBytes(16).toString('base64');
  for (const value of [key, `0:${key}`, `v1:${key}`, `1:${short}`, `1:${key} `]) {
    let message = '';
    try {
      parseEncryptionKey(value);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain('must look like');
    expect(message).not.toContain(key);
    expect(message).not.toContain(short);
  }
});

test('hashes a tag the same way every time, but only with the same key', () => {
  const cipher = randomCipher();

  expect(cipher.hashTag('work')).toBe(cipher.hashTag('work'));
  expect(cipher.hashTag('work')).not.toBe(cipher.hashTag('Work'));
  expect(cipher.hashTag('work')).not.toBe(randomCipher().hashTag('work'));
  expect(cipher.hashTag('work')).not.toBe(createHash('sha256').update('work').digest('hex'));
});

test('reads and searches with the previous key but encrypts only with the current one', () => {
  const [oldKey, newKey] = [randomBytes(32), randomBytes(32)].map((key) => key.toString('base64'));
  const old = parseEncryptionKey(`1:${oldKey}`);
  const both = parseEncryptionKey(`2:${newKey}`, `1:${oldKey}`);
  const current = parseEncryptionKey(`2:${newKey}`);

  expect(both.decrypt('id', old.encrypt('id', 'memo'))).toBe('memo');
  expect(current.decrypt('id', both.encrypt('id', 'memo'))).toBe('memo');
  expect(both.hashTag('work')).toBe(current.hashTag('work'));
  expect(both.searchHashes('work')).toEqual([current.hashTag('work'), old.hashTag('work')]);
  expect(() => current.decrypt('id', old.encrypt('id', 'memo'))).toThrow('key version 1');
});

test('rejects a malformed previous key and versions that do not go up', () => {
  const key = randomBytes(32).toString('base64');
  expect(() => parseEncryptionKey(`2:${key}`, key)).toThrow('MEMO_PREVIOUS_ENCRYPTION_KEY must look');
  for (const previous of [`2:${key}`, `3:${key}`]) {
    expect(() => parseEncryptionKey(`2:${key}`, previous)).toThrow('must have a higher version');
  }
});
