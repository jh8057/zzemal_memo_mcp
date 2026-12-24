import type { Backup } from './backup-format.js';
import type { MemoStore } from './memo-store.js';
import type { PromptStore } from './prompt-store.js';

/** Writes nothing unless the configured keys can decrypt the whole backup. */
export async function restoreBackup(backup: Backup, store: MemoStore, prompts: PromptStore) {
  // Memos are checked by their own import, which runs before any prompt is written.
  prompts.checkRecords(backup.prompts);
  return {
    memos: await store.importRecords(backup.memos),
    prompts: await prompts.importRecords(backup.prompts),
  };
}
