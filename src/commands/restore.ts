import { readFile } from 'node:fs/promises';
import { parseBackup } from '../backup-format.js';
import { fail } from '../fail.js';
import { parseEncryptionKey } from '../memo-cipher.js';
import { MemoStore } from '../memo-store.js';
import { createRedis } from '../redis.js';

async function main() {
  const [file, ...rest] = process.argv.slice(2);
  if (!file || rest.length > 0) throw new Error('usage: restore <backup file>');
  const cipher = parseEncryptionKey(
    process.env.MEMO_ENCRYPTION_KEY,
    process.env.MEMO_PREVIOUS_ENCRYPTION_KEY,
  );
  const records = parseBackup(await readFile(file, 'utf8'));

  const redis = createRedis(process.env.REDIS_URL ?? 'redis://127.0.0.1:6379');
  await redis.connect();
  const { restored, skipped } = await new MemoStore(redis, cipher).importRecords(records);
  console.log(`restored ${restored} memos, skipped ${skipped} that already exist`);
  await redis.close();
}

main().catch(fail);
