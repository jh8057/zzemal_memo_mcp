import { ApiKeys, type Permission } from '../api-keys.js';
import { fail } from '../fail.js';
import { connectRedis } from '../redis.js';

const USAGE = 'usage: api-key create <name> [--read-only | --backup] | list | revoke <name>';

const PERMISSIONS: Record<string, Permission> = { '--read-only': 'read-only', '--backup': 'backup' };

async function main() {
  const [action = '', name, option, ...rest] = process.argv.slice(2);
  const permission = option === undefined ? 'full' : PERMISSIONS[option];
  const valid =
    rest.length === 0 &&
    (action === 'list'
      ? name === undefined
      : action === 'create'
        ? name && permission
        : action === 'revoke' && name && option === undefined);
  if (!valid) throw new Error(USAGE);

  const redis = await connectRedis();
  const apiKeys = new ApiKeys(redis);

  if (action === 'create') {
    // The key alone goes to stdout, so it can be piped into a password manager.
    console.log(await apiKeys.create(name!, permission));
    console.error('Store this key now. It cannot be shown again.');
  } else if (action === 'list') {
    for (const key of await apiKeys.list()) {
      console.log(`${key.createdAt}  ${key.permission.padEnd(9)}  ${key.name}`);
    }
  } else if (await apiKeys.revoke(name!)) {
    console.log(`revoked "${name}"`);
  } else {
    throw new Error(`no API key named "${name}"`);
  }
  await redis.close();
}

main().catch(fail);
