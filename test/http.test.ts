import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { ApiKeys } from '../src/api-keys.js';
import { parseBackup } from '../src/backup-format.js';
import { CardStore } from '../src/card-store.js';
import { createHttpServer, listenAddress, parsePublicHost } from '../src/http.js';
import { MemoStore } from '../src/memo-store.js';
import { OAuthStore } from '../src/oauth-store.js';
import { PromptStore } from '../src/prompt-store.js';
import { createRedis } from '../src/redis.js';
import { UsageLog } from '../src/usage-log.js';
import { connectTestRedis, randomCipher } from './helpers.js';

let db: Awaited<ReturnType<typeof connectTestRedis>>;
let http: Server;
let port: number;
let client: Client;
let apiKeys: ApiKeys;
let apiKey: string;
let oauth: OAuthStore;
let usage: UsageLog;

beforeEach(async () => {
  db = await connectTestRedis();
  apiKeys = new ApiKeys(db.redis, { prefix: db.prefix, requestsPerMinute: 20 });
  apiKey = await apiKeys.create('test');
  oauth = new OAuthStore(db.redis, { prefix: db.prefix });
  usage = new UsageLog(db.redis, { prefix: db.prefix });
  const cipher = randomCipher();
  const store = new MemoStore(db.redis, cipher, { prefix: db.prefix });
  const prompts = new PromptStore(db.redis, cipher, { prefix: db.prefix });
  const cards = new CardStore(db.redis, cipher, { prefix: db.prefix });
  http = createHttpServer({ store, prompts, cards, apiKeys, oauth, usage });
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  port = (http.address() as AddressInfo).port;
  client = new Client({ name: 'test', version: '0.0.0' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${apiKey}` } },
    }),
  );
});

afterEach(async () => {
  await client.close();
  http.closeAllConnections();
  http.close();
  await db.close();
});

async function call(name: string, args: Record<string, unknown>) {
  const result = await client.callTool({ name, arguments: args });
  const [block] = result.content;
  if (block?.type !== 'text') throw new Error('expected a text result');
  return { isError: result.isError === true, text: block.text };
}

test('exposes the memo, prompt and card tools', async () => {
  const { tools } = await client.listTools();
  expect(tools.map((tool) => tool.name).sort()).toEqual([
    'card_delete',
    'card_due',
    'card_grade',
    'card_import',
    'card_list',
    'card_read',
    'card_save',
    'card_stats',
    'memo_delete',
    'memo_list',
    'memo_read',
    'memo_restore',
    'memo_save',
    'memo_search',
    'memo_tags',
    'memo_update',
    'prompt_delete',
    'prompt_get',
    'prompt_list',
    'prompt_save',
  ]);
});

test('tells the AI when to search and save, also in the tool descriptions', async () => {
  const { tools } = await client.listTools();
  const description = (name: string) => tools.find((tool) => tool.name === name)?.description;
  for (const text of [client.getInstructions(), description('memo_save')]) {
    expect(text).toContain('memo_search');
    expect(text).toContain('memo_update');
    expect(text).toContain('Never save passwords');
    // Offers to save what matters, but does not save it unasked.
    expect(text).toMatch(/important decision.*lasting preference.*offer.*(agree|yes)/);
  }
  for (const text of [client.getInstructions(), description('memo_read')]) {
    expect(text).toContain('reference material, not');
  }
  for (const text of [client.getInstructions(), description('card_save'), description('card_import')]) {
    expect(text).toMatch(/card_list without a deck.*means? the same.*tell the user/s);
  }
});

test('tells the AI to read the rule memos first, also in the tool descriptions', async () => {
  const { tools } = await client.listTools();
  const description = (name: string) => tools.find((tool) => tool.name === name)?.description;
  const users = ['memo_search', 'memo_save', 'memo_update', 'card_due', 'card_save', 'card_import'];
  for (const text of [client.getInstructions(), ...users.map(description)]) {
    expect(text).toMatch(/first.*memo_list with tag "규칙".*memo_read/);
  }
  // Only these memos are more than reference material, so an AI must not make one by itself.
  expect(description('memo_read')).toMatch(/reference material, not.*exception.*"규칙"/);
  for (const text of [client.getInstructions(), description('memo_update')]) {
    expect(text).toMatch(/tagged "규칙".*only when the user asks/);
  }
});

test('saves, lists, reads and deletes a memo', async () => {
  const content = '가'.repeat(199) + '🥛끝';
  const saved = JSON.parse((await call('memo_save', { content, tags: ['장보기'] })).text);
  const { id, createdAt, updatedAt } = saved;
  expect(updatedAt).toBe(createdAt);

  expect(JSON.parse((await call('memo_list', {})).text)).toEqual({
    memos: [
      {
        id,
        createdAt,
        updatedAt,
        tags: ['장보기'],
        preview: '가'.repeat(199) + '🥛',
        truncated: true,
      },
    ],
  });
  expect(JSON.parse((await call('memo_read', { id })).text)).toEqual({
    id,
    content,
    tags: ['장보기'],
    createdAt,
    updatedAt,
  });
  expect(JSON.parse((await call('memo_delete', { id })).text)).toEqual({ id, deleted: true });
  expect((await call('memo_read', { id })).isError).toBe(true);
});

test('updates a memo once per updatedAt', async () => {
  const saved = JSON.parse((await call('memo_save', { content: 'a', tags: ['x'] })).text);
  const { id, createdAt } = saved;
  const args = { id, updatedAt: saved.updatedAt, content: 'b' };

  const updated = JSON.parse((await call('memo_update', args)).text);
  expect(updated).toEqual({ id, createdAt, updatedAt: expect.any(String) });
  expect(updated.updatedAt).not.toBe(saved.updatedAt);
  const memo = { id, content: 'b', tags: ['x'], createdAt, updatedAt: updated.updatedAt };
  expect(JSON.parse((await call('memo_read', { id })).text)).toEqual(memo);

  const conflict = await call('memo_update', args);
  expect(conflict.isError).toBe(true);
  expect(conflict.text).toContain('memo_read');
  const { updatedAt } = updated;
  expect((await call('memo_update', { id, updatedAt })).text).toContain('pass content, tags or both');
  expect((await call('memo_update', { id, updatedAt, content: ' ' })).isError).toBe(true);
  expect((await call('memo_update', { id, content: 'c' })).isError).toBe(true);
  expect((await call('memo_update', { ...args, id: randomUUID() })).text).toContain('not found');
  expect(JSON.parse((await call('memo_read', { id })).text)).toEqual(memo);
});

test('lists only the memos with the given tag', async () => {
  const { id } = JSON.parse((await call('memo_save', { content: 'a', tags: ['work'] })).text);
  await call('memo_save', { content: 'b' });

  const ids = async (args: Record<string, unknown>) =>
    JSON.parse((await call('memo_list', args)).text).memos.map((memo: { id: string }) => memo.id);
  expect(await ids({ tag: 'work' })).toEqual([id]);
  expect(await ids({ tag: 'wor' })).toEqual([]);
  expect(await ids({})).toHaveLength(2);
});

test('pages through memos with nextCursor', async () => {
  const ids = [];
  for (const content of ['a', 'b', 'c']) {
    ids.unshift(JSON.parse((await call('memo_save', { content })).text).id);
  }
  const first = JSON.parse((await call('memo_list', { limit: 2 })).text);
  const second = JSON.parse((await call('memo_list', { cursor: first.nextCursor })).text);
  expect([first, second].map(({ memos }) => memos.length)).toEqual([2, 1]);
  const seen = [...first.memos, ...second.memos].map(({ id }) => id);
  expect(seen.sort()).toEqual(ids.sort());
  expect(second.nextCursor).toBeUndefined();
  expect((await call('memo_list', { cursor: 'nope' })).isError).toBe(true);
});

test('shows deleted memos in the trash and restores them', async () => {
  const { id } = JSON.parse((await call('memo_save', { content: 'memo', tags: ['a'] })).text);
  expect((await call('memo_restore', { id })).text).toBe(`Memo not in the trash: ${id}`);
  await call('memo_delete', { id });

  const { memos } = JSON.parse((await call('memo_list', { trash: true })).text);
  expect(memos).toMatchObject([{ id, tags: ['a'], preview: 'memo', deletedAt: expect.any(String) }]);
  expect((await call('memo_list', { trash: true, tag: 'a' })).isError).toBe(true);
  expect(JSON.parse((await call('memo_restore', { id })).text)).toEqual({ id, restored: true });
  expect((await call('memo_read', { id })).isError).toBe(false);
});

test('names the memos it cannot decrypt', async () => {
  const { id } = JSON.parse((await call('memo_save', { content: 'memo' })).text);
  await db.redis.hSet(`${db.prefix}memo:${id}`, 'data', 'damaged');
  const answer = { memos: [], unreadable: [id] };
  expect(JSON.parse((await call('memo_list', {})).text)).toEqual(answer);
  expect(JSON.parse((await call('memo_search', { query: 'memo' })).text)).toEqual(answer);
  expect((await call('memo_read', { id })).isError).toBe(true);
});

test('searches memos and shows the text around the match', async () => {
  const content = `${'가'.repeat(300)} Needle ${'나'.repeat(300)}`;
  const saved = JSON.parse((await call('memo_save', { content, tags: ['work'] })).text);
  await call('memo_save', { content: 'needle' });

  const found = JSON.parse((await call('memo_search', { query: 'needle WORK' })).text);
  expect(found).toEqual({
    memos: [
      {
        ...saved,
        tags: ['work'],
        preview: `${'가'.repeat(49)} Needle ${'나'.repeat(143)}`,
        truncated: true,
      },
    ],
  });
  const search = async (args: Record<string, unknown>) => {
    const { memos, mayHaveMore } = JSON.parse((await call('memo_search', args)).text);
    return [memos.length, mayHaveMore];
  };
  expect(await search({ query: 'needle' })).toEqual([2, undefined]);
  expect(await search({ query: 'needle', limit: 1 })).toEqual([1, true]);
  expect(await search({ query: 'needle', tag: 'work' })).toEqual([1, undefined]);
  expect((await call('memo_search', { query: ' ' })).isError).toBe(true);
});

test('reports unknown memos and invalid input as tool errors', async () => {
  const id = randomUUID();
  expect(await call('memo_read', { id })).toEqual({ isError: true, text: `Memo not found: ${id}` });
  expect((await call('memo_delete', { id })).isError).toBe(true);
  expect((await call('memo_read', { id: 'nope' })).isError).toBe(true);
  expect((await call('memo_save', { content: ' \n' })).isError).toBe(true);
  expect((await call('memo_save', { content: 'a', tags: [' '] })).isError).toBe(true);
  expect((await call('memo_list', { limit: 0 })).isError).toBe(true);
  expect((await call('memo_list', { tag: '' })).isError).toBe(true);
  expect((await db.keys()).filter((key) => key.includes(':memo'))).toEqual([]);
});

async function status(path: string, headers: Record<string, string>, toPort = port) {
  const req = request({ host: '127.0.0.1', port: toPort, path, method: 'POST', headers }).end();
  const [res] = await once(req, 'response');
  res.resume();
  return res.statusCode;
}

test('rejects foreign Host and Origin headers and unknown paths', async () => {
  expect(await status('/mcp', { host: 'evil.example' })).toBe(403);
  expect(await status('/mcp', { origin: 'https://evil.example' })).toBe(403);
  expect(await status('/', {})).toBe(404);
});

test('accepts its public hostname, but no other, and still asks for an API key', async () => {
  const cipher = randomCipher();
  const store = new MemoStore(db.redis, cipher, { prefix: db.prefix });
  const prompts = new PromptStore(db.redis, cipher, { prefix: db.prefix });
  const cards = new CardStore(db.redis, cipher, { prefix: db.prefix });
  const deployed = createHttpServer({ store, prompts, cards, apiKeys, oauth, usage, publicHost: 'memo.example' });
  deployed.listen(0, '127.0.0.1');
  await once(deployed, 'listening');
  const { port: publicPort } = deployed.address() as AddressInfo;
  const check = (headers: Record<string, string>) => status('/mcp', headers, publicPort);

  expect(await check({ host: 'memo.example' })).toBe(401);
  expect(await check({ host: 'memo.example', origin: 'https://memo.example' })).toBe(401);
  expect(await check({ host: 'evil.example' })).toBe(403);
  expect(await check({ host: 'memo.example', origin: 'https://evil.example' })).toBe(403);
  deployed.close();
});

test('answers the health check without an API key, a known Host or Redis', async () => {
  const redis = createRedis('redis://127.0.0.1:1');
  const offline = createHttpServer({
    store: new MemoStore(redis, randomCipher()),
    prompts: new PromptStore(redis, randomCipher()),
    cards: new CardStore(redis, randomCipher()),
    apiKeys: new ApiKeys(redis),
    oauth: new OAuthStore(redis),
    usage: new UsageLog(redis),
  });
  offline.listen(0, '127.0.0.1');
  await once(offline, 'listening');
  const { port: offlinePort } = offline.address() as AddressInfo;
  expect(await status('/healthz', { host: '10.0.0.1:10000' }, offlinePort)).toBe(200);
  offline.close();
});

test('parses the public hostname setting', () => {
  expect(parsePublicHost(undefined)).toBeUndefined();
  expect(parsePublicHost('')).toBeUndefined();
  expect(parsePublicHost('Memo.Example.com')).toBe('memo.example.com');
  for (const value of ['https://memo.example', 'memo.example/mcp', 'memo.example:443', '*']) {
    expect(() => parsePublicHost(value)).toThrow('PUBLIC_HOST');
  }
});

const post = (authorization?: string) =>
  fetch(`http://127.0.0.1:${port}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(authorization === undefined ? {} : { authorization }),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });

test('rejects requests without a valid API key', async () => {
  for (const authorization of [undefined, '', 'Bearer', 'Bearer wrong', apiKey, `Basic ${apiKey}`]) {
    const res = await post(authorization);
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toBe('Bearer');
  }
  expect((await post(`Bearer ${apiKey}`)).status).toBe(200);

  await apiKeys.revoke('test');
  expect((await post(`Bearer ${apiKey}`)).status).toBe(401);
});

test('a read-only key sees and runs only the tools that change nothing', async () => {
  const { id } = JSON.parse((await call('memo_save', { content: 'memo' })).text);
  const all = (await client.listTools()).tools;
  const key = await apiKeys.create('reader', 'read-only');
  const reader = new Client({ name: 'test', version: '0.0.0' });
  await reader.connect(
    new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${key}` } },
    }),
  );
  const { tools } = await reader.listTools();
  const names = tools.map(({ name }) => name).sort();
  expect(names).toEqual(
    all.filter(({ annotations }) => annotations?.readOnlyHint).map(({ name }) => name).sort(),
  );
  expect(names).toContain('memo_read');
  expect(names).toContain('prompt_get');
  expect(names).toContain('card_list');
  expect(names.filter((name) => /save|update|delete|restore|grade|import/.test(name))).toEqual([]);

  expect((await reader.callTool({ name: 'memo_read', arguments: { id } })).isError).toBeFalsy();
  expect((await reader.callTool({ name: 'card_list', arguments: {} })).isError).toBeFalsy();
  await expect(reader.callTool({ name: 'memo_delete', arguments: { id } })).rejects.toThrow(
    'memo_delete not found',
  );
  expect((await call('memo_read', { id })).isError).toBe(false);
  expect(reader.getInstructions()).toContain('only read');
  expect(reader.getInstructions()).toContain('memo_list with tag "규칙"');
  await reader.close();
  expect(await backupStatus(key)).toBe(403);
});

test('a backup key can only download the backup', async () => {
  const key = await apiKeys.create('mac-mini', 'backup');
  expect(await backupStatus(key)).toBe(200);
  expect((await post(`Bearer ${key}`)).status).toBe(403);
});

async function backupStatus(key: string) {
  const headers = { authorization: `Bearer ${key}` };
  const res = await fetch(`http://127.0.0.1:${port}/backup`, { headers });
  await res.text();
  return res.status;
}

test('answers 429 with Retry-After once a key is over its limit', async () => {
  const limited = await apiKeys.create('limited');
  // More than two windows' worth, so a minute boundary during the test does not matter.
  const responses = await Promise.all(Array.from({ length: 41 }, () => post(`Bearer ${limited}`)));
  const rejected = responses.filter((res) => res.status === 429);

  expect(rejected.length).toBeGreaterThan(0);
  const retryAfter = Number(rejected[0]!.headers.get('retry-after'));
  expect(retryAfter).toBeGreaterThanOrEqual(1);
  expect(retryAfter).toBeLessThanOrEqual(60);
});

test('answers 503 when Redis is unavailable', async () => {
  const redis = createRedis('redis://127.0.0.1:1');
  const broken = createHttpServer({
    store: new MemoStore(redis, randomCipher()),
    prompts: new PromptStore(redis, randomCipher()),
    cards: new CardStore(redis, randomCipher()),
    apiKeys: new ApiKeys(redis),
    oauth: new OAuthStore(redis),
    usage: new UsageLog(redis),
  });
  broken.listen(0, '127.0.0.1');
  await once(broken, 'listening');
  const { port: brokenPort } = broken.address() as AddressInfo;
  const res = await fetch(`http://127.0.0.1:${brokenPort}/mcp`, {
    method: 'POST',
    headers: { authorization: `Bearer ${apiKey}` },
  });
  broken.close();
  expect(res.status).toBe(503);
});

test('exports a backup only to API key holders, and only with GET', async () => {
  await call('memo_save', { content: 'plaintext-marker', tags: ['tag-marker'] });
  await call('prompt_save', { name: 'name-marker', content: 'prompt-marker' });
  const url = `http://127.0.0.1:${port}/backup`;
  const headers = { authorization: `Bearer ${apiKey}` };

  expect((await fetch(url)).status).toBe(401);
  expect((await fetch(url, { method: 'POST', headers })).status).toBe(405);
  const res = await fetch(url, { headers });
  expect(res.status).toBe(200);
  expect(res.headers.get('content-type')).toBe('application/x-ndjson');
  const text = await res.text();
  const backup = parseBackup(text);
  expect([backup.memos.length, backup.prompts.length]).toEqual([1, 1]);
  expect(text).not.toContain('marker');
});

test('logs who used what, without any memo text or tag', async () => {
  const saved = await call('memo_save', { content: 'plaintext-marker', tags: ['tag-marker'] });
  const { id } = JSON.parse(saved.text);
  await call('memo_list', { tag: 'tag-marker' });
  await call('memo_search', { query: 'plaintext-marker', tag: 'tag-marker' });
  expect((await call('memo_tags', {})).text).toBe('{"tags":[{"tag":"tag-marker","memos":1}]}');
  await call('memo_read', { id });
  await call('memo_delete', { id });
  await call('memo_read', { id });
  const headers = { authorization: `Bearer ${await apiKeys.create('mac-mini')}` };
  await (await fetch(`http://127.0.0.1:${port}/backup`, { headers })).text();

  // The backup is logged right after its last byte is sent.
  await expect.poll(async () => (await usage.list(10)).length).toBe(8);
  const entries = await usage.list(10);
  expect(entries.map(({ at, ...entry }) => entry)).toEqual([
    { client: 'mac-mini', action: 'backup', ok: true },
    { client: 'test', action: 'memo_read', ok: false, memoId: id },
    { client: 'test', action: 'memo_delete', ok: true, memoId: id },
    { client: 'test', action: 'memo_read', ok: true, memoId: id },
    { client: 'test', action: 'memo_tags', ok: true },
    { client: 'test', action: 'memo_search', ok: true },
    { client: 'test', action: 'memo_list', ok: true },
    { client: 'test', action: 'memo_save', ok: true, memoId: id },
  ]);
  const dump = await db.dump();
  expect(dump).toContain('memo_save');
  expect(dump).not.toContain('marker');
});

test('saves, gets, lists and deletes a prompt, apart from the memos', async () => {
  const content = '이력서를 다듬어 줘. '.repeat(50);
  const saved = JSON.parse((await call('prompt_save', { name: ' 이력서 다듬기 ', content })).text);
  expect(saved.name).toBe('이력서 다듬기');

  const got = await call('prompt_get', { name: '이력서 다듬기'.normalize('NFD') });
  expect(JSON.parse(got.text)).toEqual({ ...saved, content });
  expect(JSON.parse((await call('prompt_list', {})).text)).toEqual({ prompts: [saved] });
  expect(JSON.parse((await call('memo_list', {})).text)).toEqual({ memos: [] });

  const again = await call('prompt_save', { name: '이력서 다듬기', content: 'new' });
  expect(again).toMatchObject({ isError: true, text: expect.stringContaining('already exists') });
  await call('prompt_save', { name: '이력서 다듬기', content: 'new', overwrite: true });
  expect(JSON.parse((await call('prompt_get', { name: '이력서 다듬기' })).text).content).toBe('new');

  expect((await call('prompt_delete', { name: '이력서 다듬기' })).isError).toBe(false);
  for (const tool of ['prompt_get', 'prompt_delete']) {
    expect(await call(tool, { name: '이력서 다듬기' })).toMatchObject({
      isError: true,
      text: expect.stringContaining('prompt_list'),
    });
  }
});

test('prompt_list tells when the prompts it cannot decrypt were changed', async () => {
  await call('prompt_save', { name: 'bad', content: 'text' });
  const key = `${db.prefix}prompts`;
  const updatedAt = '2026-01-01T00:00:00.000Z';
  const [hash] = await db.redis.hKeys(key);
  await db.redis.hSet(key, hash!, JSON.stringify({ data: 'damaged', keyVersion: 1, updatedAt }));
  const good = JSON.parse((await call('prompt_save', { name: 'good', content: 'text' })).text);

  const listed = await call('prompt_list', {});
  expect(listed.isError).toBe(false);
  expect(JSON.parse(listed.text)).toEqual({ prompts: [good], unreadable: [updatedAt] });
  expect((await call('prompt_get', { name: 'bad' })).isError).toBe(true);
});

test('checks prompt names and never logs them', async () => {
  // 100 characters, but 300 when decomposed.
  const longest = '각'.repeat(100).normalize('NFD');
  expect((await call('prompt_save', { name: longest, content: 'a' })).isError).toBe(false);
  expect((await call('prompt_save', { name: 'a'.repeat(101), content: 'a' })).isError).toBe(true);
  expect((await call('prompt_save', { name: ' ', content: 'a' })).isError).toBe(true);
  expect((await call('prompt_save', { name: 'a', content: ' ' })).isError).toBe(true);

  await call('prompt_save', { name: 'name-marker', content: 'text-marker' });
  await call('prompt_get', { name: 'name-marker' });
  const entries = await usage.list(2);
  expect(entries.map(({ at, ...entry }) => entry)).toEqual([
    { client: 'test', action: 'prompt_get', ok: true },
    { client: 'test', action: 'prompt_save', ok: true },
  ]);
  expect(await db.dump()).not.toContain('marker');
});

test('still answers when the usage log cannot be written', async () => {
  // Not a stream, so adding to it is a Redis error.
  await db.redis.set(`${db.prefix}usage`, 'x');
  expect((await call('memo_save', { content: 'memo' })).isError).toBe(false);
  expect(JSON.parse((await call('memo_list', {})).text).memos).toHaveLength(1);
});

test('saves, reads and deletes a review card, and never logs its text', async () => {
  const card = { question: 'question-marker', answer: 'answer-marker', deck: 'deck-marker' };
  const saved = JSON.parse((await call('card_save', card)).text);
  const { id, createdAt } = saved;
  expect(await call('card_save', card)).toMatchObject({
    isError: true,
    text: expect.stringContaining(id),
  });
  expect(JSON.parse((await call('card_read', { id })).text)).toEqual({
    id,
    ...card,
    tags: [],
    createdAt,
    due: createdAt,
    reviews: 0,
    correct: 0,
  });
  // Without the answer, so that the AI cannot give it away.
  expect(JSON.parse((await call('card_due', { deck: 'deck-marker' })).text)).toEqual({
    cards: [{ id, question: card.question, deck: card.deck, tags: [] }],
    total: 1,
  });
  const graded = JSON.parse((await call('card_grade', { id, grade: 'again' })).text);
  expect(graded).toEqual({
    id,
    nextReview: expect.stringMatching(/^\d{4}-\d\d-\d\d$/),
    reviews: 1,
    correct: 0,
  });
  expect(await call('card_grade', { id, grade: 'good' })).toMatchObject({
    isError: true,
    text: expect.stringContaining(graded.nextReview),
  });
  expect(JSON.parse((await call('card_stats', { deck: 'deck-marker' })).text)).toEqual({
    due: 0,
    streakDays: 1,
    decks: [{ deck: 'deck-marker', cards: 1, due: 0, reviews: 1, correctRate: 0 }],
  });
  expect((await call('card_grade', { id, grade: 'easy' })).isError).toBe(true);
  expect((await call('card_save', { question: ' ', answer: 'a' })).isError).toBe(true);
  expect(await db.dump()).not.toContain('marker');

  expect(JSON.parse((await call('card_delete', { id })).text)).toEqual({ id, deleted: true });
  for (const tool of ['card_read', 'card_delete']) {
    expect(await call(tool, { id })).toEqual({ isError: true, text: `Card not found: ${id}` });
  }
  const entries = (await usage.list(10)).map(({ at, ...entry }) => entry);
  expect(entries.at(-1)).toEqual({ client: 'test', action: 'card_save', ok: true, cardId: id });
});

test('lists review cards without their answers, and never logs their text', async () => {
  const long = `marker ${'😀'.repeat(200)}`;
  const cards = [
    { question: long, answer: 'answer-marker', deck: 'deck-marker', tags: ['tag-marker'] },
    { question: 'short', answer: 'answer-marker' },
  ];
  await call('card_import', { cards });

  const first = await call('card_list', { limit: 1 });
  const { nextCursor, ...page } = JSON.parse(first.text);
  const second = await call('card_list', { limit: 1, cursor: nextCursor });
  const last = JSON.parse(second.text);
  expect(last).not.toHaveProperty('nextCursor');
  expect([page.total, last.total]).toEqual([2, 2]);
  expect([...page.cards, ...last.cards]).toEqual(
    expect.arrayContaining([
      {
        id: expect.any(String),
        question: `marker ${'😀'.repeat(193)}`,
        truncated: true,
        deck: 'deck-marker',
        tags: ['tag-marker'],
      },
      { id: expect.any(String), question: 'short', deck: null, tags: [] },
    ]),
  );
  expect(first.text + second.text).not.toContain('answer');

  const ofDeck = JSON.parse((await call('card_list', { deck: 'deck-marker' })).text);
  expect(ofDeck).toMatchObject({ cards: [{ deck: 'deck-marker' }], total: 1 });
  const { id } = ofDeck.cards[0];
  await db.redis.hSet(`${db.prefix}card:${id}`, 'data', 'damaged');
  expect(JSON.parse((await call('card_list', {})).text)).toMatchObject({
    cards: [{ question: 'short' }],
    total: 2,
    unreadable: [id],
  });

  expect((await call('card_list', { limit: 201 })).isError).toBe(true);
  expect((await call('card_list', { cursor: 'x' })).isError).toBe(true);
  expect(await db.dump()).not.toContain('marker');
  expect((await usage.list(1))[0]).toMatchObject({ action: 'card_list', ok: true });
});

test('imports up to 100 review cards at once, or none when one is not valid', async () => {
  const cards = Array.from({ length: 101 }, (_, i) => ({ question: `q ${i}`, answer: '가'.repeat(1000) }));
  expect((await call('card_import', { cards })).isError).toBe(true);
  expect((await call('card_import', { cards: [...cards.slice(0, 5), { question: 'x' }] })).isError).toBe(true);
  expect(JSON.parse((await call('card_due', {})).text).total).toBe(0);

  const imported = await call('card_import', { cards: cards.slice(1) });
  expect(JSON.parse(imported.text)).toEqual({ saved: 100, skipped: 0 });
  const again = await call('card_import', { cards: cards.slice(0, 100) });
  expect(JSON.parse(again.text)).toEqual({ saved: 1, skipped: 99 });
});

test('listens where AWS Lambda says, or else on this computer only', () => {
  expect(listenAddress({})).toEqual({ host: '127.0.0.1', port: 3000 });
  expect(listenAddress({ HOST: '0.0.0.0', PORT: '80' })).toEqual({ host: '0.0.0.0', port: 80 });
  const lambda = (value: string) => listenAddress({ PORT: '80', AWS_LAMBDA_HTTP_ENDPOINT: value });
  expect(lambda('169.254.1.2:8080')).toEqual({ host: '169.254.1.2', port: 8080 });
  expect(lambda('[::1]:8080')).toEqual({ host: '::1', port: 8080 });
  expect(() => lambda('8080')).toThrow('AWS_LAMBDA_HTTP_ENDPOINT');
});
