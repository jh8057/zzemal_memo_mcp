import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { createHttpServer } from '../src/http.js';
import { MemoStore } from '../src/memo-store.js';
import { connectTestRedis, randomCipher } from './helpers.js';

let db: Awaited<ReturnType<typeof connectTestRedis>>;
let http: Server;
let port: number;
let client: Client;

beforeEach(async () => {
  db = await connectTestRedis();
  http = createHttpServer(new MemoStore(db.redis, randomCipher(), { prefix: db.prefix }));
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  port = (http.address() as AddressInfo).port;
  client = new Client({ name: 'test', version: '0.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`)));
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
  expect(await db.keys()).toEqual([]);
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
