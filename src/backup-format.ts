import { z } from 'zod';

/**
 * A backup is newline-delimited JSON: a header line, one line per memo, one line per prompt, and a
 * last line with the number of memos and prompts together. The last line proves that the file was
 * not cut off. Memos and prompts stay encrypted. Backups from before prompts existed have none.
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

export interface Backup {
  memos: MemoRecord[];
  prompts: PromptRecord[];
}

export async function* backupLines(
  store: { exportRecords(): AsyncIterable<MemoRecord> },
  prompts: { exportRecords(): Promise<PromptRecord[]> },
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
  const backup: Backup = { memos: [], prompts: [] };
  for (let i = 1; i < lines.length - 1; i++) {
    const record = parseLine(z.union([memoRecord, promptRecord]), i);
    if ('nameHash' in record) backup.prompts.push(record);
    else backup.memos.push(record);
  }
  const found = backup.memos.length + backup.prompts.length;
  if (found !== count) {
    throw new Error(`backup should have ${count} memos and prompts but has ${found}`);
  }
  return backup;
}
