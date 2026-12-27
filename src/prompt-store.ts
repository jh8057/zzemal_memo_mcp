import type { PromptRecord } from './backup-format.js';
import { decryptAll } from './decrypt-all.js';
import type { MemoCipher } from './memo-cipher.js';
import { normalize } from './normalize.js';
import type { Redis } from './redis.js';

/**
 * Stores a prompt. Returns 0 without changing anything when the name is taken, unless overwriting.
 * KEYS: prompts. ARGV: "1" to overwrite, value, current name hash, older hashes of the same name.
 */
const SAVE_SCRIPT = `
if ARGV[1] ~= '1' then
  for i = 3, #ARGV do
    if redis.call('HEXISTS', KEYS[1], ARGV[i]) == 1 then return 0 end
  end
end
for i = 4, #ARGV do redis.call('HDEL', KEYS[1], ARGV[i]) end
redis.call('HSET', KEYS[1], ARGV[3], ARGV[2])
return 1`;

/**
 * Moves a prompt to its new name hash, unless it was deleted or changed meanwhile.
 * KEYS: prompts. ARGV: old name hash, expected value, new name hash, new value.
 */
const REPLACE_SCRIPT = `
if redis.call('HGET', KEYS[1], ARGV[1]) ~= ARGV[2] then return 0 end
redis.call('HDEL', KEYS[1], ARGV[1])
redis.call('HSET', KEYS[1], ARGV[3], ARGV[4])
return 1`;

export interface Prompt {
  name: string;
  content: string;
  updatedAt: string;
}

export interface Prompts {
  prompts: Prompt[];
  /**
   * When each prompt that could not be decrypted was last changed. Its name is encrypted too, so
   * this is all that can tell the user which one it is.
   */
  unreadable: string[];
}

export interface PromptStoreOptions {
  /** Prepended to every Redis key. Tests use it to stay out of real data. */
  prefix?: string;
  now?: () => Date;
}

/**
 * Redis layout:
 *   {prefix}prompts  hash  field = name hash,
 *                          value = JSON of data (encrypted JSON of name and content), keyVersion
 *                          and updatedAt (ISO 8601)
 *
 * One hash for all prompts, so that looking up a name under both keys and listing are single steps
 * that a key rotation cannot come between. Someone's own prompts are few enough to list at once.
 */
export class PromptStore {
  readonly #redis: Redis;
  readonly #cipher: MemoCipher;
  readonly #key: string;
  readonly #now: () => Date;

  constructor(
    redis: Redis,
    cipher: MemoCipher,
    { prefix = '', now = () => new Date() }: PromptStoreOptions = {},
  ) {
    this.#redis = redis;
    this.#cipher = cipher;
    this.#key = `${prefix}prompts`;
    this.#now = now;
  }

  /** Returns null, and changes nothing, when the name is taken and overwrite is false. */
  async save(name: string, content: string, overwrite = false): Promise<Prompt | null> {
    const prompt = { name: normalize(name), content, updatedAt: this.#now().toISOString() };
    return (await this.#write(prompt, overwrite)) ? prompt : null;
  }

  async get(name: string): Promise<Prompt | null> {
    const hashes = this.#cipher.promptNameHashes(normalize(name));
    const values = await this.#redis.hmGet(this.#key, hashes);
    const found = values.findIndex((value) => value !== null);
    return found === -1 ? null : this.#decrypt(parseValue(hashes[found]!, values[found]!));
  }

  /** Every prompt, the most recently changed first. */
  async list(): Promise<Prompts> {
    const records = await this.exportRecords();
    records.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    const { found: prompts, unreadable } = decryptAll(
      records.map((record) => ({ ...record, id: record.updatedAt })),
      (record) => this.#decrypt(record),
    );
    return { prompts, unreadable };
  }

  /** Returns false when there was no such prompt. */
  async delete(name: string): Promise<boolean> {
    const hashes = this.#cipher.promptNameHashes(normalize(name));
    return (await this.#redis.hDel(this.#key, hashes)) > 0;
  }

  /** Every prompt, still encrypted, for backups. */
  async exportRecords(): Promise<PromptRecord[]> {
    const values = await this.#redis.hGetAll(this.#key);
    return Object.entries(values).map(([nameHash, value]) => parseValue(nameHash, value));
  }

  /** Throws unless the configured keys can decrypt every prompt. */
  checkRecords(records: PromptRecord[]): void {
    for (const record of records) this.#decrypt(record);
  }

  /**
   * Adds prompts from a backup and leaves existing names as they are, so it is safe to run again.
   * Writes nothing unless the configured keys can decrypt every prompt.
   */
  async importRecords(records: PromptRecord[]): Promise<{ restored: number; skipped: number }> {
    const prompts = records.map((record) => this.#decrypt(record));
    let restored = 0;
    for (const prompt of prompts) if (await this.#write(prompt, false)) restored++;
    return { restored, skipped: records.length - restored };
  }

  /**
   * Encrypts every prompt that still uses the previous key with the current one, and rebuilds its
   * name hash. Each prompt changes in one step, so it is safe to stop, run again, or use the server
   * meanwhile.
   */
  async rotateKeys(): Promise<{ rotated: number; skipped: number }> {
    let rotated = 0;
    let skipped = 0;
    for (const [nameHash, value] of Object.entries(await this.#redis.hGetAll(this.#key))) {
      const record = parseValue(nameHash, value);
      if (record.keyVersion !== this.#cipher.keyVersion) {
        const { hash, value: newValue } = this.#encrypt(this.#decrypt(record));
        const replaced = await this.#redis.eval(REPLACE_SCRIPT, {
          keys: [this.#key],
          arguments: [nameHash, value, hash, newValue],
        });
        if (replaced === 1) {
          rotated++;
          continue;
        }
      }
      skipped++;
    }
    return { rotated, skipped };
  }

  async #write(prompt: Prompt, overwrite: boolean): Promise<boolean> {
    const { hash, value } = this.#encrypt(prompt);
    const olderHashes = this.#cipher.promptNameHashes(prompt.name).slice(1);
    const saved = await this.#redis.eval(SAVE_SCRIPT, {
      keys: [this.#key],
      arguments: [overwrite ? '1' : '0', value, hash, ...olderHashes],
    });
    return saved === 1;
  }

  #encrypt({ name, content, updatedAt }: Prompt): { hash: string; value: string } {
    const hash = this.#cipher.promptNameHashes(name)[0]!;
    const encrypted = this.#cipher.encrypt(cipherId(hash), JSON.stringify({ name, content }));
    return { hash, value: JSON.stringify({ ...encrypted, updatedAt }) };
  }

  #decrypt({ nameHash, data, keyVersion, updatedAt }: PromptRecord): Prompt {
    const plaintext = this.#cipher.decrypt(cipherId(nameHash), { data, keyVersion });
    const { name, content } = JSON.parse(plaintext) as Pick<Prompt, 'name' | 'content'>;
    return { name, content, updatedAt };
  }
}

/** Authenticated with the ciphertext. Never equal to a memo id, so the two cannot be swapped. */
function cipherId(nameHash: string): string {
  return `prompt:${nameHash}`;
}

function parseValue(nameHash: string, value: string): PromptRecord {
  return { nameHash, ...(JSON.parse(value) as Omit<PromptRecord, 'nameHash'>) };
}
