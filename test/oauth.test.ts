import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  Client,
  type OAuthClientInformationMixed,
  type OAuthClientProvider,
  type OAuthTokens,
  StreamableHTTPClientTransport,
  UnauthorizedError,
} from '@modelcontextprotocol/client';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { ApiKeys } from '../src/api-keys.js';
import { CardStore } from '../src/card-store.js';
import { createHttpServer } from '../src/http.js';
import { MemoStore } from '../src/memo-store.js';
import { OAuthStore } from '../src/oauth-store.js';
import { PromptStore } from '../src/prompt-store.js';
import { UsageLog } from '../src/usage-log.js';
import { connectTestRedis, randomCipher } from './helpers.js';

const ISSUER = 'https://memo.example';
const CLAUDE = 'https://claude.ai/api/mcp/auth_callback';
const CHATGPT = 'https://chatgpt.com/connector_platform_oauth_redirect';
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

let db: Awaited<ReturnType<typeof connectTestRedis>>;
let http: Server;
let local: string;
let apiKeys: ApiKeys;
let apiKey: string;
let usage: UsageLog;
let time: number;

beforeEach(async () => {
  db = await connectTestRedis();
  const { redis, prefix } = db;
  time = Date.now();
  apiKeys = new ApiKeys(redis, { prefix, requestsPerMinute: 100 });
  apiKey = await apiKeys.create('chatgpt');
  usage = new UsageLog(redis, { prefix });
  const cipher = randomCipher();
  http = createHttpServer({
    store: new MemoStore(redis, cipher, { prefix }),
    prompts: new PromptStore(redis, cipher, { prefix }),
    cards: new CardStore(redis, cipher, { prefix }),
    apiKeys,
    oauth: new OAuthStore(redis, { prefix, now: () => new Date(time) }),
    usage,
    publicHost: 'memo.example',
  });
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  local = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
});

afterEach(async () => {
  http.closeAllConnections();
  http.close();
  await db.close();
});

/** Sends requests for the public address to the test server, as the HTTPS proxy in front of it would. */
const publicFetch = (url: string | URL, init?: RequestInit) =>
  fetch(String(url).replace(ISSUER, local), { redirect: 'manual', ...init });

const form = (values: Record<string, string>) => ({
  method: 'POST',
  body: new URLSearchParams(values),
});

async function register(redirectUris: unknown) {
  return publicFetch(`${ISSUER}/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ redirect_uris: redirectUris, client_name: 'test' }),
  });
}

/** What an app keeps while the user signs in. */
async function startSignIn(redirectUri = CLAUDE) {
  const { client_id: clientId } = await (await register([redirectUri])).json();
  const verifier = randomBytes(32).toString('base64url');
  const params: Record<string, string> = {
    response_type: 'code',
    client_id: clientId,
    redirect_uri: redirectUri,
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
    state: 'a&b=c',
    resource: `${ISSUER}/mcp`,
  };
  return { clientId, verifier, params };
}

const authorizeUrl = (params: Record<string, string>) =>
  `${ISSUER}/authorize?${new URLSearchParams(params)}`;

/** Where the browser is sent, with its query. */
const redirectOf = (res: Response) => {
  expect(res.status).toBe(303);
  return new URL(res.headers.get('location')!);
};

async function approve(params: Record<string, string>, key = apiKey) {
  const res = await publicFetch(authorizeUrl(params), form({ api_key: key }));
  return redirectOf(res).searchParams.get('code')!;
}

const token = (values: Record<string, string>) => publicFetch(`${ISSUER}/token`, form(values));

async function signIn(key = apiKey) {
  const { clientId, verifier, params } = await startSignIn();
  const res = await token({
    grant_type: 'authorization_code',
    client_id: clientId,
    code: await approve(params, key),
    code_verifier: verifier,
    redirect_uri: params.redirect_uri!,
    resource: `${ISSUER}/mcp`,
  });
  expect(res.status).toBe(200);
  expect(res.headers.get('cache-control')).toBe('no-store');
  return { clientId, tokens: (await res.json()) as OAuthTokens };
}

const refresh = (clientId: string, refreshToken: string) =>
  token({ grant_type: 'refresh_token', client_id: clientId, refresh_token: refreshToken });

async function mcpStatus(accessToken: string, path = '/mcp') {
  const res = await publicFetch(`${ISSUER}${path}`, {
    method: path === '/mcp' ? 'POST' : 'GET',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${accessToken}`,
    },
    ...(path === '/mcp'
      ? { body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) }
      : {}),
  });
  await res.text();
  return res.status;
}

