import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { ApiKeys } from '../src/api-keys.js';
import { parseBackup } from '../src/backup-format.js';
import { createHttpServer } from '../src/http.js';
import { MemoStore } from '../src/memo-store.js';
import { createRedis } from '../src/redis.js';
import { connectTestRedis, randomCipher } from './helpers.js';

let db: Awaited<ReturnType<typeof connectTestRedis>>;
let http: Server;
let port: number;
let client: Client;
let apiKeys: ApiKeys;
let apiKey: string;

beforeEach(async () => {
  db = await connectTestRedis();
  apiKeys = new ApiKeys(db.redis, { prefix: db.prefix, requestsPerMinute: 20 });
  apiKey = await apiKeys.create('test');
  http = createHttpServer(new MemoStore(db.redis, randomCipher(), { prefix: db.prefix }), apiKeys);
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

test('exposes the four memo tools', async () => {
  const { tools } = await client.listTools();
  expect(tools.map((tool) => tool.name).sort()).toEqual([
    'memo_delete',
    'memo_list',
    'memo_read',
    'memo_save',
  ]);
});

test('saves, lists, reads and deletes a memo', async () => {
  const content = '가'.repeat(199) + '🥛끝';
  const { id, createdAt } = JSON.parse((await call('memo_save', { content, tags: ['장보기'] })).text);

  expect(JSON.parse((await call('memo_list', {})).text)).toEqual({
    memos: [{ id, createdAt, tags: ['장보기'], preview: '가'.repeat(199) + '🥛', truncated: true }],
  });
  expect(JSON.parse((await call('memo_read', { id })).text)).toEqual({
    id,
    content,
    tags: ['장보기'],
    createdAt,
  });
  expect(JSON.parse((await call('memo_delete', { id })).text)).toEqual({ id, deleted: true });
  expect((await call('memo_read', { id })).isError).toBe(true);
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

test('rejects foreign Host and Origin headers and unknown paths', async () => {
  const status = async (path: string, headers: Record<string, string>) => {
    const req = request({ host: '127.0.0.1', port, path, method: 'POST', headers }).end();
    const [res] = await once(req, 'response');
    res.resume();
    return res.statusCode;
  };
  expect(await status('/mcp', { host: 'evil.example' })).toBe(403);
  expect(await status('/mcp', { origin: 'https://evil.example' })).toBe(403);
  expect(await status('/', {})).toBe(404);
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
  const broken = createHttpServer(new MemoStore(redis, randomCipher()), new ApiKeys(redis));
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
  const url = `http://127.0.0.1:${port}/backup`;
  const headers = { authorization: `Bearer ${apiKey}` };

  expect((await fetch(url)).status).toBe(401);
  expect((await fetch(url, { method: 'POST', headers })).status).toBe(405);
  const res = await fetch(url, { headers });
  expect(res.status).toBe(200);
  expect(res.headers.get('content-type')).toBe('application/x-ndjson');
  const text = await res.text();
  expect(parseBackup(text)).toHaveLength(1);
  expect(text).not.toContain('marker');
});
