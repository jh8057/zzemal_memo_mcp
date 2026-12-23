import { createServer, type Server } from 'node:http';
import {
  localhostHostValidation,
  localhostOriginValidation,
  toNodeHandler,
} from '@modelcontextprotocol/node';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { createMemoServer } from './mcp-server.js';
import type { MemoStore } from './memo-store.js';

/** Stateless MCP endpoint at /mcp. Every request gets a fresh MCP server. */
export function createHttpServer(store: MemoStore): Server {
  const handleMcp = toNodeHandler(createMcpHandler(() => createMemoServer(store)));
  // Without these, a web page could reach the local server through DNS rebinding.
  const validateHost = localhostHostValidation();
  const validateOrigin = localhostOriginValidation();

  return createServer((req, res) => {
    if (!validateHost(req, res) || !validateOrigin(req, res)) return;
    if (req.url?.split('?')[0] !== '/mcp') {
      res.writeHead(404).end();
      return;
    }
    void handleMcp(req, res);
  });
}