test('an MCP client finds everything by itself, signs in, and refreshes its token', async () => {
  let clientInfo: OAuthClientInformationMixed | undefined;
  let tokens: OAuthTokens | undefined;
  let verifier = '';
  let signInPage: URL | undefined;
  const authProvider: OAuthClientProvider = {
    redirectUrl: CHATGPT,
    clientMetadata: { redirect_uris: [CHATGPT], client_name: 'ChatGPT' },
    state: () => 'state-1',
    clientInformation: () => clientInfo,
    saveClientInformation: (info) => void (clientInfo = info),
    tokens: () => tokens,
    saveTokens: (saved) => void (tokens = saved),
    redirectToAuthorization: (url) => void (signInPage = url),
    saveCodeVerifier: (value) => void (verifier = value),
    codeVerifier: () => verifier,
  };
  const connect = async () => {
    const transport = new StreamableHTTPClientTransport(new URL(`${ISSUER}/mcp`), {
      authProvider,
      fetch: publicFetch,
    });
    const client = new Client({ name: 'test', version: '0.0.0' });
    return { transport, client, connected: client.connect(transport) };
  };

  const first = await connect();
  await expect(first.connected).rejects.toThrow(UnauthorizedError);
  const page = await publicFetch(signInPage!);
  expect(page.status).toBe(200);
  expect(await page.text()).toContain('ChatGPT에 메모장을 연결할까요?');
  const back = redirectOf(await publicFetch(signInPage!, form({ api_key: apiKey })));
  expect(back.origin + back.pathname).toBe(CHATGPT);
  expect(back.searchParams.get('state')).toBe('state-1');
  await first.transport.finishAuth(back.searchParams);

  const second = await connect();
  await second.connected;
  await second.client.callTool({ name: 'memo_save', arguments: { content: 'memo' } });
  expect((await usage.list(1))[0]).toMatchObject({ client: 'chatgpt', action: 'memo_save', ok: true });

  const firstToken = tokens!.access_token;
  time += 61 * MINUTE;
  await second.client.callTool({ name: 'memo_list', arguments: {} });
  expect(tokens!.access_token).not.toBe(firstToken);
  await second.client.close();
});

