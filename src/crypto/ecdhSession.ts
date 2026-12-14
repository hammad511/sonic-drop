/**
 * SonicDrop v2.0.0 — Zero-Secret 1-to-1 E2EE Session Engine
 *
 * Uses browser-native Web Crypto API (crypto.subtle) exclusively:
 * - Ephemeral X25519 ECDH key agreement (32-byte raw public keys)
 * - HKDF-SHA256 key derivation with info "SonicDrop-v2-X25519-AES256GCM"
 * - 4-Emoji Short Authentication String (SAS) from SHA-256(initiatorPub || responderPub)
 * - AES-256-GCM authenticated encryption with AAD = sessionId || messageCounter || packetFlags
 * - Strict monotonic messageCounter replay protection & memory zeroization
 */

export const ECDH_CONSTANTS = {
  PUBLIC_KEY_BYTES: 32,
  SESSION_ID_BYTES: 4,
  COUNTER_BYTES: 4,
  IV_BYTES: 12,
  GCM_TAG_BYTES: 16,
  DATA_OVERHEAD_BYTES: 4 + 12 + 16, // 32 bytes (counter + IV + GCM tag)
  HKDF_INFO: 'SonicDrop-v2-X25519-AES256GCM',
} as const;

export type EcdhRole = 'initiator' | 'responder';

export type EcdhSessionStatus =
  | 'IDLE'
  | 'AWAITING_PEER'
  | 'SAS_PENDING'
  | 'VERIFIED'
  | 'ABORTED_MITM'
  | 'DESTROYED';

export type EcdhErrorCode =
  | 'CRYPTO_UNAVAILABLE'
  | 'INVALID_STATE'
  | 'INVALID_KEY'
  | 'SESSION_MISMATCH'
  | 'REPLAY_DETECTED'
  | 'AUTH_FAILED';

export class EcdhSessionError extends Error {
  public readonly code: EcdhErrorCode;

  constructor(code: EcdhErrorCode, message: string) {
    super(message);
    this.name = 'EcdhSessionError';
    this.code = code;
  }
}

export interface SasEmojiEntry {
  readonly emoji: string;
  readonly label: string;
}

/**
 * Curated 64 visually distinct, unambiguous emojis with short text labels
 * (6 bits per emoji -> 24 bits across 4 emojis).
 */
export const SAS_EMOJI_TABLE: readonly SasEmojiEntry[] = [
  { emoji: '🦊', label: 'Fox' },
  { emoji: '🚀', label: 'Rocket' },
  { emoji: '⚓', label: 'Anchor' },
  { emoji: '🌵', label: 'Cactus' },
  { emoji: '🧭', label: 'Compass' },
  { emoji: '👑', label: 'Crown' },
  { emoji: '⚡', label: 'Bolt' },
  { emoji: '💎', label: 'Diamond' },
  { emoji: '🎸', label: 'Guitar' },
  { emoji: '🐙', label: 'Octopus' },
  { emoji: '🌋', label: 'Volcano' },
  { emoji: '☂️', label: 'Umbrella' },
  { emoji: '🧲', label: 'Magnet' },
  { emoji: '🔭', label: 'Scope' },
  { emoji: '🥨', label: 'Pretzel' },
  { emoji: '🦩', label: 'Flamingo' },
  { emoji: '🔑', label: 'Key' },
  { emoji: '🔔', label: 'Bell' },
  { emoji: '🔨', label: 'Hammer' },
  { emoji: '🛡️', label: 'Shield' },
  { emoji: '🛰️', label: 'Satellite' },
  { emoji: '⏳', label: 'Hourglass' },
  { emoji: '🏆', label: 'Trophy' },
  { emoji: '🏮', label: 'Lantern' },
  { emoji: '🎲', label: 'Dice' },
  { emoji: '🔬', label: 'Lens' },
  { emoji: '🎻', label: 'Violin' },
  { emoji: '🐳', label: 'Whale' },
  { emoji: '🌻', label: 'Sunflower' },
  { emoji: '🌰', label: 'Acorn' },
  { emoji: '🦋', label: 'Butterfly' },
  { emoji: '🦚', label: 'Peacock' },
  { emoji: '🍄', label: 'Mushroom' },
  { emoji: '🏰', label: 'Castle' },
  { emoji: '🗼', label: 'Tower' },
  { emoji: '⛵', label: 'Sailboat' },
  { emoji: '🚁', label: 'Chopper' },
  { emoji: '🚂', label: 'Train' },
  { emoji: '🚲', label: 'Bicycle' },
  { emoji: '🌍', label: 'Globe' },
  { emoji: '📷', label: 'Camera' },
  { emoji: '⌚', label: 'Watch' },
  { emoji: '🔮', label: 'Crystal' },
  { emoji: '⚙️', label: 'Gear' },
  { emoji: '🔧', label: 'Wrench' },
  { emoji: '✂️', label: 'Scissors' },
  { emoji: '📖', label: 'Book' },
  { emoji: '🕯️', label: 'Candle' },
  { emoji: '🪶', label: 'Feather' },
  { emoji: '🍁', label: 'Maple' },
  { emoji: '❄️', label: 'Snowflake' },
  { emoji: '☄️', label: 'Comet' },
  { emoji: '🪐', label: 'Saturn' },
  { emoji: '🌙', label: 'Crescent' },
  { emoji: '🌊', label: 'Wave' },
  { emoji: '⛰️', label: 'Summit' },
  { emoji: '⛺', label: 'Tent' },
  { emoji: '🌉', label: 'Bridge' },
  { emoji: '🤖', label: 'Robot' },
  { emoji: '👽', label: 'Alien' },
  { emoji: '👻', label: 'Ghost' },
  { emoji: '🐉', label: 'Dragon' },
  { emoji: '🦄', label: 'Unicorn' },
  { emoji: '🦉', label: 'Owl' },
] as const;

