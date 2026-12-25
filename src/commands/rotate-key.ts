import { CardStore } from '../card-store.js';
import { fail } from '../fail.js';
import { checkKeys } from '../key-check.js';
import { parseEncryptionKey } from '../memo-cipher.js';
import { MemoStore } from '../memo-store.js';
import { PromptStore } from '../prompt-store.js';
import { connectRedis } from '../redis.js';

async function main() {
  if (process.argv.length > 2) throw new Error('usage: rotate-key');
  const { MEMO_ENCRYPTION_KEY: current, MEMO_PREVIOUS_ENCRYPTION_KEY: previous } = process.env;
  if (!previous) throw new Error('MEMO_PREVIOUS_ENCRYPTION_KEY is not set');
  const cipher = parseEncryptionKey(current, previous);

  const redis = await connectRedis();
  await checkKeys(redis, cipher);
  const memos = await new MemoStore(redis, cipher).rotateKeys();
  const prompts = await new PromptStore(redis, cipher).rotateKeys();
  const cards = await new CardStore(redis, cipher).rotateKeys();
  console.log(
    `moved ${memos.rotated} memos, ${prompts.rotated} prompts and ${cards.rotated} cards ` +
      `to key version ${cipher.keyVersion}, ` +
      `skipped ${memos.skipped + prompts.skipped + cards.skipped} that needed no change`,
  );
  await redis.close();
}

main().catch(fail);
