import type { Backup } from './backup-format.js';
import { CardStore } from './card-store.js';
import { checkKeys } from './key-check.js';
import type { MemoCipher } from './memo-cipher.js';
import { MemoStore } from './memo-store.js';
import { PromptStore } from './prompt-store.js';
import type { Redis } from './redis.js';

/** Writes nothing unless the configured keys can decrypt the whole backup. */
export async function restoreBackup(backup: Backup, redis: Redis, cipher: MemoCipher, prefix = '') {
  const store = new MemoStore(redis, cipher, { prefix });
  const prompts = new PromptStore(redis, cipher, { prefix });
  const cards = new CardStore(redis, cipher, { prefix });
  store.checkRecords(backup.memos);
  prompts.checkRecords(backup.prompts);
  cards.checkRecords(backup.cards);
  // Only now: an empty Redis remembers the first key it sees, and would then refuse the right one.
  await checkKeys(redis, cipher, prefix);
  return {
    memos: await store.importRecords(backup.memos),
    prompts: await prompts.importRecords(backup.prompts),
    cards: await cards.importRecords(backup.cards),
  };
}
