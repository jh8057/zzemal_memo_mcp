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

  constructor(keyVersion: number, key: Buffer) {
    if (key.length !== KEY_BYTES) throw new Error(`encryption key must be ${KEY_BYTES} bytes`);
    this.#keyVersion = keyVersion;
    this.#key = key;
    this.#tagKey = Buffer.from(hkdfSync('sha256', key, '', 'zzemal-memo tag hash', KEY_BYTES));
  }

  /** Keyed, because a plain hash of a short tag could be guessed from a word list. */
  hashTag(tag: string): string {
    return createHmac('sha256', this.#tagKey).update(tag).digest('hex');
  }

  /** The memo id is authenticated too, so ciphertext copied onto another memo does not decrypt. */
  encrypt(memoId: string, plaintext: string): Encrypted {
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv(ALGORITHM, this.#key, iv, { authTagLength: AUTH_TAG_BYTES });
    cipher.setAAD(Buffer.from(memoId));
    const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    return {
      keyVersion: this.#keyVersion,
      data: Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString('base64'),
    };
  }

  decrypt(memoId: string, { keyVersion, data }: Encrypted): string {
    if (keyVersion !== this.#keyVersion) {
      throw new Error(`Memo ${memoId} needs encryption key version ${keyVersion}`);
    }
    const bytes = Buffer.from(data, 'base64');
    const authTagEnd = IV_BYTES + AUTH_TAG_BYTES;
    try {
      const decipher = createDecipheriv(ALGORITHM, this.#key, bytes.subarray(0, IV_BYTES), {
        authTagLength: AUTH_TAG_BYTES,
      });
      decipher.setAAD(Buffer.from(memoId));
      decipher.setAuthTag(bytes.subarray(IV_BYTES, authTagEnd));
      return Buffer.concat([decipher.update(bytes.subarray(authTagEnd)), decipher.final()]).toString(
        'utf8',
      );
    } catch {
      throw new Error(`Memo ${memoId} could not be decrypted: wrong key or damaged data`);
    }
  }
}

/** Parses MEMO_ENCRYPTION_KEY, "<version>:<base64 of 32 bytes>". Errors never include the value. */
export function parseEncryptionKey(value: string | undefined): MemoCipher {
  if (!value) throw new Error('MEMO_ENCRYPTION_KEY is not set');
  const [, version, encoded] = /^([1-9]\d{0,8}):([A-Za-z0-9+/]{43}=)$/.exec(value) ?? [];
  if (version === undefined || encoded === undefined) {
    throw new Error('MEMO_ENCRYPTION_KEY must look like "1:<base64 of 32 bytes>"');
  }
  return new MemoCipher(Number(version), Buffer.from(encoded, 'base64'));
}
