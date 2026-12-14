/**
 * Zero-Knowledge Acoustic Vault
 * Browser-native Web Crypto API implementation using PBKDF2-SHA256 + AES-GCM-256.
 * Wire format: [8-byte Salt] + [12-byte IV] + [Ciphertext + 16-byte GCM Auth Tag]
 * Total cryptographic overhead: 36 bytes.
 */

const SALT_LENGTH = 8;
const IV_LENGTH = 12;
const PBKDF2_ITERATIONS = 100_000;
const MIN_ENCRYPTED_LENGTH = SALT_LENGTH + IV_LENGTH + 16;

export class AcousticCryptoError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AcousticCryptoError';
  }
}

function getCrypto(): Crypto {
  if (typeof globalThis.crypto === 'undefined' || !globalThis.crypto.subtle) {
    throw new AcousticCryptoError(
      'Web Crypto API (crypto.subtle) is unavailable in this environment. Use HTTPS or localhost.'
    );
  }
  return globalThis.crypto;
}

async function deriveAesKey(
  passphrase: string,
  salt: Uint8Array,
  usage: KeyUsage[]
): Promise<CryptoKey> {
  const cryptoApi = getCrypto();
  const enc = new TextEncoder();
  const baseKey = await cryptoApi.subtle.importKey(
    'raw',
    enc.encode(passphrase),
    { name: 'PBKDF2' },
    false,
    ['deriveKey']
  );

  // Copy into a dedicated ArrayBuffer for strict BufferSource compatibility
  const saltBuf = new Uint8Array(salt.byteLength);
  saltBuf.set(salt);

  return cryptoApi.subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: saltBuf,
      iterations: PBKDF2_ITERATIONS,
      hash: 'SHA-256',
    },
    baseKey,
    {
      name: 'AES-GCM',
      length: 256,
    },
    false,
    usage
  );
}

/**
 * Encrypts raw bytes using AES-GCM-256 with a PBKDF2-derived key.
 */
export async function encryptPayload(
  plaintext: Uint8Array,
  pinOrPassword: string
): Promise<Uint8Array> {
  const trimmed = pinOrPassword.trim();
  if (!trimmed) {
    throw new AcousticCryptoError('A PIN or passphrase is required for encryption.');
  }

  const cryptoApi = getCrypto();
  const salt = cryptoApi.getRandomValues(new Uint8Array(SALT_LENGTH));
  const iv = cryptoApi.getRandomValues(new Uint8Array(IV_LENGTH));
  const key = await deriveAesKey(trimmed, salt, ['encrypt']);

  const plainBuf = new Uint8Array(plaintext.byteLength);
  plainBuf.set(plaintext);

  const cipherBuffer = await cryptoApi.subtle.encrypt(
    {
      name: 'AES-GCM',
      iv,
      tagLength: 128,
    },
    key,
    plainBuf
  );

  const cipherBytes = new Uint8Array(cipherBuffer);
  const out = new Uint8Array(SALT_LENGTH + IV_LENGTH + cipherBytes.length);
  out.set(salt, 0);
  out.set(iv, SALT_LENGTH);
  out.set(cipherBytes, SALT_LENGTH + IV_LENGTH);
  return out;
}

/**
 * Decrypts AES-GCM-256 wire bytes using the matching PIN or passphrase.
 */
export async function decryptPayload(
  encryptedBytes: Uint8Array,
  pinOrPassword: string
): Promise<Uint8Array> {
  const trimmed = pinOrPassword.trim();
  if (!trimmed) {
    throw new AcousticCryptoError('Enter the decryption PIN or passphrase.');
  }
  if (encryptedBytes.length < MIN_ENCRYPTED_LENGTH) {
    throw new AcousticCryptoError('Encrypted payload is truncated or malformed.');
  }

  const cryptoApi = getCrypto();
  const salt = encryptedBytes.slice(0, SALT_LENGTH);
  const iv = encryptedBytes.slice(SALT_LENGTH, SALT_LENGTH + IV_LENGTH);
  const ciphertext = encryptedBytes.slice(SALT_LENGTH + IV_LENGTH);

  const key = await deriveAesKey(trimmed, salt, ['decrypt']);

  try {
    const plainBuffer = await cryptoApi.subtle.decrypt(
      {
        name: 'AES-GCM',
        iv,
        tagLength: 128,
      },
      key,
      ciphertext
    );
    return new Uint8Array(plainBuffer);
  } catch {
    throw new AcousticCryptoError(
      'Decryption failed — incorrect PIN/passphrase or altered ciphertext.'
    );
  }
}

export const CRYPTO_OVERHEAD_BYTES = SALT_LENGTH + IV_LENGTH + 16;