export interface SasVerification {
  readonly emojis: readonly [
    SasEmojiEntry,
    SasEmojiEntry,
    SasEmojiEntry,
    SasEmojiEntry,
  ];
  readonly indices: readonly [number, number, number, number];
  readonly digestHex: string;
  readonly formatted: string;
}

export interface EcdhEncryptedMessage {
  readonly messageCounter: number;
  readonly iv: Uint8Array;
  readonly ciphertext: Uint8Array;
}

export interface EcdhSessionSnapshot {
  readonly role: EcdhRole;
  readonly status: EcdhSessionStatus;
  readonly sessionIdHex: string;
  readonly ownPublicKeyHex: string;
  readonly peerPublicKeyHex: string | null;
  readonly sas: SasVerification | null;
  readonly sendCounter: number;
  readonly lastReceivedCounter: number;
}

function getCryptoApi(): Crypto {
  if (typeof globalThis.crypto === 'undefined' || !globalThis.crypto.subtle) {
    throw new EcdhSessionError(
      'CRYPTO_UNAVAILABLE',
      'Web Crypto API (crypto.subtle) is unavailable. Use HTTPS or localhost.'
    );
  }
  return globalThis.crypto;
}

function isCryptoKeyPair(
  value: CryptoKey | CryptoKeyPair
): value is CryptoKeyPair {
  return 'publicKey' in value && 'privateKey' in value;
}

function toStrictUint8Array(src: Uint8Array): Uint8Array<ArrayBuffer> {
  const buf = new ArrayBuffer(src.byteLength);
  const copy = new Uint8Array(buf);
  copy.set(src);
  return copy;
}

export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

export function bytesToHexCompact(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).toUpperCase().padStart(2, '0'))
    .join('');
}

/**
 * Builds the 9-byte AES-GCM Additional Authenticated Data:
 * [sessionId: 4B] || [messageCounter: 4B big-endian] || [packetFlags: 1B]
 */
export function buildSessionAad(
  sessionId: Uint8Array,
  messageCounter: number,
  packetFlagsByte: number
): Uint8Array<ArrayBuffer> {
  const buf = new ArrayBuffer(9);
  const aad = new Uint8Array(buf);
  aad.set(sessionId.subarray(0, 4), 0);
  const view = new DataView(buf);
  view.setUint32(4, messageCounter >>> 0, false);
  aad[8] = packetFlagsByte & 0xff;
  return aad;
}

