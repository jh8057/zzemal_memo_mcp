import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { CardStore } from './card-store.js';
import { failure, json, type Logged, longText, MAX_TAGS, shortText } from './tool-kit.js';
import type { UsageEntry } from './usage-log.js';

const MAX_TEXT_LENGTH = 20_000;

const cardId = z.uuid().describe('Card id returned by card_save');
const deckName = shortText('deck');

const newCard = z.object({
  question: longText('question', MAX_TEXT_LENGTH).describe('The question, without any hint of the answer'),
  answer: longText('answer', MAX_TEXT_LENGTH).describe('Model answer to grade the user against'),
  deck: deckName
    .optional()
    .describe('Name of the group of cards that this one belongs to, like "network" (case-sensitive)'),
  tags: z.array(shortText('tag')).max(MAX_TAGS).default([]).describe('Notes about the topic'),
});

/** Review cards: questions that the user learns by spaced repetition. */
export function registerCardTools(
  server: McpServer,
  cards: CardStore,
  logged: Logged,
  readOnly: boolean,
): void {
  server.registerTool(
    'card_read',
    {
      title: 'Read review card',
      description:
        'Read one review card by id: question, model answer and progress. During a review, call it only after the user has answered.',
      inputSchema: z.object({ id: cardId }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ id }) =>
      logged({ action: 'card_read', cardId: id }, async () => {
        const card = await cards.read(id);
        if (card === null) return notFound(id);
        const { progress, ...rest } = card;
        const { due, reviews, correct } = progress;
        return json({ ...rest, due, reviews, correct });
      }),
  );

  if (readOnly) return;

  server.registerTool(
    'card_save',
    {
      title: 'Save review card',
      description:
        'Save a question with its model answer as a card that the user will review by spaced repetition. Cards are separate from memos. The first review is due right away. A question can only be saved once.',
      inputSchema: newCard,
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    (card) => {
      const entry: Pick<UsageEntry, 'action' | 'cardId'> = { action: 'card_save' };
      return logged(entry, async () => {
        const result = await cards.save(card);
        if (result.status === 'duplicate') {
          return failure(`A card with this question already exists: ${result.id}. Nothing was saved.`);
        }
        const { id, createdAt } = result.card;
        entry.cardId = id;
        return json({ id, createdAt });
      });
    },
  );

  server.registerTool(
    'card_delete',
    {
      title: 'Delete review card',
      description: 'Permanently delete one review card and its progress by id. This cannot be undone.',
      inputSchema: z.object({ id: cardId }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    ({ id }) =>
      logged({ action: 'card_delete', cardId: id }, async () =>
        (await cards.delete(id)) ? json({ id, deleted: true }) : notFound(id),
      ),
  );
}

function notFound(id: string) {
  return failure(`Card not found: ${id}`);
}
