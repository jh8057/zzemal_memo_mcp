import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  hostHeaderValidation,
  originValidation,
  toNodeHandler,
} from '@modelcontextprotocol/node';
import { type AuthInfo, createMcpHandler } from '@modelcontextprotocol/server';
import type { Access, ApiKeys, Permission } from './api-keys.js';
import { backupLines } from './backup-format.js';
import type { CardStore } from './card-store.js';
import { createMemoServer } from './mcp-server.js';
import type { MemoStore } from './memo-store.js';
import { createOAuthHttp } from './oauth-http.js';
import { isAccessToken, type OAuthStore } from './oauth-store.js';
import type { PromptStore } from './prompt-store.js';
import type { UsageLog } from './usage-log.js';

const LOCAL_HOSTS = ['localhost', '127.0.0.1', '[::1]'];

export interface HttpServerOptions {
  store: MemoStore;
  prompts: PromptStore;
  cards: CardStore;
  apiKeys: ApiKeys;
  oauth: OAuthStore;
  usage: UsageLog;
  /** Runs before every request that needs Redis. The answer is 503 when it fails. */
  ready?: () => Promise<void>;
  /**
   * Hostname that clients use to reach a deployed server. This computer's own names always work.
   * OAuth needs it, because the apps that use OAuth connect from the internet.
   */
  publicHost?: string;
}

/**
 * /healthz tells the host that the server is up. It does not ask Redis, because hosts call it every
 * few seconds and Upstash counts every command.
 * /mcp is a stateless MCP endpoint: every request gets a fresh MCP server.
 * /backup returns every memo, prompt and card, still encrypted.
 * Both need an API key with permission for that path. /mcp also takes the tokens of apps that signed in at the OAuth paths.
 */
export function createHttpServer({
  store,
  prompts,
  cards,
  apiKeys,
  oauth,
  usage,
  ready,
  publicHost,
}: HttpServerOptions): Server {
  const handleMcp = toNodeHandler(
    createMcpHandler(({ authInfo }) =>
      createMemoServer(store, prompts, cards, usage, {
        client: authInfo!.clientId,
        readOnly: !authInfo!.scopes.includes('full'),
      }),
    ),
  );
  // Without these, a web page could reach the local server through DNS rebinding.
  const allowedHosts = publicHost === undefined ? LOCAL_HOSTS : [...LOCAL_HOSTS, publicHost];
  const validateHost = hostHeaderValidation(allowedHosts);
  const validateOrigin = originValidation(allowedHosts);
  const oauthHttp =
    publicHost === undefined ? undefined : createOAuthHttp(publicHost, oauth, apiKeys);

  /** Takes an API key or an OAuth access token. */
  async function checkToken(token: string): Promise<Access> {
    if (!isAccessToken(token)) return apiKeys.check(token);
    const hash = await oauth.findApiKeyHash(token);
    return hash === null ? { status: 'unknown-key' } : apiKeys.checkHash(hash);
  }

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const path = req.url?.split('?')[0];
    if (path === '/healthz') {
      res.writeHead(200).end('ok');
      return;
    }
    if (!validateHost(req, res) || !validateOrigin(req, res)) return;
    await ready?.();
    if (await oauthHttp?.handle(req, res)) return;
    if (path !== '/mcp' && path !== '/backup') {
      res.writeHead(404).end();
      return;
    }
    const auth =
      path === '/mcp'
        ? await authorize(req, res, ['full', 'read-only'], checkToken, oauthHttp?.challenge)
        : await authorize(req, res, ['full', 'backup'], (apiKey) => apiKeys.check(apiKey));
    if (!auth) return;
    if (path === '/mcp') {
      await handleMcp(Object.assign(req, { auth }), res);
    } else if (req.method !== 'GET') {
      res.writeHead(405, { Allow: 'GET' }).end();
    } else {
      res.setHeader('Content-Type', 'application/x-ndjson');
      res.setHeader('Cache-Control', 'no-store');
      let ok = false;
      try {
        // On failure this drops the connection, so a partial backup never looks finished.
        await pipeline(Readable.from(backupLines(store, prompts, cards)), res);
        ok = true;
      } finally {
        await usage.record({ client: auth.clientId, action: 'backup', ok });
      }
    }
  }

  return createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      console.error(`http: ${error instanceof Error ? error.message : 'unknown error'}`);
      if (res.headersSent) res.destroy();
      else res.writeHead(503).end();
    });
  });
}

/**
 * Answers the request itself and returns null when the token is missing, wrong, over its limit or
 * has none of the permissions. The permission of the token becomes the only scope.
 */
async function authorize(
  req: IncomingMessage,
  res: ServerResponse,
  permissions: Permission[],
  check: (token: string) => Promise<Access>,
  challenge = 'Bearer',
): Promise<AuthInfo | null> {
  const token = /^Bearer +(\S+)$/i.exec(req.headers.authorization ?? '')?.[1];
  const access = token ? await check(token) : { status: 'unknown-key' as const };
  if (token && access.status === 'allowed') {
    if (permissions.includes(access.permission)) {
      return { token, clientId: access.name, scopes: [access.permission] };
    }
    res.writeHead(403).end();
  } else if (access.status === 'rate-limited') {
    res.writeHead(429, { 'Retry-After': access.retryAfterSeconds }).end();
  } else {
    res.writeHead(401, { 'WWW-Authenticate': challenge }).end();
  }
  return null;
}

/**
 * Where the server listens. Loopback unless the host asks otherwise, as the Dockerfile does.
 * AWS Lambda Web Functions choose the address themselves and pass it as "host:port".
 */
export function listenAddress(env: NodeJS.ProcessEnv): { host: string; port: number } {
  const lambda = env.AWS_LAMBDA_HTTP_ENDPOINT;
  if (!lambda) return { host: env.HOST || '127.0.0.1', port: Number(env.PORT ?? 3000) };
  const [, host, port] = /^\[?(.+?)\]?:(\d+)$/.exec(lambda) ?? [];
  if (!host || !port) throw new Error('AWS_LAMBDA_HTTP_ENDPOINT must look like "host:port"');
  return { host, port: Number(port) };
}

/** Parses PUBLIC_HOST. Undefined means that only this computer can use the server. */
export function parsePublicHost(value: string | undefined): string | undefined {
  if (!value) return undefined;
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(value)) {
    throw new Error('PUBLIC_HOST must be a hostname only, like "memo.example.com"');
  }
  return value.toLowerCase();
}
