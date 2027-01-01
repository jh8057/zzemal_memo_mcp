import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';

const KEY = `1:${randomBytes(32).toString('base64')}`;
const REQUIRED = { REDIS_URL: 'rediss://redis.invalid:6379', MEMO_ENCRYPTION_KEY: KEY };

/** Logs every deploy, one argument per line. Knows the address only once the function exists. */
const FAKE_AWS = `#!/usr/bin/env bash
case "$2 $3" in
  'deploy help') ;;
  deploy*) printf '%s\\n' "$@" '---' >> "$FAKE_DIR/deploys"; touch "$FAKE_DIR/exists" ;;
  get-web-function-endpoint*) [ -e "$FAKE_DIR/exists" ] && echo memo.invalid ;;
esac`;
/** Refuses the encryption keys while the file wrong-keys exists. */
const FAKE_NPM = `#!/usr/bin/env bash
if [ "$*" = 'run --silent check-keys' ] && [ -e "$FAKE_DIR/wrong-keys" ]; then
  echo 'the reason' >&2
  exit 1
fi`;
const FAKE_CURL = `#!/usr/bin/env bash
case "$*" in
  */healthz) printf ok ;;
  *) echo 'www-authenticate: Bearer resource_metadata="x"' ;;
esac`;

let directory: string;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'deploy-test-'));
  await mkdir(join(directory, 'bin'));
  await cp('scripts', join(directory, 'scripts'), { recursive: true });
  for (const file of ['package.json', 'package-lock.json']) await cp(file, join(directory, file));
  const programs = { aws: FAKE_AWS, curl: FAKE_CURL, npm: FAKE_NPM };
  for (const [name, script] of Object.entries(programs)) {
    await writeFile(join(directory, 'bin', name), script, { mode: 0o755 });
  }
});

afterEach(() => rm(directory, { recursive: true, force: true }));

/** Runs the script with this .env. Returns the arguments of each `aws lambda-web deploy`. */
async function deploy(env: Record<string, string>) {
  const lines = Object.entries(env).map(([name, value]) => `${name}=${value}\n`);
  await writeFile(join(directory, '.env'), lines.join(''));
  await rm(join(directory, 'deploys'), { force: true });
  const { status, stderr } = spawnSync('bash', [join(directory, 'scripts/deploy-lambda.sh')], {
    encoding: 'utf8',
    // Nothing else from this shell: its REDIS_URL would win over the one in .env.
    env: { PATH: `${join(directory, 'bin')}:${process.env.PATH}`, FAKE_DIR: directory },
  });
  const log = await readFile(join(directory, 'deploys'), 'utf8').catch(() => '');
  const deploys = log.split('---\n').slice(0, -1).map((entry) => entry.trimEnd().split('\n'));
  return { status, stderr, deploys };
}

/** The values given with one option, which can be repeated. */
function valuesOf(option: string, args: string[] = []): string[] {
  return args.filter((_, index) => args[index - 1] === option);
}

test('uploads the rate limit, and removes it once it is gone from .env', async () => {
  const first = await deploy({ ...REQUIRED, RATE_LIMIT_PER_MINUTE: '30' });
  expect(first).toMatchObject({ status: 0, stderr: '' });
  // The second one only adds the address, which is not known before.
  expect(first.deploys).toHaveLength(2);
  expect(valuesOf('--env', first.deploys[0])).toEqual(
    expect.arrayContaining([
      `REDIS_URL=${REQUIRED.REDIS_URL}`,
      `MEMO_ENCRYPTION_KEY=${KEY}`,
      'RATE_LIMIT_PER_MINUTE=30',
    ]),
  );
  // The AWS CLI refuses this option for a new function.
  expect(first.deploys.flat()).not.toContain('--unset-env');

  const changed = await deploy({ ...REQUIRED, RATE_LIMIT_PER_MINUTE: '60' });
  expect(changed.deploys).toHaveLength(1);
  expect(valuesOf('--env', changed.deploys[0])).toContain('RATE_LIMIT_PER_MINUTE=60');
  expect(valuesOf('--unset-env', changed.deploys[0])).toEqual(['MEMO_PREVIOUS_ENCRYPTION_KEY']);

  const removed = await deploy(REQUIRED);
  expect(removed.deploys).toHaveLength(1);
  expect(valuesOf('--env', removed.deploys[0]).join()).not.toContain('RATE_LIMIT_PER_MINUTE');
  expect(valuesOf('--unset-env', removed.deploys[0])).toEqual([
    'MEMO_PREVIOUS_ENCRYPTION_KEY',
    'RATE_LIMIT_PER_MINUTE',
  ]);
});

test('deploys nothing with a rate limit that the server would refuse', async () => {
  for (const value of ['0', '-1', '1.5', 'many', '1234567890']) {
    const { status, stderr, deploys } = await deploy({ ...REQUIRED, RATE_LIMIT_PER_MINUTE: value });
    expect(status).toBe(1);
    expect(stderr).toContain('RATE_LIMIT_PER_MINUTE');
    expect(deploys).toEqual([]);
  }
});

test('deploys nothing with encryption keys that the server would refuse', async () => {
  await writeFile(join(directory, 'wrong-keys'), '');
  const refused = await deploy(REQUIRED);
  expect(refused.status).toBe(1);
  expect(refused.stderr).toContain('the reason');
  expect(refused.deploys).toEqual([]);

  await rm(join(directory, 'wrong-keys'));
  expect(await deploy(REQUIRED)).toMatchObject({ status: 0, stderr: '' });
});
