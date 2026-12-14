import { describe, expect, it } from 'vitest';
import {
  buildEcdhDataFlagsByte,
  decodeFrame,
  encodeEcdhDataFrame,
  encodeEcdhInitFrame,
  encodeEcdhReplyFrame,
  parseEcdhDataPayload,
  parseEcdhHandshakePayload,
} from '../../audio/protocol';
import {
  deriveShortAuthString,
  ECDH_CONSTANTS,
  EcdhSession,
  EcdhSessionError,
  SAS_EMOJI_TABLE,
  verifySasMatch,
} from '../ecdhSession';

describe('SonicDrop v2.0.0 — X25519 ECDH, HKDF-SHA256 & 4-Emoji SAS Engine', () => {
  it('provides a curated table of 64 visually distinct, uniquely labeled SAS emojis', () => {
    expect(SAS_EMOJI_TABLE.length).toBe(64);
    const uniqueEmojis = new Set(SAS_EMOJI_TABLE.map((e) => e.emoji));
    const uniqueLabels = new Set(SAS_EMOJI_TABLE.map((e) => e.label));
    expect(uniqueEmojis.size).toBe(64);
    expect(uniqueLabels.size).toBe(64);
  });

  it('performs ephemeral X25519 key agreement and derives identical HKDF-SHA256 AES-256-GCM keys and 4-Emoji SAS', async () => {
    const alice = await EcdhSession.createInitiator();
    const alicePub = alice.getOwnPublicKeyRaw();
    const sessionId = alice.getSessionId();

    expect(alicePub.length).toBe(ECDH_CONSTANTS.PUBLIC_KEY_BYTES);
    expect(sessionId.length).toBe(ECDH_CONSTANTS.SESSION_ID_BYTES);
    expect(alice.getStatus()).toBe('AWAITING_PEER');

    const bob = await EcdhSession.createResponder(alicePub, sessionId);
    const bobPub = bob.getOwnPublicKeyRaw();
    expect(bobPub.length).toBe(32);
    expect(bob.getStatus()).toBe('SAS_PENDING');

    const aliceSas = await alice.completeHandshake(bobPub, bob.getSessionId());
    const bobSas = bob.getSas();
    expect(bobSas).not.toBeNull();
    expect(alice.getStatus()).toBe('SAS_PENDING');

    // Canonical SAS equality check
    expect(verifySasMatch(aliceSas, bobSas!)).toBe(true);
    expect(aliceSas.formatted).toBe(bobSas!.formatted);
    expect(aliceSas.emojis.length).toBe(4);

    // Confirm SAS on both sides and test bidirectional AES-256-GCM encryption
    alice.confirmSasMatch();
    bob.confirmSasMatch();

    const flagsByte = buildEcdhDataFlagsByte({ payloadKind: 'text' });
    const msg1 = 'AIRGAP-SECRET: 9921-ALPHA';
    const sealed1 = await alice.encryptMessage(
      new TextEncoder().encode(msg1),
      flagsByte
    );
    expect(sealed1.messageCounter).toBe(1);
    expect(sealed1.iv.length).toBe(12);

    const decrypted1 = await bob.decryptMessage(
      sealed1.messageCounter,
      sealed1.iv,
      sealed1.ciphertext,
      flagsByte
    );
    expect(new TextDecoder().decode(decrypted1)).toBe(msg1);

    // Reverse direction (Bob -> Alice)
    const msg2 = 'ACK-CONFIRMED-BY-BOB';
    const sealed2 = await bob.encryptMessage(
      new TextEncoder().encode(msg2),
      flagsByte
    );
    const decrypted2 = await alice.decryptMessage(
      sealed2.messageCounter,
      sealed2.iv,
      sealed2.ciphertext,
      flagsByte
    );
    expect(new TextDecoder().decode(decrypted2)).toBe(msg2);

    alice.destroySession();
    bob.destroySession();
  });

  it('guarantees 4-Emoji SAS mismatch when a MITM attacker substitutes an X25519 public key', async () => {
    const alice = await EcdhSession.createInitiator();
    const eve = await EcdhSession.createInitiator();

    // Eve intercepts Alice's ECDH_INIT and gives Bob Eve's public key
    const bob = await EcdhSession.createResponder(
      eve.getOwnPublicKeyRaw(),
      alice.getSessionId()
    );

    // Eve intercepts Bob's ECDH_REPLY and gives Alice Eve's public key
    const aliceSas = await alice.completeHandshake(
      eve.getOwnPublicKeyRaw(),
      alice.getSessionId()
    );
    const bobSas = bob.getSas()!;

    expect(verifySasMatch(aliceSas, bobSas)).toBe(false);
    expect(aliceSas.digestHex).not.toBe(bobSas.digestHex);

    // Direct helper check for deterministic SAS derivation
    const directCheck = await deriveShortAuthString(
      alice.getOwnPublicKeyRaw(),
      eve.getOwnPublicKeyRaw()
    );
    expect(verifySasMatch(aliceSas, directCheck)).toBe(true);

    alice.abortMitm();
    bob.abortMitm();
    eve.destroySession();
    expect(alice.getStatus()).toBe('ABORTED_MITM');
    expect(bob.getStatus()).toBe('ABORTED_MITM');
  });

  it('strictly rejects replayed packets, tampered ciphertexts, altered AAD flags, and wrong session IDs', async () => {
    const alice = await EcdhSession.createInitiator();
    const bob = await EcdhSession.createResponder(
      alice.getOwnPublicKeyRaw(),
      alice.getSessionId()
    );
    await alice.completeHandshake(bob.getOwnPublicKeyRaw(), bob.getSessionId());
    alice.confirmSasMatch();
    bob.confirmSasMatch();

    const flagsByte = buildEcdhDataFlagsByte({ payloadKind: 'wifi' });
    const sealed1 = await alice.encryptMessage(
      new TextEncoder().encode('WIFI:S:Vault;T:WPA;P:Key1;;'),
      flagsByte
    );

    // Legitimate first delivery succeeds
    const plain1 = await bob.decryptMessage(
      sealed1.messageCounter,
      sealed1.iv,
      sealed1.ciphertext,
      flagsByte
    );
    expect(new TextDecoder().decode(plain1)).toBe('WIFI:S:Vault;T:WPA;P:Key1;;');
    expect(bob.getLastReceivedCounter()).toBe(1);

    // 1. Replay exact same packet (counter 1 <= lastReceivedCounter 1) -> REPLAY_DETECTED
    await expect(
      bob.decryptMessage(
        sealed1.messageCounter,
        sealed1.iv,
        sealed1.ciphertext,
        flagsByte
      )
    ).rejects.toMatchObject({
      name: 'EcdhSessionError',
      code: 'REPLAY_DETECTED',
    });

    // 2. Forged packet with huge counter (999) and tampered ciphertext -> AUTH_FAILED
    //    AND must NOT advance Bob's replay counter!
    const tamperedCipher = new Uint8Array(sealed1.ciphertext);
    tamperedCipher[0] ^= 0xff;
    await expect(
      bob.decryptMessage(999, sealed1.iv, tamperedCipher, flagsByte)
    ).rejects.toMatchObject({
      name: 'EcdhSessionError',
      code: 'AUTH_FAILED',
    });
    expect(bob.getLastReceivedCounter()).toBe(1);

    // 3. Altered header flags (AAD tamper) -> AUTH_FAILED
    const sealed2 = await alice.encryptMessage(
      new TextEncoder().encode('SECOND-MESSAGE'),
      flagsByte
    );
    const forgedFlags = flagsByte ^ 0x04; // flip ACK bit in FLG
    await expect(
      bob.decryptMessage(
        sealed2.messageCounter,
        sealed2.iv,
        sealed2.ciphertext,
        forgedFlags
      )
    ).rejects.toMatchObject({
      name: 'EcdhSessionError',
      code: 'AUTH_FAILED',
    });

    // 4. Mismatched sessionId -> SESSION_MISMATCH
    const wrongSid = new Uint8Array(alice.getSessionId());
    wrongSid[0] ^= 0xff;
    await expect(
      bob.decryptMessage(
        sealed2.messageCounter,
        sealed2.iv,
        sealed2.ciphertext,
        flagsByte,
        wrongSid
      )
    ).rejects.toMatchObject({
      name: 'EcdhSessionError',
      code: 'SESSION_MISMATCH',
    });

    // 5. Genuine message #2 still succeeds cleanly after all rejected attacks
    const plain2 = await bob.decryptMessage(
      sealed2.messageCounter,
      sealed2.iv,
      sealed2.ciphertext,
      flagsByte
    );
    expect(new TextDecoder().decode(plain2)).toBe('SECOND-MESSAGE');
    expect(bob.getLastReceivedCounter()).toBe(2);

    alice.destroySession();
    bob.destroySession();
  });

  it('zeroizes key material on destroySession() and blocks further cryptographic operations', async () => {
    const alice = await EcdhSession.createInitiator();
    const bob = await EcdhSession.createResponder(
      alice.getOwnPublicKeyRaw(),
      alice.getSessionId()
    );
    await alice.completeHandshake(bob.getOwnPublicKeyRaw(), bob.getSessionId());
    alice.confirmSasMatch();

    alice.destroySession();
    expect(alice.getStatus()).toBe('DESTROYED');
    expect(alice.getSas()).toBeNull();
    expect(alice.getSnapshot().ownPublicKeyHex).toBe('');
    expect(alice.getSnapshot().sessionIdHex).toBe('00000000');

    await expect(
      alice.encryptMessage(new TextEncoder().encode('blocked'), 0xc1)
    ).rejects.toBeInstanceOf(EcdhSessionError);

    bob.destroySession();
  });
});

