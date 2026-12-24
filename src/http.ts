import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  hostHeaderValidation,
  originValidation,
  toNodeHandler,
} from '@modelcontextprotocol/node';
import { type AuthInfo, createMcpHandler } from '@modelcontextprotocol/server';
import type { ApiKeys } from './api-keys.js';
import { backupLines } from './backup-format.js';
import { createMemoServer } from './mcp-server.js';
import type { MemoStore } from './memo-store.js';
import type { UsageLog } from './usage-log.js';

const LOCAL_HOSTS = ['localhost', '127.0.0.1', '[::1]'];

export interface HttpServerOptions {
  /** Hostname that clients use to reach a deployed server. This computer's own names always work. */
  publicHost?: string;
}

/**
 * /healthz tells the host that the server is up. It does not ask Redis, because hosts call it every
 * few seconds and Upstash counts every command.
 * /mcp is a stateless MCP endpoint: every request gets a fresh MCP server.
 * /backup returns every memo, still encrypted. These two need an API key.
 */
export function createHttpServer(
  store: MemoStore,
  apiKeys: ApiKeys,
  usage: UsageLog,
  { publicHost }: HttpServerOptions = {},
): Server {
  const handleMcp = toNodeHandler(
    createMcpHandler(({ authInfo }) => createMemoServer(store, usage, authInfo!.clientId)),
  );
  // Without these, a web page could reach the local server through DNS rebinding.
  const allowedHosts = publicHost === undefined ? LOCAL_HOSTS : [...LOCAL_HOSTS, publicHost];
  const validateHost = hostHeaderValidation(allowedHosts);
  const validateOrigin = originValidation(allowedHosts);

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const path = req.url?.split('?')[0];
    if (path === '/healthz') {
      res.writeHead(200).end('ok');
      return;
    }
    if (!validateHost(req, res) || !validateOrigin(req, res)) return;
    if (path !== '/mcp' && path !== '/backup') {
      res.writeHead(404).end();
      return;
    }
    const auth = await authorize(apiKeys, req, res);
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
        await pipeline(Readable.from(backupLines(store.exportRecords())), res);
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

/** Answers the request itself and returns null when the API key is missing, wrong or over its limit. */
async function authorize(
  apiKeys: ApiKeys,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<AuthInfo | null> {
  const apiKey = /^Bearer +(\S+)$/i.exec(req.headers.authorization ?? '')?.[1];
  const access = apiKey ? await apiKeys.check(apiKey) : { status: 'unknown-key' as const };
  if (apiKey && access.status === 'allowed') {
    return { token: apiKey, clientId: access.name, scopes: [] };
  }
  if (access.status === 'rate-limited') {
    res.writeHead(429, { 'Retry-After': access.retryAfterSeconds }).end();
  } else {
    res.writeHead(401, { 'WWW-Authenticate': 'Bearer' }).end();
  }
  return null;
}

/** Parses PUBLIC_HOST. Undefined means that only this computer can use the server. */
export function parsePublicHost(value: string | undefined): string | undefined {
  if (!value) return undefined;
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(value)) {
    throw new Error('PUBLIC_HOST must be a hostname only, like "memo.example.com"');
  }
  return value.toLowerCase();
}
