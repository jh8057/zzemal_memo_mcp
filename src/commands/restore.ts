import { readFile } from 'node:fs/promises';
import { parseBackup } from '../backup-format.js';
import { CardStore } from '../card-store.js';
import { fail } from '../fail.js';
import { checkKeys } from '../key-check.js';
import { parseEncryptionKey } from '../memo-cipher.js';
import { MemoStore } from '../memo-store.js';
import { PromptStore } from '../prompt-store.js';
import { connectRedis } from '../redis.js';
import { restoreBackup } from '../restore-backup.js';

async function main() {
  const [file, ...rest] = process.argv.slice(2);
  if (!file || rest.length > 0) throw new Error('usage: restore <backup file>');
  const cipher = parseEncryptionKey(
    process.env.MEMO_ENCRYPTION_KEY,
    process.env.MEMO_PREVIOUS_ENCRYPTION_KEY,
  );
  const backup = parseBackup(await readFile(file, 'utf8'));

  const redis = await connectRedis();
  await checkKeys(redis, cipher);
  const { memos, prompts, cards } = await restoreBackup(
    backup,
    new MemoStore(redis, cipher),
    new PromptStore(redis, cipher),
    new CardStore(redis, cipher),
  );
  console.log(`restored ${memos.restored} memos, skipped ${memos.skipped} that already exist`);
  console.log(`restored ${prompts.restored} prompts, skipped ${prompts.skipped} that already exist`);
  console.log(`restored ${cards.restored} cards, skipped ${cards.skipped} that already exist`);
  await redis.close();
}

main().catch(fail);
