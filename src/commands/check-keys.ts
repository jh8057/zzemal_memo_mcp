import { fail } from '../fail.js';
import { verifyKeys } from '../key-check.js';
import { parseEncryptionKey } from '../memo-cipher.js';
import { connectRedis } from '../redis.js';

/** Fails when the server would refuse to start with these encryption keys. Writes nothing. */
async function main() {
  if (process.argv.length > 2) throw new Error('usage: check-keys');
  const cipher = parseEncryptionKey(
    process.env.MEMO_ENCRYPTION_KEY,
    process.env.MEMO_PREVIOUS_ENCRYPTION_KEY,
  );
  const redis = await connectRedis();
  await verifyKeys(redis, cipher);
  await redis.close();
}

main().catch(fail);