/**
 * Computes the deterministic 4-Emoji Short Authentication String (SAS) using
 * canonical public key ordering: SHA-256(initiatorPubKey32 || responderPubKey32).
 */
export async function deriveShortAuthString(
  initiatorPubKey32: Uint8Array,
  responderPubKey32: Uint8Array
): Promise<SasVerification> {
  if (
    initiatorPubKey32.length !== ECDH_CONSTANTS.PUBLIC_KEY_BYTES ||
    responderPubKey32.length !== ECDH_CONSTANTS.PUBLIC_KEY_BYTES
  ) {
    throw new EcdhSessionError(
      'INVALID_KEY',
      'X25519 public keys must be exactly 32 bytes for SAS derivation.'
    );
  }

  const cryptoApi = getCryptoApi();
  const combinedBuf = new ArrayBuffer(ECDH_CONSTANTS.PUBLIC_KEY_BYTES * 2);
  const combined = new Uint8Array(combinedBuf);
  combined.set(initiatorPubKey32, 0);
  combined.set(responderPubKey32, ECDH_CONSTANTS.PUBLIC_KEY_BYTES);

  const hashBuffer = await cryptoApi.subtle.digest('SHA-256', combined);
  const digest = new Uint8Array(hashBuffer);

  const i0 = digest[0] & 0x3f;
  const i1 = digest[1] & 0x3f;
  const i2 = digest[2] & 0x3f;
  const i3 = digest[3] & 0x3f;

  const emojis: readonly [
    SasEmojiEntry,
    SasEmojiEntry,
    SasEmojiEntry,
    SasEmojiEntry,
  ] = [
    SAS_EMOJI_TABLE[i0],
    SAS_EMOJI_TABLE[i1],
    SAS_EMOJI_TABLE[i2],
    SAS_EMOJI_TABLE[i3],
  ];

  const digestHex = bytesToHexCompact(digest.subarray(0, 4));
  const formatted = emojis.map((e) => `${e.emoji} ${e.label}`).join(' · ');

  return {
    emojis,
    indices: [i0, i1, i2, i3],
    digestHex,
    formatted,
  };
}

/**
 * Verifies whether two derived 4-Emoji SAS objects match exactly (anti-MITM check).
 */
export function verifySasMatch(
  localSas: SasVerification,
  remoteSas: SasVerification
): boolean {
  return (
    localSas.indices[0] === remoteSas.indices[0] &&
    localSas.indices[1] === remoteSas.indices[1] &&
    localSas.indices[2] === remoteSas.indices[2] &&
    localSas.indices[3] === remoteSas.indices[3]
  );
}

/**
 * Generates an ephemeral in-memory X25519 keypair and exports its raw 32-byte public key.
 */
async function generateEphemeralX25519(): Promise<{
  keyPair: CryptoKeyPair;
  publicKeyRaw: Uint8Array;
}> {
  const cryptoApi = getCryptoApi();
  const generated = await cryptoApi.subtle.generateKey(
    { name: 'X25519' },
    true,
    ['deriveBits']
  );

  if (!isCryptoKeyPair(generated)) {
    throw new EcdhSessionError(
      'CRYPTO_UNAVAILABLE',
      'Web Crypto did not return an X25519 keypair.'
    );
  }

  const rawBuf = await cryptoApi.subtle.exportKey('raw', generated.publicKey);
  const publicKeyRaw = new Uint8Array(rawBuf);
  if (publicKeyRaw.length !== ECDH_CONSTANTS.PUBLIC_KEY_BYTES) {
    throw new EcdhSessionError(
      'INVALID_KEY',
      `Unexpected X25519 public key length: ${publicKeyRaw.length} bytes.`
    );
  }

  return { keyPair: generated, publicKeyRaw };
}

/**
 * Performs X25519 ECDH shared secret derivation + HKDF-SHA256 AES-256-GCM key derivation.
 * Immediately zeroizes intermediate raw shared secret bytes from memory.
 */
