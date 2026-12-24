import { fail } from '../fail.js';
import { parseEncryptionKey } from '../memo-cipher.js';
import { MemoStore } from '../memo-store.js';
import { connectRedis } from '../redis.js';

async function main() {
  if (process.argv.length > 2) throw new Error('usage: rotate-key');
  const { MEMO_ENCRYPTION_KEY: current, MEMO_PREVIOUS_ENCRYPTION_KEY: previous } = process.env;
  if (!previous) throw new Error('MEMO_PREVIOUS_ENCRYPTION_KEY is not set');
  const cipher = parseEncryptionKey(current, previous);

  const redis = await connectRedis();
  const { rotated, skipped } = await new MemoStore(redis, cipher).rotateKeys();
  console.log(
    `moved ${rotated} memos to key version ${cipher.keyVersion}, skipped ${skipped} that needed no change`,
  );
  await redis.close();
}

main().catch(fail);
