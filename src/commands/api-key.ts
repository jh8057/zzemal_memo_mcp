import { ApiKeys } from '../api-keys.js';
import { fail } from '../fail.js';
import { createRedis } from '../redis.js';

const USAGE = 'usage: api-key create <name> | list | revoke <name>';

async function main() {
  const [action, name, ...rest] = process.argv.slice(2);
  const valid =
    rest.length === 0 &&
    (action === 'list' ? name === undefined : ['create', 'revoke'].includes(action ?? '') && name);
  if (!valid) throw new Error(USAGE);

  const redis = createRedis(process.env.REDIS_URL ?? 'redis://127.0.0.1:6379');
  await redis.connect();
  const apiKeys = new ApiKeys(redis);

  if (action === 'create') {
    // The key alone goes to stdout, so it can be piped into a password manager.
    console.log(await apiKeys.create(name!));
    console.error('Store this key now. It cannot be shown again.');
  } else if (action === 'list') {
    for (const key of await apiKeys.list()) console.log(`${key.createdAt}  ${key.name}`);
  } else if (await apiKeys.revoke(name!)) {
    console.log(`revoked "${name}"`);
  } else {
    throw new Error(`no API key named "${name}"`);
  }
  await redis.close();
}

main().catch(fail);