async function deriveSessionAesKey(
  ownPrivateKey: CryptoKey,
  peerPublicKeyRaw: Uint8Array,
  sessionId: Uint8Array
): Promise<CryptoKey> {
  if (peerPublicKeyRaw.length !== ECDH_CONSTANTS.PUBLIC_KEY_BYTES) {
    throw new EcdhSessionError(
      'INVALID_KEY',
      'Peer X25519 public key must be exactly 32 bytes.'
    );
  }

  const cryptoApi = getCryptoApi();
  const peerKey = await cryptoApi.subtle.importKey(
    'raw',
    toStrictUint8Array(peerPublicKeyRaw),
    { name: 'X25519' },
    false,
    []
  );

  const sharedBits = await cryptoApi.subtle.deriveBits(
    { name: 'X25519', public: peerKey } satisfies EcdhKeyDeriveParams,
    ownPrivateKey,
    256
  );

  const sharedSecretBytes = new Uint8Array(sharedBits);

  try {
    const hkdfKey = await cryptoApi.subtle.importKey(
      'raw',
      toStrictUint8Array(sharedSecretBytes),
      { name: 'HKDF' },
      false,
      ['deriveKey']
    );

    const infoBytes = toStrictUint8Array(
      new TextEncoder().encode(ECDH_CONSTANTS.HKDF_INFO)
    );

    return await cryptoApi.subtle.deriveKey(
      {
        name: 'HKDF',
        hash: 'SHA-256',
        salt: toStrictUint8Array(sessionId),
        info: infoBytes,
      },
      hkdfKey,
      {
        name: 'AES-GCM',
        length: 256,
      },
      false,
      ['encrypt', 'decrypt']
    );
  } finally {
    // Wipe raw X25519 shared secret bytes immediately
    sharedSecretBytes.fill(0);
  }
}

/**
 * In-memory ephemeral 1-to-1 E2EE acoustic session with X25519 ECDH,
 * HKDF-SHA256, 4-Emoji SAS anti-MITM verification, and replay protection.
 */
export class EcdhSession {
  public readonly role: EcdhRole;
  private status: EcdhSessionStatus;
  private ownKeyPair: CryptoKeyPair | null;
  private ownPublicKeyRaw: Uint8Array | null;
  private peerPublicKeyRaw: Uint8Array | null = null;
  private sessionId: Uint8Array | null;
  private aesKey: CryptoKey | null = null;
  private sas: SasVerification | null = null;
  private sendCounter = 0;
  private lastReceivedCounter = 0;

  private constructor(
    role: EcdhRole,
    keyPair: CryptoKeyPair,
    ownPublicKeyRaw: Uint8Array,
    sessionId: Uint8Array
  ) {
    this.role = role;
    this.ownKeyPair = keyPair;
    this.ownPublicKeyRaw = ownPublicKeyRaw;
    this.sessionId = sessionId;
    this.status = 'AWAITING_PEER';
  }

  /**
   * Initiator (Alice): generates ephemeral X25519 keypair + 4-byte random sessionId.
   */
  public static async createInitiator(): Promise<EcdhSession> {
    const cryptoApi = getCryptoApi();
    const { keyPair, publicKeyRaw } = await generateEphemeralX25519();
    const sessionId = cryptoApi.getRandomValues(
      new Uint8Array(ECDH_CONSTANTS.SESSION_ID_BYTES)
    );
    return new EcdhSession('initiator', keyPair, publicKeyRaw, sessionId);
  }

  /**
   * Responder (Bob): receives Initiator's ECDH_INIT (pubKey32 + sessionId4),
   * generates its own ephemeral X25519 keypair, derives shared AES-256-GCM key,
   * and computes canonical 4-Emoji SAS.
   */
  public static async createResponder(
    initiatorPubKey32: Uint8Array,
    sessionId4: Uint8Array
  ): Promise<EcdhSession> {
    if (initiatorPubKey32.length !== ECDH_CONSTANTS.PUBLIC_KEY_BYTES) {
      throw new EcdhSessionError(
        'INVALID_KEY',
        'Initiator public key must be 32 bytes.'
      );
    }
    if (sessionId4.length !== ECDH_CONSTANTS.SESSION_ID_BYTES) {
      throw new EcdhSessionError(
        'SESSION_MISMATCH',
        'Session ID must be exactly 4 bytes.'
      );
    }

    const { keyPair, publicKeyRaw } = await generateEphemeralX25519();
    const sessionIdCopy = new Uint8Array(sessionId4);
    const session = new EcdhSession(
      'responder',
      keyPair,
      publicKeyRaw,
      sessionIdCopy
    );

    const peerCopy = new Uint8Array(initiatorPubKey32);
    session.peerPublicKeyRaw = peerCopy;
    session.aesKey = await deriveSessionAesKey(
      keyPair.privateKey,
      peerCopy,
      sessionIdCopy
    );
    // Canonical order: Initiator pubkey first, Responder pubkey second
    session.sas = await deriveShortAuthString(peerCopy, publicKeyRaw);
    session.status = 'SAS_PENDING';

    return session;
  }

