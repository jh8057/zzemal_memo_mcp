import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from 'node:crypto';

const ALGORITHM = 'aes-256-gcm';
const KEY_BYTES = 32;
const IV_BYTES = 12;
const AUTH_TAG_BYTES = 16;

export interface Encrypted {
  /** Which key encrypted the data. Not secret. */
  keyVersion: number;
  /** base64 of IV + auth tag + ciphertext. */
  data: string;
}

export class MemoCipher {
  readonly #keyVersion: number;
  readonly #key: Buffer;
  readonly #tagKey: Buffer;
  readonly #promptNameKey: Buffer;
  readonly #deckKey: Buffer;
  readonly #questionKey: Buffer;
  readonly #previous: MemoCipher | undefined;

  /** `previous` only reads and searches what an older key wrote. New data always uses this key. */
  constructor(keyVersion: number, key: Buffer, previous?: MemoCipher) {
    if (key.length !== KEY_BYTES) throw new Error(`encryption key must be ${KEY_BYTES} bytes`);
    this.#keyVersion = keyVersion;
    this.#key = key;
    this.#previous = previous;
    this.#tagKey = deriveKey(key, 'tag');
    this.#promptNameKey = deriveKey(key, 'prompt name');
    this.#deckKey = deriveKey(key, 'deck');
    this.#questionKey = deriveKey(key, 'question');
  }

  get keyVersion(): number {
    return this.#keyVersion;
  }

  /** Tells keys apart without revealing them. The previous key comes first. */
  fingerprints(): { keyVersion: number; fingerprint: string }[] {
    const fingerprint = hmac(deriveKey(this.#key, 'key check'), 'fingerprint');
    return [...(this.#previous?.fingerprints() ?? []), { keyVersion: this.#keyVersion, fingerprint }];
  }

  /** Keyed, because a plain hash of a short tag could be guessed from a word list. */
  hashTag(tag: string): string {
    return hmac(this.#tagKey, tag);
  }

  /** Every hash the tag can be stored under: until rotation ends, some memos have the older one. */
  searchHashes(tag: string): string[] {
    return [this.hashTag(tag), ...(this.#previous?.searchHashes(tag) ?? [])];
  }

  /**
   * Every hash a prompt name can be stored under, the current key's first. It has its own derived
   * key, so a tag with the same text gets a different hash.
   */
  promptNameHashes(name: string): string[] {
    return [hmac(this.#promptNameKey, name), ...(this.#previous?.promptNameHashes(name) ?? [])];
  }

  /** The same for the name of a deck of cards. */
  deckHashes(deck: string): string[] {
    return [hmac(this.#deckKey, deck), ...(this.#previous?.deckHashes(deck) ?? [])];
  }

  /** The same for the question of a card. */
  questionHashes(question: string): string[] {
    return [hmac(this.#questionKey, question), ...(this.#previous?.questionHashes(question) ?? [])];
  }

  /** The id is authenticated too, so ciphertext copied onto another entry does not decrypt. */
  encrypt(id: string, plaintext: string): Encrypted {
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv(ALGORITHM, this.#key, iv, { authTagLength: AUTH_TAG_BYTES });
    cipher.setAAD(Buffer.from(id));
    const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    return {
      keyVersion: this.#keyVersion,
      data: Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString('base64'),
    };
  }

  decrypt(id: string, { keyVersion, data }: Encrypted): string {
    if (keyVersion !== this.#keyVersion) {
      if (this.#previous) return this.#previous.decrypt(id, { keyVersion, data });
      throw new Error(`${id} needs encryption key version ${keyVersion}`);
    }
    const bytes = Buffer.from(data, 'base64');
    const authTagEnd = IV_BYTES + AUTH_TAG_BYTES;
    try {
      const decipher = createDecipheriv(ALGORITHM, this.#key, bytes.subarray(0, IV_BYTES), {
        authTagLength: AUTH_TAG_BYTES,
      });
      decipher.setAAD(Buffer.from(id));
      decipher.setAuthTag(bytes.subarray(IV_BYTES, authTagEnd));
      return Buffer.concat([decipher.update(bytes.subarray(authTagEnd)), decipher.final()]).toString(
        'utf8',
      );
    } catch {
      throw new Error(`${id} could not be decrypted: wrong key or damaged data`);
    }
  }
}

/** A separate key for each kind of hash. The names must never change, or nothing would be found. */
function deriveKey(key: Buffer, hashed: string): Buffer {
  return Buffer.from(hkdfSync('sha256', key, '', `zzemal-memo ${hashed} hash`, KEY_BYTES));
}

function hmac(key: Buffer, value: string): string {
  return createHmac('sha256', key).update(value).digest('hex');
}

/**
 * Parses MEMO_ENCRYPTION_KEY and, during a key rotation, MEMO_PREVIOUS_ENCRYPTION_KEY.
 * Both look like "<version>:<base64 of 32 bytes>". Errors never include the value.
 */
export function parseEncryptionKey(value: string | undefined, previousValue?: string): MemoCipher {
  if (!value) throw new Error('MEMO_ENCRYPTION_KEY is not set');
  const current = parseKey('MEMO_ENCRYPTION_KEY', value);
  if (!previousValue) return new MemoCipher(current.version, current.key);

  const previous = parseKey('MEMO_PREVIOUS_ENCRYPTION_KEY', previousValue);
  // Also catches the two values being swapped.
  if (current.version <= previous.version) {
    throw new Error(
      'MEMO_ENCRYPTION_KEY must have a higher version than MEMO_PREVIOUS_ENCRYPTION_KEY',
    );
  }
  return new MemoCipher(
    current.version,
    current.key,
    new MemoCipher(previous.version, previous.key),
  );
}

function parseKey(name: string, value: string): { version: number; key: Buffer } {
  const [, version, encoded] = /^([1-9]\d{0,8}):([A-Za-z0-9+/]{43}=)$/.exec(value) ?? [];
  if (version === undefined || encoded === undefined) {
    throw new Error(`${name} must look like "1:<base64 of 32 bytes>"`);
  }
  return { version: Number(version), key: Buffer.from(encoded, 'base64') };
}
