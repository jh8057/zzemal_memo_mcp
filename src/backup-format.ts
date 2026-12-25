import { z } from 'zod';

/**
 * A backup is newline-delimited JSON: a header line, one line per memo, prompt and card, and a last
 * line with the number of them all together. The last line proves that the file was not cut off.
 * Everything stays encrypted. Backups from before prompts or cards existed have none.
 */
const header = z.object({ format: z.literal('zzemal-memo-backup'), version: z.literal(1) });
const footer = z.object({ end: z.literal(true), count: z.number().int() });

/** One memo as Redis stores it. Backups from before memos could be edited have no updatedAt. */
const memoRecord = z
  .object({
    id: z.uuid(),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime().optional(),
    keyVersion: z.number().int().positive(),
    tagHashes: z.array(z.string().regex(/^[0-9a-f]{64}$/)),
    data: z.base64(),
  })
  .transform((record) => ({ ...record, updatedAt: record.updatedAt ?? record.createdAt }));
export type MemoRecord = z.infer<typeof memoRecord>;

/** One prompt exactly as Redis stores it. */
const promptRecord = z.object({
  nameHash: z.string().regex(/^[0-9a-f]{64}$/),
  updatedAt: z.iso.datetime(),
  keyVersion: z.number().int().positive(),
  data: z.base64(),
});
export type PromptRecord = z.infer<typeof promptRecord>;

/** One review card as Redis stores it. */
const cardRecord = z.object({
  id: z.uuid(),
  createdAt: z.iso.datetime(),
  keyVersion: z.number().int().positive(),
  deckHash: z.string().regex(/^[0-9a-f]{64}$/).nullable(),
  questionHash: z.string().regex(/^[0-9a-f]{64}$/),
  progress: z.object({
    due: z.iso.datetime(),
    memory: z
      .object({
        lastReview: z.iso.date(),
        stability: z.number().positive(),
        difficulty: z.number().min(1).max(10),
      })
      .nullable(),
    reviews: z.number().int().nonnegative(),
    correct: z.number().int().nonnegative(),
  }),
  data: z.base64(),
});
export type CardRecord = z.infer<typeof cardRecord>;

export interface Backup {
  memos: MemoRecord[];
  prompts: PromptRecord[];
  cards: CardRecord[];
}

export async function* backupLines(
  store: { exportRecords(): AsyncIterable<MemoRecord> },
  prompts: { exportRecords(): Promise<PromptRecord[]> },
  cards: { exportRecords(): AsyncIterable<CardRecord> },
): AsyncGenerator<string> {
  const first: z.infer<typeof header> = { format: 'zzemal-memo-backup', version: 1 };
  yield `${JSON.stringify(first)}\n`;
  let count = 0;
  for await (const record of store.exportRecords()) {
    count++;
    yield `${JSON.stringify(record)}\n`;
  }
  for (const record of await prompts.exportRecords()) {
    count++;
    yield `${JSON.stringify(record)}\n`;
  }
  for await (const record of cards.exportRecords()) {
    count++;
    yield `${JSON.stringify(record)}\n`;
  }
  const last: z.infer<typeof footer> = { end: true, count };
  yield `${JSON.stringify(last)}\n`;
}

/** Throws unless the backup is complete and every line is valid. */
export function parseBackup(text: string): Backup {
  const lines = text.split('\n');
  if (lines.pop() !== '' || lines.length < 2) throw new Error('backup is empty or cut off');

  const parseLine = <T>(schema: z.ZodType<T>, index: number): T => {
    try {
      return schema.parse(JSON.parse(lines[index]!));
    } catch {
      throw new Error(`backup line ${index + 1} is not valid`);
    }
  };
  parseLine(header, 0);
  const { count } = parseLine(footer, lines.length - 1);
  const backup: Backup = { memos: [], prompts: [], cards: [] };
  for (let i = 1; i < lines.length - 1; i++) {
    const record = parseLine(z.union([memoRecord, promptRecord, cardRecord]), i);
    if ('nameHash' in record) backup.prompts.push(record);
    else if ('questionHash' in record) backup.cards.push(record);
    else backup.memos.push(record);
  }
  const found = backup.memos.length + backup.prompts.length + backup.cards.length;
  if (found !== count) {
    throw new Error(`backup should have ${count} entries but has ${found}`);
  }
  return backup;
}
