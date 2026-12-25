import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Redis } from './redis.js';

const CODE_SECONDS = 5 * 60;
const ACCESS_SECONDS = 60 * 60;
const REFRESH_SECONDS = 90 * 24 * 60 * 60;
/**
 * How long a refresh token still works after its first use. The app may never see our answer, for
 * example when it gives up while a sleeping server wakes, and then has to send the old one again.
 */
const REUSE_SECONDS = 10 * 60;

/**
 * Swaps a refresh token for new tokens. A refresh token that is unknown or used up may have been
 * stolen, so it ends the whole connection.
 * Returns the API key hash, or nil when the token does not work.
 * KEYS: grant.
 * ARGV: client id, refresh field, now, reuse deadline, new access field, its expiry,
 *       new refresh field, its expiry, seconds to keep the grant.
 */
const REFRESH_SCRIPT = `
if redis.call('HGET', KEYS[1], 'clientId') ~= ARGV[1] then return nil end
local now = tonumber(ARGV[3])
local expiry = tonumber(redis.call('HGET', KEYS[1], ARGV[2]) or '0')
if expiry <= now then
  redis.call('DEL', KEYS[1])
  return nil
end
if expiry > tonumber(ARGV[4]) then redis.call('HSET', KEYS[1], ARGV[2], ARGV[4]) end
for _, field in ipairs(redis.call('HKEYS', KEYS[1])) do
  if string.find(field, ':', 1, true) and tonumber(redis.call('HGET', KEYS[1], field)) <= now then
    redis.call('HDEL', KEYS[1], field)
  end
end
redis.call('HSET', KEYS[1], ARGV[5], ARGV[6], ARGV[7], ARGV[8])
redis.call('EXPIRE', KEYS[1], ARGV[9])
return redis.call('HGET', KEYS[1], 'apiKeyHash')`;

/** What the user approved on the sign-in page. */
export interface Approval {
  clientId: string;
  redirectUri: string;
  /** PKCE S256 challenge. */
  codeChallenge: string;
  /** The API key that the user signed in with. The app gets the same access, until it is revoked. */
  apiKeyHash: string;
}

export interface Tokens {
  accessToken: string;
  refreshToken: string;
  /** Lifetime of the access token in seconds. */
  expiresIn: number;
  /** The API key behind the tokens. They are useless once it is revoked. */
  apiKeyHash: string;
}

export interface OAuthStoreOptions {
  /** Prepended to every Redis key. Tests use it to stay out of real data. */
  prefix?: string;
  now?: () => Date;
}

/**
 * Codes and tokens of the apps that connect with OAuth. Only their SHA-256 hashes are stored.
 * A token is "{grant id}.{secret}".
 *
 * Redis layout:
 *   {prefix}oauth:code:{hash}      string  JSON of Approval. Works once, expires by itself
 *   {prefix}oauth:grant:{grant id} hash    clientId, apiKeyHash, and for every live token
 *                                          access:{hash} or refresh:{hash} = expiry in ms
 */
export class OAuthStore {
  readonly #redis: Redis;
  readonly #prefix: string;
  readonly #now: () => Date;

  constructor(redis: Redis, { prefix = '', now = () => new Date() }: OAuthStoreOptions = {}) {
    this.#redis = redis;
    this.#prefix = prefix;
    this.#now = now;
  }

