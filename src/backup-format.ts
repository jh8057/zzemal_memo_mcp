import { z } from 'zod';

/**
 * A backup is newline-delimited JSON: a header line, one line per memo, and a last line with the
 * memo count. The last line proves that the file was not cut off. Memos stay encrypted.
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

export async function* backupLines(records: AsyncIterable<MemoRecord>): AsyncGenerator<string> {
  const first: z.infer<typeof header> = { format: 'zzemal-memo-backup', version: 1 };
  yield `${JSON.stringify(first)}\n`;
  let count = 0;
  for await (const record of records) {
    count++;
    yield `${JSON.stringify(record)}\n`;
  }
  const last: z.infer<typeof footer> = { end: true, count };
  yield `${JSON.stringify(last)}\n`;
}

/** Throws unless the backup is complete and every line is valid. */
export function parseBackup(text: string): MemoRecord[] {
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
  const records = lines.slice(1, -1).map((_, i) => parseLine(memoRecord, i + 1));
  if (records.length !== count) {
    throw new Error(`backup should have ${count} memos but has ${records.length}`);
  }
  return records;
}