describe('SonicDrop v2.0.0 — ECDH Acoustic Framing with Hamming(7,4) FEC & CRC-8', () => {
  it('serializes, repairs single-bit flips, and deserializes ECDH_INIT, ECDH_REPLY, and ECDH_DATA frames', async () => {
    const alice = await EcdhSession.createInitiator();

    // 1. ECDH_INIT over acoustic framing with 2 scattered single-bit flips
    const initFrame = encodeEcdhInitFrame(
      alice.getOwnPublicKeyRaw(),
      alice.getSessionId()
    );
    expect(initFrame.flags.packetType).toBe('ecdh_init');
    expect(initFrame.lengthByte).toBe(36);
    expect(initFrame.bytes.length).toBe(3 + 36 + 36 + 1); // 76 bytes

    const noisyInit = new Uint8Array(initFrame.bytes);
    noisyInit[4] ^= 0b0100_0000; // flip 1 bit in pubkey
    noisyInit[38] ^= 0b0000_0010; // flip 1 bit in sessionId

    const decodedInit = decodeFrame(noisyInit);
    expect(decodedInit.valid).toBe(true);
    expect(decodedInit.crcValid).toBe(true);
    expect(decodedInit.repairedBits).toBe(2);
    expect(decodedInit.flags.packetType).toBe('ecdh_init');

    const parsedInit = parseEcdhHandshakePayload(decodedInit.payloadBytes);
    expect(parsedInit).not.toBeNull();
    expect(parsedInit!.publicKey).toEqual(alice.getOwnPublicKeyRaw());
    expect(parsedInit!.sessionId).toEqual(alice.getSessionId());

    // 2. ECDH_REPLY over acoustic framing with 1 bit flip in FEC parity
    const bob = await EcdhSession.createResponder(
      parsedInit!.publicKey,
      parsedInit!.sessionId
    );
    const replyFrame = encodeEcdhReplyFrame(
      bob.getOwnPublicKeyRaw(),
      bob.getSessionId()
    );
    expect(replyFrame.flags.packetType).toBe('ecdh_reply');

    const noisyReply = new Uint8Array(replyFrame.bytes);
    noisyReply[3 + 36 + 5] ^= 0b0001_0000; // flip 1 bit in Hamming FEC parity section

    const decodedReply = decodeFrame(noisyReply);
    expect(decodedReply.valid).toBe(true);
    expect(decodedReply.repairedBits).toBe(1);
    expect(decodedReply.flags.packetType).toBe('ecdh_reply');

    const parsedReply = parseEcdhHandshakePayload(decodedReply.payloadBytes);
    expect(parsedReply).not.toBeNull();

    const aliceSas = await alice.completeHandshake(
      parsedReply!.publicKey,
      parsedReply!.sessionId
    );
    expect(verifySasMatch(aliceSas, bob.getSas()!)).toBe(true);

    alice.confirmSasMatch();
    bob.confirmSasMatch();

    // 3. ECDH_DATA over acoustic framing with scattered single-bit flips
    const dataFlagsByte = buildEcdhDataFlagsByte({
      ackRequest: true,
      payloadKind: 'code',
    });
    const secretCode = 'export const key = "v2-airgap";';
    const sealed = await alice.encryptMessage(
      new TextEncoder().encode(secretCode),
      dataFlagsByte
    );
    const dataFrame = encodeEcdhDataFrame(
      sealed.messageCounter,
      sealed.iv,
      sealed.ciphertext,
      { ackRequest: true, payloadKind: 'code' }
    );
    expect(dataFrame.flagsByte).toBe(dataFlagsByte);
    expect(dataFrame.flags.packetType).toBe('ecdh_data');
    expect(dataFrame.flags.encrypted).toBe(true);

    const noisyData = new Uint8Array(dataFrame.bytes);
    noisyData[3] ^= 0b0001_0000; // 1 bit flip in counter
    noisyData[12] ^= 0b0000_0001; // 1 bit flip in IV
    noisyData[25] ^= 0b0010_0000; // 1 bit flip in ciphertext

    const decodedData = decodeFrame(noisyData);
    expect(decodedData.valid).toBe(true);
    expect(decodedData.repairedBits).toBe(3);
    expect(decodedData.flags.packetType).toBe('ecdh_data');
    expect(decodedData.flagsByte).toBe(dataFlagsByte);

    const parsedData = parseEcdhDataPayload(decodedData.payloadBytes);
    expect(parsedData).not.toBeNull();
    expect(parsedData!.messageCounter).toBe(1);

    const decrypted = await bob.decryptMessage(
      parsedData!.messageCounter,
      parsedData!.iv,
      parsedData!.ciphertext,
      decodedData.flagsByte
    );
    expect(new TextDecoder().decode(decrypted)).toBe(secretCode);

    // 4. Double-bit burst in same nibble of ECDH_INIT is caught by CRC-8
    const corruptedInit = new Uint8Array(initFrame.bytes);
    corruptedInit[6] ^= 0b0011_0000; // 2 bits in same high nibble
    const rejected = decodeFrame(corruptedInit);
    expect(rejected.valid).toBe(false);
    expect(rejected.crcValid).toBe(false);

    alice.destroySession();
    bob.destroySession();
  });
});
