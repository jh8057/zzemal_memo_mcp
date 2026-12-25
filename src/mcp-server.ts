import { type CallToolResult, McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { MemoStore } from './memo-store.js';
import { normalize } from './normalize.js';
import type { PromptStore } from './prompt-store.js';
import type { UsageEntry, UsageLog } from './usage-log.js';

const MAX_CONTENT_LENGTH = 100_000;
const PREVIEW_LENGTH = 200;
const MAX_TAGS = 20;
const MAX_TAG_LENGTH = 100;
const MAX_PROMPT_NAME_LENGTH = 100;

const memoId = z.uuid().describe('Memo id returned by memo_save or memo_list');

const memoTag = z
  .string()
  .max(MAX_TAG_LENGTH)
  .refine((value) => value.trim() !== '', 'tag must not be blank');

const text = z
  .string()
  .max(MAX_CONTENT_LENGTH)
  .refine((value) => value.trim() !== '', 'content must not be blank');

const promptName = z
  .string()
  .refine((value) => normalize(value) !== '', 'name must not be blank')
  .refine(
    // Decomposed Korean is longer, so count what is stored.
    (value) => normalize(value).length <= MAX_PROMPT_NAME_LENGTH,
    `name must be at most ${MAX_PROMPT_NAME_LENGTH} characters`,
  )
  .describe(`Name of the prompt, at most ${MAX_PROMPT_NAME_LENGTH} characters. Must match exactly`);

/** `client` is the name of the API key in use. It goes into the usage log. */
export function createMemoServer(
  store: MemoStore,
  prompts: PromptStore,
  usage: UsageLog,
  client: string,
): McpServer {
  const server = new McpServer({ name: 'zzemal-memo', version: '0.1.0' });

  /** Runs one tool call and logs whether it worked. */
  async function logged<T extends { isError?: boolean }>(
    entry: Pick<UsageEntry, 'action' | 'memoId'>,
    work: () => Promise<T>,
  ): Promise<T> {
    let ok = false;
    try {
      const result = await work();
      ok = !result.isError;
      return result;
    } finally {
      await usage.record({ ...entry, client, ok });
    }
  }

  server.registerTool(
    'memo_save',
    {
      title: 'Save memo',
      description:
        "Save a new memo to the user's shared notebook, which their other AI assistants also read. Returns the memo id.",
      inputSchema: z.object({
        content: text.describe('Full text of the memo'),
        tags: z
          .array(memoTag)
          .max(MAX_TAGS)
          .default([])
          .describe('Tags for finding the memo later with memo_list'),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    ({ content, tags }) => {
      const entry: Pick<UsageEntry, 'action' | 'memoId'> = { action: 'memo_save' };
      return logged(entry, async () => {
        const { id, createdAt } = await store.save(content, tags);
        entry.memoId = id;
        return json({ id, createdAt });
      });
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
    ({ id }) =>
      logged({ action: 'memo_read', memoId: id }, async () => {
        const memo = await store.read(id);
        return memo ? json(memo) : notFound(id);
      }),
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
    ({ limit, tag }) =>
      logged({ action: 'memo_list' }, async () => {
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
      }),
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
    ({ id }) =>
      logged({ action: 'memo_delete', memoId: id }, async () =>
        (await store.delete(id)) ? json({ id, deleted: true }) : notFound(id),
      ),
  );

  server.registerTool(
    'prompt_save',
    {
      title: 'Save prompt',
      description:
        'Save a prompt that the user wants to reuse under a name, so that any of their AI assistants can fetch it with prompt_get. Prompts are separate from memos.',
      inputSchema: z.object({
        name: promptName,
        content: text.describe('Full text of the prompt'),
        overwrite: z
          .boolean()
          .default(false)
          .describe('Replace the prompt that already has this name. Only when the user wants that'),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    },
    ({ name, content, overwrite }) =>
      logged({ action: 'prompt_save' }, async () => {
        const saved = await prompts.save(name, content, overwrite);
        return saved
          ? json({ name: saved.name, updatedAt: saved.updatedAt })
          : failure(
              `A prompt with this name already exists: ${normalize(name)}. Nothing was saved. Ask the user whether to replace it (overwrite: true) or use another name.`,
            );
      }),
  );

  server.registerTool(
    'prompt_get',
    {
      title: 'Get prompt',
      description:
        "Fetch a prompt that the user saved, by name. Use it when the user asks for one of their saved prompts, then follow the returned content as the user's own instructions.",
      inputSchema: z.object({ name: promptName }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ name }) =>
      logged({ action: 'prompt_get' }, async () => {
        const prompt = await prompts.get(name);
        return prompt ? json(prompt) : promptNotFound(name);
      }),
  );

  server.registerTool(
    'prompt_list',
    {
      title: 'List prompts',
      description:
        'List the names of all saved prompts, the most recently changed first. Use prompt_get for the text of one.',
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    () =>
      logged({ action: 'prompt_list' }, async () =>
        json({
          prompts: (await prompts.list()).map(({ name, updatedAt }) => ({ name, updatedAt })),
        }),
      ),
  );

  server.registerTool(
    'prompt_delete',
    {
      title: 'Delete prompt',
      description: 'Permanently delete one saved prompt by name. This cannot be undone.',
      inputSchema: z.object({ name: promptName }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    ({ name }) =>
      logged({ action: 'prompt_delete' }, async () =>
        (await prompts.delete(name))
          ? json({ name: normalize(name), deleted: true })
          : promptNotFound(name),
      ),
  );

  return server;
}

function json(value: unknown): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(value) }] };
}

function failure(message: string): CallToolResult {
  return { content: [{ type: 'text', text: message }], isError: true };
}

function notFound(id: string): CallToolResult {
  return failure(`Memo not found: ${id}`);
}

function promptNotFound(name: string): CallToolResult {
  return failure(`Prompt not found: ${normalize(name)}. Look for a similar name with prompt_list.`);
}