  /** Returns a code that the app can exchange for tokens. */
  async createCode(approval: Approval): Promise<string> {
    const code = randomSecret();
    await this.#redis.set(this.#codeKey(code), JSON.stringify(approval), {
      expiration: { type: 'EX', value: CODE_SECONDS },
    });
    return code;
  }

  /** Null when the code is unknown, used, expired, or was made for another app or address. */
  async redeemCode(
    code: string,
    { clientId, redirectUri, codeVerifier }: { clientId: string; redirectUri?: string; codeVerifier: string },
  ): Promise<Tokens | null> {
    // Read and delete in one step, so two requests cannot both use it.
    const value = await this.#redis.getDel(this.#codeKey(code));
    if (value === null) return null;
    const approval = JSON.parse(value) as Approval;
    if (
      approval.clientId !== clientId ||
      (redirectUri !== undefined && approval.redirectUri !== redirectUri) ||
      !timingSafeEqual(sha256(codeVerifier), Buffer.from(approval.codeChallenge, 'base64url'))
    ) {
      return null;
    }

    const grantId = randomBytes(16).toString('base64url');
    const { apiKeyHash } = approval;
    const { tokens, fields } = this.#newTokens(grantId);
    await this.#redis
      .multi()
      .hSet(this.#grantKey(grantId), { clientId, apiKeyHash, ...fields })
      .expire(this.#grantKey(grantId), REFRESH_SECONDS)
      .exec();
    return { ...tokens, apiKeyHash };
  }

  /** Null when the app has to ask the user to connect again. */
  async refresh(refreshToken: string, clientId: string): Promise<Tokens | null> {
    const grantId = grantIdOf(refreshToken);
    if (grantId === null) return null;
    const { tokens, fields } = this.#newTokens(grantId);
    const apiKeyHash = await this.#redis.eval(REFRESH_SCRIPT, {
      keys: [this.#grantKey(grantId)],
      arguments: [
        clientId,
        tokenField('refresh', refreshToken),
        String(this.#expiry(0)),
        String(this.#expiry(REUSE_SECONDS)),
        ...Object.entries(fields).flat(),
        String(REFRESH_SECONDS),
      ],
    });
    return typeof apiKeyHash === 'string' ? { ...tokens, apiKeyHash } : null;
  }

  /** Hash of the API key behind an access token, or null when the token does not work. */
  async findApiKeyHash(accessToken: string): Promise<string | null> {
    const grantId = grantIdOf(accessToken);
    if (grantId === null) return null;
    const [apiKeyHash, expiry] = await this.#redis.hmGet(this.#grantKey(grantId), [
      'apiKeyHash',
      tokenField('access', accessToken),
    ]);
    return apiKeyHash && expiry && Number(expiry) > this.#expiry(0) ? apiKeyHash : null;
  }

  /** The access field comes first: REFRESH_SCRIPT relies on the order. */
  #newTokens(grantId: string): { tokens: Omit<Tokens, 'apiKeyHash'>; fields: Record<string, string> } {
    const accessToken = `${grantId}.${randomSecret()}`;
    const refreshToken = `${grantId}.${randomSecret()}`;
    return {
      tokens: { accessToken, refreshToken, expiresIn: ACCESS_SECONDS },
      fields: {
        [tokenField('access', accessToken)]: String(this.#expiry(ACCESS_SECONDS)),
        [tokenField('refresh', refreshToken)]: String(this.#expiry(REFRESH_SECONDS)),
      },
    };
  }

  /** The time that many seconds from now, in ms. */
  #expiry(seconds: number): number {
    return this.#now().getTime() + seconds * 1000;
  }

  #codeKey(code: string): string {
    return `${this.#prefix}oauth:code:${sha256(code).toString('hex')}`;
  }

  #grantKey(grantId: string): string {
    return `${this.#prefix}oauth:grant:${grantId}`;
  }
}

/** API keys never contain a dot, so this also tells the two apart. */
export function isAccessToken(token: string): boolean {
  return token.includes('.');
}

function grantIdOf(token: string): string | null {
  return /^([\w-]{22})\.[\w-]{43}$/.exec(token)?.[1] ?? null;
}

function tokenField(kind: 'access' | 'refresh', token: string): string {
  return `${kind}:${sha256(token).toString('hex')}`;
}

/** 256 random bits, so a plain hash of it is enough to store. */
function randomSecret(): string {
  return randomBytes(32).toString('base64url');
}

function sha256(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}
