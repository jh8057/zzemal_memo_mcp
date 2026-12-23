import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import {
  localhostHostValidation,
  localhostOriginValidation,
  toNodeHandler,
} from '@modelcontextprotocol/node';
import { createMcpHandler } from '@modelcontextprotocol/server';
import type { ApiKeys } from './api-keys.js';
import { createMemoServer } from './mcp-server.js';
import type { MemoStore } from './memo-store.js';

/** Stateless MCP endpoint at /mcp. Every request needs an API key and gets a fresh MCP server. */
export function createHttpServer(store: MemoStore, apiKeys: ApiKeys): Server {
  const handleMcp = toNodeHandler(createMcpHandler(() => createMemoServer(store)));
  // Without these, a web page could reach the local server through DNS rebinding.
  const validateHost = localhostHostValidation();
  const validateOrigin = localhostOriginValidation();

  async function handle(req: IncomingMessage, res: ServerResponse) {
    if (!validateHost(req, res) || !validateOrigin(req, res)) return;
    if (req.url?.split('?')[0] !== '/mcp') {
      res.writeHead(404).end();
      return;
    }
    if (await authorize(apiKeys, req, res)) await handleMcp(req, res);
  }

  return createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      console.error(`http: ${error instanceof Error ? error.message : 'unknown error'}`);
      if (res.headersSent) res.destroy();
      else res.writeHead(503).end();
    });
  });
}

/** Answers the request itself and returns false when the API key is missing, wrong or over its limit. */
async function authorize(apiKeys: ApiKeys, req: IncomingMessage, res: ServerResponse) {
  const apiKey = /^Bearer +(\S+)$/i.exec(req.headers.authorization ?? '')?.[1];
  const access = apiKey ? await apiKeys.check(apiKey) : { status: 'unknown-key' as const };
  if (access.status === 'allowed') return true;
  if (access.status === 'rate-limited') {
    res.writeHead(429, { 'Retry-After': access.retryAfterSeconds }).end();
  } else {
    res.writeHead(401, { 'WWW-Authenticate': 'Bearer' }).end();
  }
  return false;
}