test('an app gets the permission of the key it signed in with', async () => {
  const tools = async (accessToken: string) => {
    const res = await publicFetch(`${ISSUER}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    return res.text();
  };
  const full = await signIn();
  expect(await tools(full.tokens.access_token)).toContain('memo_delete');
  const reader = await signIn(await apiKeys.create('reader', 'read-only'));
  const seen = await tools(reader.tokens.access_token);
  expect(seen).toContain('memo_read');
  expect(seen).not.toContain('memo_delete');

  const { params } = await startSignIn();
  const backupKey = await apiKeys.create('mac-mini', 'backup');
  const refused = await publicFetch(authorizeUrl(params), form({ api_key: backupKey }));
  expect(refused.status).toBe(403);
  expect(await refused.text()).toContain('백업용 키로는 연결할 수 없습니다');
});

test('points apps from a 401 to the sign-in', async () => {
  const res = await publicFetch(`${ISSUER}/mcp`, { method: 'POST' });
  expect(res.status).toBe(401);
  const metadataUrl = `${ISSUER}/.well-known/oauth-protected-resource/mcp`;
  expect(res.headers.get('www-authenticate')).toBe(
    `Bearer resource_metadata="${metadataUrl}", scope="memo"`,
  );
  expect(await (await publicFetch(metadataUrl)).json()).toMatchObject({
    resource: `${ISSUER}/mcp`,
    authorization_servers: [ISSUER],
  });
  expect((await publicFetch(`${ISSUER}/token`)).status).toBe(405);
});

test('registers only the addresses of Claude and ChatGPT, and stores nothing for it', async () => {
  const before = await db.keys();
  for (const uri of [CLAUDE, CHATGPT, 'https://chatgpt.com/connector/oauth/aB3_-x']) {
    expect((await register([uri])).status).toBe(201);
  }
  for (const uris of [
    ['https://evil.example/cb'],
    [CLAUDE, 'https://evil.example/cb'],
    [`${CLAUDE}/../../evil`],
    [`${CLAUDE}\n`],
    ['https://claude.ai.evil.example/api/mcp/auth_callback'],
    ['https://claude.ai@evil.example/api/mcp/auth_callback'],
    ['https://chatgpt.com/connector/oauth/../../evil'],
    ['http://claude.ai/api/mcp/auth_callback'],
    [],
    'nope',
    undefined,
  ]) {
    expect((await register(uris)).status).toBe(400);
  }
  expect(await db.keys()).toEqual(before);
});

test('never redirects to an address that was not registered', async () => {
  const { params } = await startSignIn();
  const evil = 'https://evil.example/cb';
  const forged = Buffer.from(JSON.stringify([evil])).toString('base64url');
  const changes: Record<string, string>[] = [
    { redirect_uri: evil },
    { redirect_uri: evil, client_id: forged },
    { redirect_uri: CHATGPT },
    { client_id: 'nope' },
    { client_id: '' },
  ];
  for (const change of changes) {
    const url = authorizeUrl({ ...params, ...change });
    for (const init of [undefined, form({ api_key: apiKey })]) {
      const res = await publicFetch(url, init);
      expect(res.status).toBe(400);
      expect(res.headers.get('location')).toBeNull();
    }
  }
});

test('tells the app what is wrong with its request', async () => {
  const { params } = await startSignIn();
  for (const [change, error] of [
    [{ response_type: 'token' }, 'unsupported_response_type'],
    [{ code_challenge: '' }, 'invalid_request'],
    [{ code_challenge_method: 'plain' }, 'invalid_request'],
    [{ resource: 'https://other.example/mcp' }, 'invalid_target'],
  ] as const) {
    const back = redirectOf(await publicFetch(authorizeUrl({ ...params, ...change })));
    expect(back.origin + back.pathname).toBe(CLAUDE);
    expect(back.searchParams.get('error')).toBe(error);
    expect(back.searchParams.get('state')).toBe('a&b=c');
    expect(back.searchParams.get('iss')).toBe(ISSUER);
  }
});

test('the sign-in page needs a valid API key and cannot be framed or sent from another site', async () => {
  const { params } = await startSignIn();
  const url = authorizeUrl(params);
  const page = await publicFetch(url);
  expect(page.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
  expect(page.headers.get('cache-control')).toBe('no-store');

  for (const key of ['', 'wrong']) {
    const res = await publicFetch(url, form({ api_key: key }));
    expect(res.status).toBe(403);
    expect(await res.text()).toContain('API 키가 맞지 않습니다');
  }
  const foreign = { ...form({ api_key: apiKey }), headers: { origin: 'https://evil.example' } };
  expect((await publicFetch(url, foreign)).status).toBe(403);
  expect((await publicFetch(url, form({ api_key: 'x'.repeat(20_000) }))).status).toBe(413);
  // Pasting often adds a space or a line break.
  expect(await approve(params, ` ${apiKey}\n`)).toBeTruthy();
});

test('a code works once, and only for the app that asked for it', async () => {
  const { clientId, verifier, params } = await startSignIn();
  const good = {
    grant_type: 'authorization_code',
    client_id: clientId,
    code_verifier: verifier,
    redirect_uri: CLAUDE,
  };
  for (const change of [
    { code_verifier: randomBytes(32).toString('base64url') },
    { redirect_uri: CHATGPT },
    { client_id: (await startSignIn(CHATGPT)).clientId },
    { code: 'nope' },
  ]) {
    const res = await token({ ...good, code: await approve(params), ...change });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'invalid_grant' });
  }

  const code = await approve(params);
  const results = await Promise.all([token({ ...good, code }), token({ ...good, code })]);
  expect(results.map((res) => res.status).sort()).toEqual([200, 400]);
  for (const key of (await db.keys()).filter((name) => name.includes(':oauth:'))) {
    expect(await db.redis.ttl(key)).toBeGreaterThan(0);
  }
});

test('refuses incomplete token requests and ones for another server', async () => {
  const { clientId, tokens } = await signIn();
  const good = { grant_type: 'refresh_token', client_id: clientId, refresh_token: tokens.refresh_token! };
  for (const [values, error] of [
    [{}, 'invalid_request'],
    [{ ...good, client_id: '' }, 'invalid_request'],
    [{ ...good, refresh_token: '' }, 'invalid_request'],
    [{ ...good, grant_type: 'password' }, 'unsupported_grant_type'],
    [{ ...good, grant_type: 'authorization_code' }, 'invalid_request'],
    [{ ...good, resource: 'https://other.example/mcp' }, 'invalid_target'],
  ] as const) {
    const res = await token(values);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error });
  }
  expect((await refresh(clientId, tokens.refresh_token!)).status).toBe(200);
});

test('an access token opens only /mcp, for one hour', async () => {
  const { tokens } = await signIn();
  expect(await mcpStatus(tokens.access_token)).toBe(200);
  expect(await mcpStatus(tokens.access_token, '/backup')).toBe(401);
  expect(await mcpStatus(tokens.refresh_token!)).toBe(401);
  expect(await mcpStatus(`${tokens.access_token}x`)).toBe(401);
  time += 61 * MINUTE;
  expect(await mcpStatus(tokens.access_token)).toBe(401);
});

test('a refresh can be repeated for a few minutes, but later reuse ends the connection', async () => {
  const { clientId, tokens } = await signIn();
  const first = tokens.refresh_token!;
  const next = (await (await refresh(clientId, first)).json()) as OAuthTokens;
  time += 5 * MINUTE;
  const again = (await (await refresh(clientId, first)).json()) as OAuthTokens;
  expect(await mcpStatus(next.access_token)).toBe(200);
  expect(await mcpStatus(again.access_token)).toBe(200);

  time += 6 * MINUTE;
  const reused = await refresh(clientId, first);
  expect(reused.status).toBe(400);
  expect(await reused.json()).toEqual({ error: 'invalid_grant' });
  expect(await mcpStatus(again.access_token)).toBe(401);
  expect((await refresh(clientId, again.refresh_token!)).status).toBe(400);
});

test('a connection lasts while it is used, and leaves no expired tokens behind', async () => {
  let { clientId, tokens } = await signIn();
  for (let i = 0; i < 3; i++) {
    time += 80 * DAY;
    const res = await refresh(clientId, tokens.refresh_token!);
    expect(res.status).toBe(200);
    tokens = (await res.json()) as OAuthTokens;
  }
  const [grant] = (await db.keys()).filter((key) => key.includes(':oauth:grant:'));
  // clientId, apiKeyHash, the new pair, and the refresh token that was just used.
  expect(Object.keys(await db.redis.hGetAll(grant!))).toHaveLength(5);
  time += 91 * DAY;
  expect((await refresh(clientId, tokens.refresh_token!)).status).toBe(400);
});

test('revoking the API key cuts off the app', async () => {
  const { clientId, tokens } = await signIn();
  await apiKeys.revoke('chatgpt');
  expect(await mcpStatus(tokens.access_token)).toBe(401);
  const res = await refresh(clientId, tokens.refresh_token!);
  expect(res.status).toBe(400);
  expect(await res.json()).toEqual({ error: 'invalid_grant' });
});

test('Redis never sees a code or token', async () => {
  const { params } = await startSignIn();
  const code = await approve(params);
  const { tokens } = await signIn();
  const dump = await db.dump();
  expect(dump).toContain(':oauth:code:');
  for (const value of [code, tokens.access_token, tokens.refresh_token!, apiKey]) {
    expect(dump).not.toContain(value);
    expect(dump).not.toContain(value.split('.').at(-1));
  }
});