  /**
   * Initiator (Alice): processes Responder's ECDH_REPLY (pubKey32 + echoedSessionId4),
   * derives the identical AES-256-GCM key and canonical 4-Emoji SAS.
   */
  public async completeHandshake(
    responderPubKey32: Uint8Array,
    echoedSessionId4: Uint8Array
  ): Promise<SasVerification> {
    if (
      this.role !== 'initiator' ||
      this.status !== 'AWAITING_PEER' ||
      !this.ownKeyPair ||
      !this.ownPublicKeyRaw ||
      !this.sessionId
    ) {
      throw new EcdhSessionError(
        'INVALID_STATE',
        'Session is not awaiting a peer ECDH_REPLY.'
      );
    }

    if (
      echoedSessionId4.length !== ECDH_CONSTANTS.SESSION_ID_BYTES ||
      !bytesEqual(echoedSessionId4, this.sessionId)
    ) {
      throw new EcdhSessionError(
        'SESSION_MISMATCH',
        'Received ECDH_REPLY session ID does not match active handshake.'
      );
    }

    const peerCopy = new Uint8Array(responderPubKey32);
    this.peerPublicKeyRaw = peerCopy;
    this.aesKey = await deriveSessionAesKey(
      this.ownKeyPair.privateKey,
      peerCopy,
      this.sessionId
    );
    // Canonical order: Initiator pubkey first, Responder pubkey second
    this.sas = await deriveShortAuthString(this.ownPublicKeyRaw, peerCopy);
    this.status = 'SAS_PENDING';
    return this.sas;
  }

  public confirmSasMatch(): void {
    if (this.status !== 'SAS_PENDING' || !this.aesKey || !this.sas) {
      throw new EcdhSessionError(
        'INVALID_STATE',
        'Cannot confirm SAS before key agreement completes.'
      );
    }
    this.status = 'VERIFIED';
  }

  public abortMitm(): void {
    this.wipeSecrets();
    this.status = 'ABORTED_MITM';
  }

  /**
   * Zeroizes all in-memory key material, session identifiers, and counters.
   */
  public destroySession(): void {
    this.wipeSecrets();
    this.status = 'DESTROYED';
  }

  private wipeSecrets(): void {
    this.ownPublicKeyRaw?.fill(0);
    this.peerPublicKeyRaw?.fill(0);
    this.sessionId?.fill(0);
    this.ownPublicKeyRaw = null;
    this.peerPublicKeyRaw = null;
    this.sessionId = null;
    this.ownKeyPair = null;
    this.aesKey = null;
    this.sas = null;
    this.sendCounter = 0;
    this.lastReceivedCounter = 0;
  }

  public getStatus(): EcdhSessionStatus {
    return this.status;
  }

  public getOwnPublicKeyRaw(): Uint8Array {
    if (!this.ownPublicKeyRaw) {
      throw new EcdhSessionError('INVALID_STATE', 'Session has been destroyed.');
    }
    return new Uint8Array(this.ownPublicKeyRaw);
  }

  public getSessionId(): Uint8Array {
    if (!this.sessionId) {
      throw new EcdhSessionError('INVALID_STATE', 'Session has been destroyed.');
    }
    return new Uint8Array(this.sessionId);
  }

  public getSas(): SasVerification | null {
    return this.sas;
  }

  public getSendCounter(): number {
    return this.sendCounter;
  }

  public getLastReceivedCounter(): number {
    return this.lastReceivedCounter;
  }

