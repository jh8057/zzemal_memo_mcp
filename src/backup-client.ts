import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseBackup } from './backup-format.js';

const TIMEOUT_MS = 5 * 60 * 1000;

export interface BackupOptions {
  /** Address of the memo server, without a path. */
  serverUrl: string;
  apiKey: string;
  directory: string;
  now?: Date;
  /** How long to wait before each new attempt when the server cannot be reached. No retries by default. */
  retryDelaysMs?: number[];
}

/** A failure that can go away by itself, such as no network right after this computer woke up. */
class TemporaryError extends Error {}

/** Downloads a backup into a new file. The file only appears once the backup is known to be complete. */
export async function downloadBackup({
  serverUrl,
  apiKey,
  directory,
  now = new Date(),
  retryDelaysMs = [],
}: BackupOptions): Promise<{ file: string; memos: number; prompts: number; cards: number }> {
  const url = new URL('/backup', serverUrl);
  if (url.protocol !== 'https:' && !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
    throw new Error('the server address must use https, or the API key could be read on the way');
  }
  const text = await fetchWithRetries(url, apiKey, retryDelaysMs);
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

async function fetchWithRetries(url: URL, apiKey: string, delaysMs: number[]): Promise<string> {
  for (const delayMs of delaysMs) {
    try {
      return await fetchBackup(url, apiKey);
    } catch (error) {
      if (!(error instanceof TemporaryError)) throw error;
      console.error(`${error.message}, trying again in ${delayMs / 1000} seconds`);
      await sleep(delayMs);
    }
  }
  return fetchBackup(url, apiKey);
}

async function fetchBackup(url: URL, apiKey: string): Promise<string> {
  const headers = new Headers({ authorization: `Bearer ${apiKey}` });
  let res: Response;
  let text: string;
  try {
    res = await fetch(url, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
    text = await res.text();
  } catch (error) {
    // fetch only says "fetch failed" or "terminated". The reason, like ENOTFOUND, is in the cause.
    const { name, cause } = error as Error & { cause?: { code?: string } };
    throw new TemporaryError(`could not download from the server (${cause?.code ?? name})`);
  }
  if (res.ok) return text;
  const message = `the server answered ${res.status}`;
  // Anything else, like a wrong API key, stays wrong.
  if (res.status >= 500 || res.status === 429) throw new TemporaryError(message);
  throw new Error(message);
}
