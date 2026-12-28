import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { GRADES, seoulDay } from './card-schedule.js';
import type { CardStore } from './card-store.js';
import { previewAround } from './search-text.js';
import {
  failure,
  json,
  type Logged,
  longText,
  MAX_TAGS,
  reportUnreadable,
  RULES_FIRST,
  shortText,
  UNREADABLE,
} from './tool-kit.js';
import type { UsageEntry } from './usage-log.js';

const MAX_TEXT_LENGTH = 20_000;
const MAX_IMPORT = 100;
const QUESTION_PREVIEW_LENGTH = 200;

/** Part of the description of the tools that add cards. */
const CHECK_FIRST =
  'First look through all pages of card_list without a deck. Leave out every question that means the same as an existing one, even in other words, and tell the user which ones you left out.';

const cardId = z.uuid().describe('Card id returned by card_due or card_save');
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

  server.registerTool(
    'card_due',
    {
      title: 'Cards to review',
      description: `${RULES_FIRST} Get the review cards that are due now, the longest overdue first. Use it when the user wants to review or study. It leaves out the model answers: ask one question at a time, let the user answer, and only then call card_read for the model answer to grade against. Record the result with card_grade. total counts every card that is due. ${UNREADABLE}`,
      inputSchema: z.object({
        deck: deckName.optional().describe('Only cards of exactly this deck (case-sensitive)'),
        limit: z.number().int().min(1).max(50).default(5).describe('Maximum number of cards'),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ deck, limit }) =>
      logged({ action: 'card_due' }, async () => {
        const due = await cards.due(limit, deck);
        return json({
          cards: due.cards.map(({ id, question, deck, tags }) => ({ id, question, deck, tags })),
          total: due.total,
          ...reportUnreadable(due.unreadable),
        });
      }),
  );

  server.registerTool(
    'card_list',
    {
      title: 'List review cards',
      description: `List all saved review cards, due or not, in no particular order. Use it to see which questions already exist before adding cards. It leaves out the model answers. When truncated is true, only the start of the question is shown. When nextCursor is present there are more cards: call again with it as cursor and the same deck. total counts all cards, or all of the deck. ${UNREADABLE}`,
      inputSchema: z.object({
        deck: deckName.optional().describe('Only cards of exactly this deck (case-sensitive)'),
        limit: z.number().int().min(1).max(200).default(100).describe('Maximum number of cards'),
        cursor: z
          .uuid('cursor must be a nextCursor returned by the same tool')
          .optional()
          .describe('nextCursor of the previous page. Omit for the first page'),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ deck, limit, cursor }) =>
      logged({ action: 'card_list' }, async () => {
        const page = await cards.list(limit, { deck, after: cursor });
        return json({
          cards: page.cards.map(({ id, question, deck, tags }) => {
            const { preview, truncated } = previewAround(question, [], QUESTION_PREVIEW_LENGTH);
            return { id, question: preview, ...(truncated ? { truncated } : {}), deck, tags };
          }),
          total: page.total,
          ...reportUnreadable(page.unreadable),
          // Left out of the JSON on the last page.
          nextCursor: page.next,
        });
      }),
  );

  server.registerTool(
    'card_stats',
    {
      title: 'Review statistics',
      description: `Show how the reviews are going: cards due now, days in a row with a review (always of all decks), and for each deck the number of cards, due cards and reviews and the share of reviews graded good (correctRate, 0 to 1). ${UNREADABLE}`,
      inputSchema: z.object({
        deck: deckName.optional().describe('Only cards of exactly this deck (case-sensitive)'),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ deck }) =>
      logged({ action: 'card_stats' }, async () => {
        const { unreadable, ...stats } = await cards.stats(deck);
        return json({ ...stats, ...reportUnreadable(unreadable) });
      }),
  );

  if (readOnly) return;

  server.registerTool(
    'card_save',
    {
      title: 'Save review card',
      description: `${RULES_FIRST} Save a question with its model answer as a card that the user will review by spaced repetition. ${CHECK_FIRST} Cards are separate from memos. The first review is due right away. A question can only be saved once.`,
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
    'card_import',
    {
      title: 'Save many review cards',
      description: `${RULES_FIRST} Save up to ${MAX_IMPORT} review cards at once, as card_save does for one. ${CHECK_FIRST} Cards whose question already exists are skipped. Returns how many were saved and skipped. If the call fails, repeat it with the same cards: none is saved twice.`,
      inputSchema: z.object({ cards: z.array(newCard).min(1).max(MAX_IMPORT) }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    ({ cards: list }) =>
      logged({ action: 'card_import' }, async () => json(await cards.saveAll(list))),
  );

  server.registerTool(
    'card_grade',
    {
      title: 'Grade review',
      description:
        'Record how well the user answered a review card that was due, and schedule its next review. Compare their answer with the model answer from card_read first. Each review counts once: when the card is not due, for example because another AI already graded it, nothing changes.',
      inputSchema: z.object({
        id: cardId,
        grade: z
          .enum(GRADES)
          .describe(
            'good (잘함): knew it. hard (애매): unsure or incomplete. again (모름): did not know it, comes back tomorrow',
          ),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    ({ id, grade }) =>
      logged({ action: 'card_grade', cardId: id }, async () => {
        const result = await cards.grade(id, grade);
        if (result.status === 'not-found') return notFound(id);
        if (result.status === 'not-due') {
          return failure(
            `Card ${id} is not due before ${seoulDay(new Date(result.due))}, so nothing was changed. It may have been graded already.`,
          );
        }
        const { due, reviews, correct } = result.progress;
        return json({ id, nextReview: seoulDay(new Date(due)), reviews, correct });
      }),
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
