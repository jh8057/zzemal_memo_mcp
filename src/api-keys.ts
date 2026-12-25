import { createHash, randomBytes } from 'node:crypto';
import type { Redis } from './redis.js';

const WINDOW_SECONDS = 60;

/**
 * full: everything. read-only: only the MCP tools that change nothing, and no backup.
 * backup: only the backup, which is encrypted.
 */
export type Permission = 'full' | 'read-only' | 'backup';

export interface ApiKeyInfo {
  name: string;
  createdAt: string;
  permission: Permission;
}

export type Access =
  | { status: 'allowed'; name: string; permission: Permission }
  | { status: 'unknown-key' }
  | { status: 'rate-limited'; retryAfterSeconds: number };

export interface ApiKeysOptions {
  /** Prepended to every Redis key. Tests use it to stay out of real data. */
  prefix?: string;
  requestsPerMinute?: number;
  now?: () => Date;
}

/**
 * Redis layout:
 *   {prefix}apikeys                  hash    field = SHA-256 of the key, value = JSON of ApiKeyInfo
 *   {prefix}rate:{key hash}:{minute} string  number of requests in that minute, expires by itself
 */
export class ApiKeys {
  readonly #redis: Redis;
  readonly #prefix: string;
  readonly #requestsPerMinute: number;
  readonly #now: () => Date;

  constructor(
    redis: Redis,
    { prefix = '', requestsPerMinute = 120, now = () => new Date() }: ApiKeysOptions = {},
  ) {
    this.#redis = redis;
    this.#prefix = prefix;
    this.#requestsPerMinute = requestsPerMinute;
    this.#now = now;
  }

  /** Returns the key itself. It is not stored, so this is the only time it can be shown. */
  async create(name: string, permission: Permission = 'full'): Promise<string> {
    if (!/^[A-Za-z0-9_-]{1,50}$/.test(name)) {
      throw new Error('name must be 1 to 50 letters, digits, "-" or "_"');
    }
    if ((await this.list()).some((key) => key.name === name)) {
      throw new Error(`an API key named "${name}" already exists`);
    }
    const apiKey = `memo_${randomBytes(32).toString('base64url')}`;
    const info: ApiKeyInfo = { name, createdAt: this.#now().toISOString(), permission };
    await this.#redis.hSet(this.#keysKey, hashApiKey(apiKey), JSON.stringify(info));
    return apiKey;
  }

  /** Oldest first. */
  async list(): Promise<ApiKeyInfo[]> {
    const values = await this.#redis.hVals(this.#keysKey);
    return values
      .map(parseInfo)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  /** Works from the next request on. Returns false when there was no such key. */
  async revoke(name: string): Promise<boolean> {
    const entries = Object.entries(await this.#redis.hGetAll(this.#keysKey));
    const hashes = entries
      .filter(([, value]) => parseInfo(value).name === name)
      .map(([hash]) => hash);
    return hashes.length > 0 && (await this.#redis.hDel(this.#keysKey, hashes)) > 0;
  }

  async exists(hash: string): Promise<boolean> {
    return (await this.#redis.hExists(this.#keysKey, hash)) === 1;
  }

  /** Checks the key and counts one request against its limit. */
  async check(apiKey: string): Promise<Access> {
    return this.checkHash(hashApiKey(apiKey));
  }

  /** The same for an app that signed in with this key and only knows its hash. */
  async checkHash(hash: string): Promise<Access> {
    const info = await this.#redis.hGet(this.#keysKey, hash);
    if (info === null) return { status: 'unknown-key' };

    const seconds = Math.floor(this.#now().getTime() / 1000);
    const rateKey = `${this.#prefix}rate:${hash}:${Math.floor(seconds / WINDOW_SECONDS)}`;
    // Not a transaction: this runs on every request, and Upstash bills MULTI and EXEC as well.
    const [count] = await Promise.all([
      this.#redis.incr(rateKey),
      this.#redis.expire(rateKey, WINDOW_SECONDS * 2),
    ]);
    if (count > this.#requestsPerMinute) {
      return {
        status: 'rate-limited',
        retryAfterSeconds: WINDOW_SECONDS - (seconds % WINDOW_SECONDS),
      };
    }
    const { name, permission } = parseInfo(info);
    return { status: 'allowed', name, permission };
  }

  get #keysKey(): string {
    return `${this.#prefix}apikeys`;
  }
}

/** Keys from before permissions existed can do everything. */
function parseInfo(value: string): ApiKeyInfo {
  const info = JSON.parse(value) as Omit<ApiKeyInfo, 'permission'> & Partial<ApiKeyInfo>;
  return { ...info, permission: info.permission ?? 'full' };
}

/** A plain hash is enough: the key is 256 random bits, so it cannot be guessed from its hash. */
export function hashApiKey(apiKey: string): string {
  return createHash('sha256').update(apiKey).digest('hex');
}

/** Parses RATE_LIMIT_PER_MINUTE. Undefined means the default. */
export function parseRateLimit(value: string | undefined): number | undefined {
  if (!value) return undefined;
  if (!/^[1-9]\d{0,8}$/.test(value)) {
    throw new Error('RATE_LIMIT_PER_MINUTE must be a positive whole number');
  }
  return Number(value);
}