  public getSnapshot(): EcdhSessionSnapshot {
    return {
      role: this.role,
      status: this.status,
      sessionIdHex: this.sessionId ? bytesToHexCompact(this.sessionId) : '00000000',
      ownPublicKeyHex: this.ownPublicKeyRaw
        ? bytesToHexCompact(this.ownPublicKeyRaw)
        : '',
      peerPublicKeyHex: this.peerPublicKeyRaw
        ? bytesToHexCompact(this.peerPublicKeyRaw)
        : null,
      sas: this.sas,
      sendCounter: this.sendCounter,
      lastReceivedCounter: this.lastReceivedCounter,
    };
  }

  /**
   * Encrypts a message with AES-256-GCM using a fresh 12-byte IV, monotonic messageCounter,
   * and AAD binding (sessionId || messageCounter || packetFlagsByte).
   */
  public async encryptMessage(
    plaintext: Uint8Array,
    packetFlagsByte: number
  ): Promise<EcdhEncryptedMessage> {
    if (this.status !== 'VERIFIED' || !this.aesKey || !this.sessionId) {
      throw new EcdhSessionError(
        'INVALID_STATE',
        'Session must be SAS-verified before encrypting messages.'
      );
    }

    const cryptoApi = getCryptoApi();
    const nextCounter = (this.sendCounter + 1) >>> 0;
    const iv = cryptoApi.getRandomValues(
      new Uint8Array(ECDH_CONSTANTS.IV_BYTES)
    );
    const aad = buildSessionAad(this.sessionId, nextCounter, packetFlagsByte);

    const cipherBuf = await cryptoApi.subtle.encrypt(
      {
        name: 'AES-GCM',
        iv: toStrictUint8Array(iv),
        additionalData: aad,
        tagLength: 128,
      },
      this.aesKey,
      toStrictUint8Array(plaintext)
    );

    this.sendCounter = nextCounter;

    return {
      messageCounter: nextCounter,
      iv,
      ciphertext: new Uint8Array(cipherBuf),
    };
  }

  /**
   * Decrypts an ECDH_DATA message with strict sessionId, replay counter, and AES-GCM AAD verification.
   */
  public async decryptMessage(
    messageCounter: number,
    iv: Uint8Array,
    ciphertext: Uint8Array,
    packetFlagsByte: number,
    expectedSessionId?: Uint8Array
  ): Promise<Uint8Array> {
    if (this.status !== 'VERIFIED' || !this.aesKey || !this.sessionId) {
      throw new EcdhSessionError(
        'INVALID_STATE',
        'No verified E2EE session is active.'
      );
    }

    if (
      expectedSessionId &&
      !bytesEqual(expectedSessionId, this.sessionId)
    ) {
      throw new EcdhSessionError(
        'SESSION_MISMATCH',
        'Packet session ID does not match active E2EE session.'
      );
    }

    // Strict monotonic replay protection
    if (messageCounter <= 0 || messageCounter <= this.lastReceivedCounter) {
      throw new EcdhSessionError(
        'REPLAY_DETECTED',
        `Acoustic replay rejected: message counter #${messageCounter} <= last verified #${this.lastReceivedCounter}.`
      );
    }

    if (
      iv.length !== ECDH_CONSTANTS.IV_BYTES ||
      ciphertext.length < ECDH_CONSTANTS.GCM_TAG_BYTES
    ) {
      throw new EcdhSessionError(
        'AUTH_FAILED',
        'Malformed ECDH_DATA payload (invalid IV or truncated GCM tag).'
      );
    }

    const cryptoApi = getCryptoApi();
    const aad = buildSessionAad(this.sessionId, messageCounter, packetFlagsByte);

    try {
      const plainBuf = await cryptoApi.subtle.decrypt(
        {
          name: 'AES-GCM',
          iv: toStrictUint8Array(iv),
          additionalData: aad,
          tagLength: 128,
        },
        this.aesKey,
        toStrictUint8Array(ciphertext)
      );

      // Update replay watermark ONLY after cryptographic authentication succeeds
      this.lastReceivedCounter = messageCounter;
      return new Uint8Array(plainBuf);
    } catch {
      throw new EcdhSessionError(
        'AUTH_FAILED',
        'AES-256-GCM authentication failed — tampered ciphertext, wrong session, or altered header flags.'
      );
    }
  }
}
