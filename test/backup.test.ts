import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { createServer, type RequestListener, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { ApiKeys } from '../src/api-keys.js';
import { downloadBackup } from '../src/backup-client.js';
import { backupLines, parseBackup } from '../src/backup-format.js';
import { createHttpServer } from '../src/http.js';
import type { MemoCipher } from '../src/memo-cipher.js';
import { MemoStore } from '../src/memo-store.js';
import { UsageLog } from '../src/usage-log.js';
import { connectTestRedis, randomCipher } from './helpers.js';

let db: Awaited<ReturnType<typeof connectTestRedis>>;
let cipher: MemoCipher;
let store: MemoStore;
let directory: string;
let servers: Server[];

beforeEach(async () => {
  db = await connectTestRedis();
  let time = Date.parse('2026-01-01T00:00:00Z');
  cipher = randomCipher();
  store = new MemoStore(db.redis, cipher, { prefix: db.prefix, now: () => new Date((time += 1000)) });
  directory = await mkdtemp(join(tmpdir(), 'memo-backup-'));
  servers = [];
});

afterEach(async () => {
  for (const server of servers) server.close();
  await rm(directory, { recursive: true });
  await db.close();
});

async function listen(server: Server) {
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function backupText() {
  let text = '';
  for await (const line of backupLines(store.exportRecords())) text += line;
  return text;
}

test('backs up through the server and restores after everything is lost', async () => {
  // More than one export batch.
  for (let i = 0; i < 101; i++) await store.save(`plain ${i}`);
  const tagged = await store.save('plaintext-marker 비밀', ['a', 'b']);
  await store.update(tagged.id, tagged.updatedAt, { tags: ['b', 'c'] });
  const before = await store.list(200);

  const apiKeys = new ApiKeys(db.redis, { prefix: db.prefix });
  const apiKey = await apiKeys.create('backup');
  const serverUrl = await listen(createHttpServer(store, apiKeys, new UsageLog(db.redis, { prefix: db.prefix })));
  const now = new Date('2026-01-02T03:04:05.678Z');
  const { file, count } = await downloadBackup({ serverUrl, apiKey, directory, now });

  expect(count).toBe(102);
  expect(await readdir(directory)).toEqual(['memos-20260102T030405678Z.ndjson']);
  expect((await stat(file)).mode & 0o777).toBe(0o600);
  const text = await readFile(file, 'utf8');
  expect(text).not.toContain('plaintext-marker');
  expect(text).not.toContain('비밀');

  await db.redis.del(await db.keys());
  expect(await store.importRecords(parseBackup(text))).toEqual({ restored: 102, skipped: 0 });
  expect(await store.list(200)).toEqual(before);
  expect(await store.list(10, 'b')).toEqual([before[0]]);
  expect(before[0]!.updatedAt).not.toBe(tagged.updatedAt);
});

test('restore keeps existing memos and brings back only missing ones', async () => {
  const kept = await store.save('kept');
  const lost = await store.save('lost', ['a']);
  const records = parseBackup(await backupText());
  await store.delete(lost.id);
  const added = await store.save('added later');

  expect(await store.importRecords(records)).toEqual({ restored: 1, skipped: 1 });
  expect(await store.importRecords(records)).toEqual({ restored: 0, skipped: 2 });
  expect(await store.list(10)).toEqual([added, lost, kept]);
});

test('restores a backup from before memos could be edited', async () => {
  const memo = await store.save('memo', ['a']);
  const text = (await backupText()).replace(/"updatedAt":"[^"]*",/, '');
  expect(text).not.toContain('updatedAt');
  await store.delete(memo.id);

  await store.importRecords(parseBackup(text));
  expect(await store.list(10, 'a')).toEqual([memo]);
});

test('restore writes nothing when one memo cannot be decrypted', async () => {
  await store.save('first');
  await store.save('second');
  const records = parseBackup(await backupText());
  await db.redis.del(await db.keys());

  const otherKey = new MemoStore(db.redis, randomCipher(), { prefix: db.prefix });
  await expect(otherKey.importRecords(records)).rejects.toThrow('could not be decrypted');
  const damaged = [records[0]!, { ...records[1]!, data: records[0]!.data }];
  await expect(store.importRecords(damaged)).rejects.toThrow('could not be decrypted');
  expect(await db.keys()).toEqual([]);
});

test('an empty notebook has a valid, empty backup', async () => {
  expect(parseBackup(await backupText())).toEqual([]);
});

test('rejects a backup that is cut off or damaged', async () => {
  await store.save('first');
  await store.save('second');
  const text = await backupText();
  const lines = text.split('\n');

  for (let length = 0; length < text.length; length++) {
    expect(() => parseBackup(text.slice(0, length))).toThrow('backup');
  }
  expect(() => parseBackup(lines.toSpliced(1, 1).join('\n'))).toThrow('should have 2 memos');
  expect(() => parseBackup(lines.toSpliced(1, 1, '{}').join('\n'))).toThrow('line 2 is not valid');
  expect(() => parseBackup(text.replace('"version":1', '"version":2'))).toThrow('line 1');
});

test('saves no file when the download fails', async () => {
  await store.save('memo');
  const text = await backupText();
  const answers: RequestListener[] = [
    (_, res) => res.writeHead(401).end(),
    (_, res) => res.end(text.slice(0, -10)),
    (_, res) => {
      res.write(text);
      setTimeout(() => res.destroy(), 20);
    },
  ];
  for (const answer of answers) {
    const serverUrl = await listen(createServer(answer));
    await expect(downloadBackup({ serverUrl, apiKey: 'x', directory })).rejects.toThrow();
  }
  expect(await readdir(directory)).toEqual([]);
});

test('drops the connection when the export fails halfway', async () => {
  await store.save('memo');
  const { redis } = db;
  const apiKeys = new ApiKeys(redis, { prefix: db.prefix });
  const apiKey = await apiKeys.create('backup');
  // Not a hash, so reading this memo is a Redis error.
  await redis.zAdd(`${db.prefix}memos`, { score: Date.now(), value: 'broken' });
  await redis.set(`${db.prefix}memo:broken`, 'x');

  const serverUrl = await listen(createHttpServer(store, apiKeys, new UsageLog(db.redis, { prefix: db.prefix })));
  await expect(downloadBackup({ serverUrl, apiKey, directory })).rejects.toThrow();
  expect(await readdir(directory)).toEqual([]);
});

test('refuses to send the API key over plain http to another computer', async () => {
  const options = { apiKey: 'x', directory, serverUrl: 'http://memo.example' };
  await expect(downloadBackup(options)).rejects.toThrow('must use https');
});
