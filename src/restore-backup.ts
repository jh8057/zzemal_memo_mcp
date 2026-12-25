import type { Backup } from './backup-format.js';
import type { CardStore } from './card-store.js';
import type { MemoStore } from './memo-store.js';
import type { PromptStore } from './prompt-store.js';

/** Writes nothing unless the configured keys can decrypt the whole backup. */
export async function restoreBackup(
  backup: Backup,
  store: MemoStore,
  prompts: PromptStore,
  cards: CardStore,
) {
  // Memos are checked by their own import, which runs before anything else is written.
  prompts.checkRecords(backup.prompts);
  cards.checkRecords(backup.cards);
  return {
    memos: await store.importRecords(backup.memos),
    prompts: await prompts.importRecords(backup.prompts),
    cards: await cards.importRecords(backup.cards),
  };
}
