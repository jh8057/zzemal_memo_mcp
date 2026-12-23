import { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { MemoStore } from './memo-store.js';

const MAX_CONTENT_LENGTH = 100_000;
const PREVIEW_LENGTH = 200;
const MAX_TAGS = 20;
const MAX_TAG_LENGTH = 100;

const memoId = z.uuid().describe('Memo id returned by memo_save or memo_list');

const memoTag = z
  .string()
  .max(MAX_TAG_LENGTH)
  .refine((value) => value.trim() !== '', 'tag must not be blank');

export function createMemoServer(store: MemoStore): McpServer {
  const server = new McpServer({ name: 'zzemal-memo', version: '0.1.0' });

  server.registerTool(
    'memo_save',
    {
      title: 'Save memo',
      description:
        "Save a new memo to the user's shared notebook, which their other AI assistants also read. Returns the memo id.",
      inputSchema: z.object({
        content: z
          .string()
          .max(MAX_CONTENT_LENGTH)
          .refine((value) => value.trim() !== '', 'content must not be blank')
          .describe('Full text of the memo'),
        tags: z
          .array(memoTag)
          .max(MAX_TAGS)
          .default([])
          .describe('Tags for finding the memo later with memo_list'),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    async ({ content, tags }) => {
      const { id, createdAt } = await store.save(content, tags);
      return json({ id, createdAt });
    },
  );

  server.registerTool(
    'memo_read',
    {
      title: 'Read memo',
      description: 'Read the full text and tags of one memo by id.',
      inputSchema: z.object({ id: memoId }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ id }) => {
      const memo = await store.read(id);
      return memo ? json(memo) : notFound(id);
    },
  );

  server.registerTool(
    'memo_list',
    {
      title: 'List memos',
      description:
        'List memos, newest first, with the tags and a short preview of each. Pass tag to get only the memos with exactly that tag. When truncated is true, use memo_read for the full text.',
      inputSchema: z.object({
        limit: z.number().int().min(1).max(100).default(20).describe('Maximum number of memos'),
        tag: memoTag.optional().describe('Only memos with exactly this tag (case-sensitive)'),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ limit, tag }) => {
      const memos = await store.list(limit, tag);
      return json({
        memos: memos.map(({ id, content, tags, createdAt }) => {
          // Split by code point so that an emoji is never cut in half.
          const characters = Array.from(content);
          return {
            id,
            createdAt,
            tags,
            preview: characters.slice(0, PREVIEW_LENGTH).join(''),
            truncated: characters.length > PREVIEW_LENGTH,
          };
        }),
      });
    },
  );

  server.registerTool(
    'memo_delete',
    {
      title: 'Delete memo',
      description: 'Permanently delete one memo by id. This cannot be undone.',
      inputSchema: z.object({ id: memoId }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ id }) => ((await store.delete(id)) ? json({ id, deleted: true }) : notFound(id)),
  );

  return server;
}

function json(value: unknown) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(value) }] };
}

function notFound(id: string) {
  return { content: [{ type: 'text' as const, text: `Memo not found: ${id}` }], isError: true };
}
