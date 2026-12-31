import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { createServer, type RequestListener, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { ApiKeys } from '../src/api-keys.js';
import { downloadBackup } from '../src/backup-client.js';
import { backupLines, parseBackup } from '../src/backup-format.js';
import { CardStore } from '../src/card-store.js';
import { createHttpServer } from '../src/http.js';
import { checkKeys } from '../src/key-check.js';
import type { MemoCipher } from '../src/memo-cipher.js';
import { MemoStore } from '../src/memo-store.js';
import { OAuthStore } from '../src/oauth-store.js';
import { PromptStore } from '../src/prompt-store.js';
import { restoreBackup } from '../src/restore-backup.js';
import { UsageLog } from '../src/usage-log.js';
import { connectTestRedis, randomCipher } from './helpers.js';

let db: Awaited<ReturnType<typeof connectTestRedis>>;
let cipher: MemoCipher;
let store: MemoStore;
let prompts: PromptStore;
let cards: CardStore;
let directory: string;
let servers: Server[];

beforeEach(async () => {
  db = await connectTestRedis();
  let time = Date.parse('2026-01-01T00:00:00Z');
  cipher = randomCipher();
  const options = { prefix: db.prefix, now: () => new Date((time += 1000)) };
  store = new MemoStore(db.redis, cipher, options);
  prompts = new PromptStore(db.redis, cipher, options);
  cards = new CardStore(db.redis, cipher, options);
  directory = await mkdtemp(join(tmpdir(), 'memo-backup-'));
  servers = [];
});

afterEach(async () => {
  for (const server of servers) server.close();
  await rm(directory, { recursive: true });
  await db.close();
});

function memoServer(apiKeys: ApiKeys) {
  const { redis, prefix } = db;
  const oauth = new OAuthStore(redis, { prefix });
  return createHttpServer({ store, prompts, cards, apiKeys, oauth, usage: new UsageLog(redis, { prefix }) });
}

async function listen(server: Server) {
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function backupText() {
  let text = '';
  for await (const line of backupLines(store, prompts, cards)) text += line;
  return text;
}

test('backs up through the server and restores after everything is lost', async () => {
  // More than one export batch.
  for (let i = 0; i < 101; i++) await store.save(`plain ${i}`);
  const tagged = await store.save('plaintext-marker 비밀', ['a', 'b']);
  await store.update(tagged.id, tagged.updatedAt, { tags: ['b', 'c'] });
  const { memos: before } = await store.list(200);
  const prompt = await prompts.save('name-marker', 'prompt-marker');
  const saved = await cards.save({ question: 'question-marker', answer: 'answer-marker', deck: 'deck-marker' });
  if (saved.status !== 'saved') throw new Error('expected a new card');

  const apiKeys = new ApiKeys(db.redis, { prefix: db.prefix });
  const apiKey = await apiKeys.create('backup');
  const serverUrl = await listen(memoServer(apiKeys));
  const now = new Date('2026-01-02T03:04:05.678Z');
  const { file, ...counts } = await downloadBackup({ serverUrl, apiKey, directory, now });

  expect(counts).toEqual({ memos: 102, prompts: 1, cards: 1 });
  expect(await readdir(directory)).toEqual(['memos-20260102T030405678Z.ndjson']);
  expect((await stat(file)).mode & 0o777).toBe(0o600);
  const text = await readFile(file, 'utf8');
  expect(text).not.toContain('marker');
  expect(text).not.toContain('비밀');

  await db.redis.del(await db.keys());
  expect(await restoreBackup(parseBackup(text), db.redis, cipher, db.prefix)).toEqual({
    memos: { restored: 102, skipped: 0 },
    prompts: { restored: 1, skipped: 0 },
    cards: { restored: 1, skipped: 0 },
  });
  expect((await prompts.list()).prompts).toEqual([prompt]);
  expect(await cards.read(saved.card.id)).toEqual(saved.card);
  expect((await store.list(200)).memos).toEqual(before);
  expect((await store.list(10, { tag: 'b' })).memos).toEqual([before[0]]);
  expect(before[0]!.updatedAt).not.toBe(tagged.updatedAt);
});

test('restore keeps existing memos and brings back only missing ones', async () => {
  const kept = await store.save('kept');
  const lost = await store.save('lost', ['a']);
  const { memos: records } = parseBackup(await backupText());
  await store.delete(lost.id);
  const added = await store.save('added later');

  expect(await store.importRecords(records)).toEqual({ restored: 1, skipped: 1 });
  expect(await store.importRecords(records)).toEqual({ restored: 0, skipped: 2 });
  expect((await store.list(10)).memos).toEqual([added, lost, kept]);
});

test('the trash is not backed up, and restoring a backup takes memos out of it', async () => {
  const memo = await store.save('memo', ['a']);
  const { memos: records } = parseBackup(await backupText());
  await store.delete(memo.id);
  expect(parseBackup(await backupText()).memos).toEqual([]);

  expect(await store.importRecords(records)).toEqual({ restored: 1, skipped: 0 });
  expect((await store.list(10, { tag: 'a' })).memos).toEqual([memo]);
  expect((await store.listTrash(10)).memos).toEqual([]);
  expect(await db.keys()).toEqual(await db.keysOutsideTrash());
});

test('restores a backup from before memos could be edited', async () => {
  const memo = await store.save('memo', ['a']);
  const text = (await backupText()).replace(/"updatedAt":"[^"]*",/, '');
  expect(text).not.toContain('updatedAt');
  await store.delete(memo.id);

  await store.importRecords(parseBackup(text).memos);
  expect((await store.list(10, { tag: 'a' })).memos).toEqual([memo]);
});

test('restore writes nothing when one memo cannot be decrypted', async () => {
  await store.save('first');
  await store.save('second');
  const { memos: records } = parseBackup(await backupText());
  await db.redis.del(await db.keys());

  const otherKey = new MemoStore(db.redis, randomCipher(), { prefix: db.prefix });
  await expect(otherKey.importRecords(records)).rejects.toThrow('could not be decrypted');
  const damaged = [records[0]!, { ...records[1]!, data: records[0]!.data }];
  await expect(store.importRecords(damaged)).rejects.toThrow('could not be decrypted');
  expect(await db.keys()).toEqual([]);
});

test('restore keeps existing prompts and brings back only missing ones', async () => {
  await prompts.save('kept', 'old');
  const lost = await prompts.save('lost', 'text');
  const backup = parseBackup(await backupText());
  await prompts.delete('lost');
  const changed = await prompts.save('kept', 'new', true);

  expect((await restoreBackup(backup, db.redis, cipher, db.prefix)).prompts).toEqual({ restored: 1, skipped: 1 });
  expect((await prompts.list()).prompts).toEqual([changed, lost]);
});

test('restores a backup from before prompts and cards existed', async () => {
  const memo = await store.save('memo');
  const [record] = parseBackup(await backupText()).memos;
  const text = [
    '{"format":"zzemal-memo-backup","version":1}',
    JSON.stringify(record),
    '{"end":true,"count":1}',
    '',
  ].join('\n');
  await db.redis.del(await db.keys());
  await restoreBackup(parseBackup(text), db.redis, cipher, db.prefix);
  expect((await store.list(10)).memos).toEqual([memo]);
});

test('restore writes nothing, not even memos, when one prompt or card cannot be decrypted', async () => {
  await store.save('memo');
  await prompts.save('a', 'text');
  await prompts.save('b', 'text');
  const backup = parseBackup(await backupText());
  await db.redis.del(await db.keys());

  const [a, b] = backup.prompts;
  const swapped = { ...backup, prompts: [a!, { ...b!, data: a!.data }] };
  await expect(restoreBackup(swapped, db.redis, cipher, db.prefix)).rejects.toThrow('could not be decrypted');
  await cards.save({ question: 'q', answer: 'a' });
  const [card] = parseBackup(await backupText()).cards;
  await db.redis.del(await db.keys());
  const badCard = { ...backup, cards: [{ ...card!, data: a!.data }] };
  await expect(restoreBackup(badCard, db.redis, cipher, db.prefix)).rejects.toThrow('could not be decrypted');
  const lostMemo = { ...backup, memos: [{ ...backup.memos[0]!, data: a!.data }] };
  await expect(restoreBackup(lostMemo, db.redis, cipher, db.prefix)).rejects.toThrow('could not be decrypted');
  expect(await db.keys()).toEqual([]);
});

test('a restore with a wrong key does not lock out the right one', async () => {
  const memo = await store.save('memo');
  const backup = parseBackup(await backupText());
  await db.redis.del(await db.keys());

  await expect(restoreBackup(backup, db.redis, randomCipher(), db.prefix)).rejects.toThrow(
    'could not be decrypted',
  );
  expect(await db.keys()).toEqual([]);
  await restoreBackup(backup, db.redis, cipher, db.prefix);
  expect((await store.list(10)).memos).toEqual([memo]);
});

test('restore refuses a key that this Redis was not used with, even if it fits the backup', async () => {
  await store.save('memo');
  const backup = parseBackup(await backupText());
  await db.redis.del(await db.keys());
  await checkKeys(db.redis, randomCipher(), db.prefix);
  const before = await db.dump();

  await expect(restoreBackup(backup, db.redis, cipher, db.prefix)).rejects.toThrow(
    'is not the key this Redis was used with before',
  );
  expect(await db.dump()).toBe(before);
});

test('an empty notebook has a valid, empty backup', async () => {
  expect(parseBackup(await backupText())).toEqual({ memos: [], prompts: [], cards: [] });
});

test('rejects a backup that is cut off or damaged', async () => {
  await store.save('first');
  await prompts.save('second', 'text');
  const text = await backupText();
  const lines = text.split('\n');

  for (let length = 0; length < text.length; length++) {
    expect(() => parseBackup(text.slice(0, length))).toThrow('backup');
  }
  expect(() => parseBackup(lines.toSpliced(1, 1).join('\n'))).toThrow('should have 2 entries');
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

test('tries again when the server cannot be reached for a moment', async () => {
  await store.save('memo');
  const text = await backupText();
  const answers: RequestListener[] = [
    (_, res) => res.destroy(),
    (_, res) => res.writeHead(503).end(),
    (_, res) => res.writeHead(429).end(),
    (_, res) => {
      res.write(text);
      setTimeout(() => res.destroy(), 20);
    },
    (_, res) => res.end(text),
  ];
  let requests = 0;
  const serverUrl = await listen(createServer((req, res) => answers[requests++]!(req, res)));
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const options = { serverUrl, apiKey: 'key-marker', directory, retryDelaysMs: [1, 1, 1, 1] };
    const { file, memos } = await downloadBackup(options);
    expect(memos).toBe(1);
    expect(await readFile(file, 'utf8')).toBe(text);
    expect(await readdir(directory)).toHaveLength(1);
    expect(log).toHaveBeenCalledTimes(4);
    expect(log.mock.calls.join('\n')).not.toContain('key-marker');
  } finally {
    log.mockRestore();
  }
  expect(requests).toBe(5);
});

test('gives up after the last attempt, and at once when trying again cannot help', async () => {
  const text = await backupText();
  const cases: [RequestListener, string, number][] = [
    [(_, res) => res.writeHead(503).end(), 'the server answered 503', 3],
    [(_, res) => res.destroy(), 'could not download from the server (UND_ERR_SOCKET)', 3],
    [(_, res) => res.writeHead(401).end(), 'the server answered 401', 1],
    [(_, res) => res.writeHead(403).end(), 'the server answered 403', 1],
    [(_, res) => res.end(text.slice(0, -10)), 'backup', 1],
  ];
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    for (const [answer, message, expected] of cases) {
      let requests = 0;
      const serverUrl = await listen(
        createServer((req, res) => {
          requests++;
          answer(req, res);
        }),
      );
      const options = { serverUrl, apiKey: 'x', directory, retryDelaysMs: [1, 1] };
      await expect(downloadBackup(options)).rejects.toThrow(message);
      expect(requests).toBe(expected);
    }
  } finally {
    log.mockRestore();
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

  const serverUrl = await listen(memoServer(apiKeys));
  await expect(downloadBackup({ serverUrl, apiKey, directory })).rejects.toThrow();
  expect(await readdir(directory)).toEqual([]);
});

test('refuses to send the API key over plain http to another computer', async () => {
  const options = { apiKey: 'x', directory, serverUrl: 'http://memo.example' };
  await expect(downloadBackup(options)).rejects.toThrow('must use https');
});
