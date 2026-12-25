import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseBackup } from './backup-format.js';

const TIMEOUT_MS = 5 * 60 * 1000;

export interface BackupOptions {
  /** Address of the memo server, without a path. */
  serverUrl: string;
  apiKey: string;
  directory: string;
  now?: Date;
}

/** Downloads a backup into a new file. The file only appears once the backup is known to be complete. */
export async function downloadBackup({
  serverUrl,
  apiKey,
  directory,
  now = new Date(),
}: BackupOptions): Promise<{ file: string; memos: number; prompts: number; cards: number }> {
  const url = new URL('/backup', serverUrl);
  if (url.protocol !== 'https:' && !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
    throw new Error('the server address must use https, or the API key could be read on the way');
  }
  const res = await fetch(url, {
    headers: { authorization: `Bearer ${apiKey}` },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`the server answered ${res.status}`);
  const text = await res.text();
  const { memos, prompts, cards } = parseBackup(text);

  await mkdir(directory, { recursive: true, mode: 0o700 });
  // 2026-01-02T03:04:05.678Z -> 20260102T030405678Z
  const file = join(directory, `memos-${now.toISOString().replace(/[-:.]/g, '')}.ndjson`);
  const partial = `${file}.partial`;
  try {
    await writeFile(partial, text, { mode: 0o600, flush: true });
    await rename(partial, file);
  } catch (error) {
    await rm(partial, { force: true });
    throw error;
  }
  return { file, memos: memos.length, prompts: prompts.length, cards: cards.length };
}
