import {
  CODE_TO_PACKET_TYPE,
  CODE_TO_PAYLOAD_KIND,
  PACKET_TYPE_CODES,
  PAYLOAD_KIND_CODES,
  PROTOCOL_CONSTANTS,
  type PacketType,
  type PayloadKind,
} from './config';

export interface FrameFlags {
  encrypted: boolean;
  compressed: boolean;
  ackRequest: boolean;
  payloadKind: PayloadKind;
  packetType: PacketType;
}

export interface EncodedFrame {
  preamble: number;
  flagsByte: number;
  flags: FrameFlags;
  lengthByte: number;
  rawPayloadBytes: Uint8Array;
  wirePayloadBytes: Uint8Array;
  fecParityBytes: Uint8Array;
  crc8: number;
  bytes: Uint8Array;
  bits: number[];
  compressionSavedBytes: number;
}

export interface DecodedFrameResult {
  valid: boolean;
  crcValid: boolean;
  flagsByte: number;
  flags: FrameFlags;
  payloadBytes: Uint8Array;
  rawWireBytes: Uint8Array;
  expectedCrc8: number;
  computedCrc8: number;
  repairedBits: number;
  uncorrectableDetected: boolean;
  error?: string;
}

/**
 * Dictionary of common high-frequency substrings in URLs, Wi-Fi payloads,
 * JSON, code snippets, and vCards for fast lightweight acoustic compression.
 */
const DICTIONARY_TOKENS: readonly string[] = [
  'https://github.com/',
  'https://www.',
  'https://',
  'http://',
  'WIFI:S:',
  ';T:WPA2;P:',
  ';T:WPA;P:',
  ';T:WEP;P:',
  ';H:false;;',
  ';H:true;;',
  'BEGIN:VCARD\nVERSION:3.0\n',
  'END:VCARD',
  'function ',
  'const ',
  'return ',
  'export ',
  'import ',
  '.com/',
  '.org/',
  '.dev/',
  'localhost:',
  'Bearer ',
  'application/json',
  '": "',
  '","',
  'true',
  'false',
  'null',
];

const ESCAPE_BYTE = 0xfe;
const DICT_MARKER = 0x01;
const LZ_MARKER = 0x02;
const LITERAL_ESCAPE_MARKER = 0x00;

/**
 * Lightweight dictionary + LZ77-style byte compressor tuned for short
 * URLs, JSON, Wi-Fi configs, and code snippets.
 */
export function compressBytes(input: Uint8Array): Uint8Array {
  if (input.length < 6) {
    return input;
  }

  const textDecoder = new TextDecoder('utf-8', { fatal: false });
  const textEncoder = new TextEncoder();
  const dictEncoded = DICTIONARY_TOKENS.map((t) => textEncoder.encode(t));

  // Verify input is clean UTF-8 compatible or raw bytes; dictionary matching works directly on bytes!
  void textDecoder;

  const out: number[] = [];
  let i = 0;

  while (i < input.length) {
    // 1. Try dictionary token match (longest first)
    let bestDictIdx = -1;
    let bestDictLen = 0;

    for (let d = 0; d < dictEncoded.length; d++) {
      const tok = dictEncoded[d];
      if (tok.length <= bestDictLen || i + tok.length > input.length) continue;
      let match = true;
      for (let k = 0; k < tok.length; k++) {
        if (input[i + k] !== tok[k]) {
          match = false;
          break;
        }
      }
      if (match) {
        bestDictIdx = d;
        bestDictLen = tok.length;
      }
    }

    // 2. Try LZ77 back-reference match within 255-byte sliding window
    let bestLzDist = 0;
    let bestLzLen = 0;
    const windowStart = Math.max(0, i - 255);
    for (let j = windowStart; j < i; j++) {
      let len = 0;
      while (
        len < 255 &&
        i + len < input.length &&
        input[j + len] === input[i + len]
      ) {
        len++;
      }
      if (len >= 5 && len > bestLzLen) {
        bestLzLen = len;
        bestLzDist = i - j;
      }
    }

    // Dictionary token costs 3 bytes (ESCAPE, DICT_MARKER, idx) -> profitable if len >= 4
    // LZ token costs 4 bytes (ESCAPE, LZ_MARKER, dist, len) -> profitable if len >= 5
    const dictGain = bestDictIdx >= 0 ? bestDictLen - 3 : 0;
    const lzGain = bestLzLen >= 5 ? bestLzLen - 4 : 0;

    if (dictGain > 0 && dictGain >= lzGain) {
      out.push(ESCAPE_BYTE, DICT_MARKER, bestDictIdx);
      i += bestDictLen;
    } else if (lzGain > 0) {
      out.push(ESCAPE_BYTE, LZ_MARKER, bestLzDist, bestLzLen);
      i += bestLzLen;
    } else {
      const b = input[i];
      if (b === ESCAPE_BYTE) {
        out.push(ESCAPE_BYTE, LITERAL_ESCAPE_MARKER);
      } else {
        out.push(b);
      }
      i++;
    }
  }

  return new Uint8Array(out);
}

/**
 * Reverses `compressBytes`. Returns null if the compressed stream is malformed.
 */
export function decompressBytes(input: Uint8Array): Uint8Array | null {
  const textEncoder = new TextEncoder();
  const dictEncoded = DICTIONARY_TOKENS.map((t) => textEncoder.encode(t));
  const out: number[] = [];
  let i = 0;

  while (i < input.length) {
    const b = input[i];
    if (b !== ESCAPE_BYTE) {
      out.push(b);
      i++;
      continue;
    }

    if (i + 1 >= input.length) return null;
    const marker = input[i + 1];

    if (marker === LITERAL_ESCAPE_MARKER) {
      out.push(ESCAPE_BYTE);
      i += 2;
    } else if (marker === DICT_MARKER) {
      if (i + 2 >= input.length) return null;
      const dictIdx = input[i + 2];
      if (dictIdx >= dictEncoded.length) return null;
      const tok = dictEncoded[dictIdx];
      for (let k = 0; k < tok.length; k++) {
        out.push(tok[k]);
      }
      i += 3;
    } else if (marker === LZ_MARKER) {
      if (i + 3 >= input.length) return null;
      const dist = input[i + 2];
      const len = input[i + 3];
      if (dist === 0 || dist > out.length) return null;
      const start = out.length - dist;
      for (let k = 0; k < len; k++) {
        out.push(out[start + k]);
      }
      i += 4;
    } else {
      return null;
    }

    // Safety cap against corrupted length expansion
    if (out.length > 4096) return null;
  }

  return new Uint8Array(out);
}

/**
 * Computes standard CRC-8 (polynomial 0x07, init 0x00) over a byte array.
 */
export function computeCrc8(data: Uint8Array): number {
  let crc = 0x00;
  for (let i = 0; i < data.length; i++) {
    crc ^= data[i];
    for (let bit = 0; bit < 8; bit++) {
      if ((crc & 0x80) !== 0) {
        crc = ((crc << 1) ^ 0x07) & 0xff;
      } else {
        crc = (crc << 1) & 0xff;
      }
    }
  }
  return crc;
}

/**
 * Computes a 4-bit extended Hamming(7,4) parity nibble for a 4-bit data nibble.
 * Codeword positions (1-based): [p1, p2, d1, p3, d2, d3, d4]
 * Parity nibble bit layout: bit3=p0 (overall even parity), bit2=p3, bit1=p2, bit0=p1.
 */
export function computeHammingParityNibble(dataNibble: number): number {
  const n = dataNibble & 0x0f;
  const d1 = (n >> 3) & 1;
  const d2 = (n >> 2) & 1;
  const d3 = (n >> 1) & 1;
  const d4 = n & 1;

  const p1 = d1 ^ d2 ^ d4;
  const p2 = d1 ^ d3 ^ d4;
  const p3 = d2 ^ d3 ^ d4;
  const p0 = p1 ^ p2 ^ d1 ^ p3 ^ d2 ^ d3 ^ d4;

  return (p0 << 3) | (p3 << 2) | (p2 << 1) | p1;
}

/**
 * Decodes and repairs a single 4-bit data nibble using its 4-bit Hamming(7,4)+SECDED parity nibble.
 * Repairs any single-bit flip in either the data nibble or the parity nibble,
 * and flags double-bit errors within the 8-bit extended codeword.
 */
export function repairHammingNibble(
  dataNibble: number,
  parityNibble: number
): {
  repairedData: number;
  repairedParity: number;
  corrected: boolean;
  doubleBitError: boolean;
} {
  const n = dataNibble & 0x0f;
  const p = parityNibble & 0x0f;

  let d1 = (n >> 3) & 1;
  let d2 = (n >> 2) & 1;
  let d3 = (n >> 1) & 1;
  let d4 = n & 1;

  let p1 = p & 1;
  let p2 = (p >> 1) & 1;
  let p3 = (p >> 2) & 1;
  let p0 = (p >> 3) & 1;

  const s1 = p1 ^ d1 ^ d2 ^ d4;
  const s2 = p2 ^ d1 ^ d3 ^ d4;
  const s3 = p3 ^ d2 ^ d3 ^ d4;
  const syndrome = (s3 << 2) | (s2 << 1) | s1;

  const overallParity = p0 ^ p1 ^ p2 ^ d1 ^ p3 ^ d2 ^ d3 ^ d4;

  if (syndrome === 0 && overallParity === 0) {
    return {
      repairedData: n,
      repairedParity: p,
      corrected: false,
      doubleBitError: false,
    };
  }

  if (syndrome === 0 && overallParity === 1) {
    // Error is strictly in overall parity bit p0
    p0 ^= 1;
    return {
      repairedData: n,
      repairedParity: (p0 << 3) | (p3 << 2) | (p2 << 1) | p1,
      corrected: true,
      doubleBitError: false,
    };
  }

  if (syndrome !== 0 && overallParity === 0) {
    // Non-zero syndrome with even overall parity indicates a 2-bit error in this nibble codeword
    return {
      repairedData: n,
      repairedParity: p,
      corrected: false,
      doubleBitError: true,
    };
  }

  // Single-bit error at 1-based position `syndrome` in [p1, p2, d1, p3, d2, d3, d4]
  switch (syndrome) {
    case 1:
      p1 ^= 1;
      break;
    case 2:
      p2 ^= 1;
      break;
    case 3:
      d1 ^= 1;
      break;
    case 4:
      p3 ^= 1;
      break;
    case 5:
      d2 ^= 1;
      break;
    case 6:
      d3 ^= 1;
      break;
    case 7:
      d4 ^= 1;
      break;
  }

  const repairedData = (d1 << 3) | (d2 << 2) | (d3 << 1) | d4;
  const repairedParity = (p0 << 3) | (p3 << 2) | (p2 << 1) | p1;

  return {
    repairedData,
    repairedParity,
    corrected: true,
    doubleBitError: false,
  };
}

/**
 * Generates packed Hamming(7,4) FEC parity nibbles for a payload byte array.
 * Each input byte produces 1 output byte: high parity nibble (bits 7..4) + low parity nibble (bits 3..0).
 */
export function encodeHammingParityBytes(payload: Uint8Array): Uint8Array {
  const parityBytes = new Uint8Array(payload.length);
  for (let i = 0; i < payload.length; i++) {
    const hi = (payload[i] >> 4) & 0x0f;
    const lo = payload[i] & 0x0f;
    const pHi = computeHammingParityNibble(hi);
    const pLo = computeHammingParityNibble(lo);
    parityBytes[i] = (pHi << 4) | pLo;
  }
  return parityBytes;
}

/**
 * Applies Hamming(7,4) single-bit error correction across all payload bytes and their parity nibbles.
 */
export function repairPayloadWithHamming(
  payload: Uint8Array,
  parityBytes: Uint8Array
): {
  repairedPayload: Uint8Array;
  repairedBits: number;
  doubleBitErrorDetected: boolean;
} {
  const len = Math.min(payload.length, parityBytes.length);
  const repairedPayload = new Uint8Array(len);
  let repairedBits = 0;
  let doubleBitErrorDetected = false;

  for (let i = 0; i < len; i++) {
    const hi = (payload[i] >> 4) & 0x0f;
    const lo = payload[i] & 0x0f;
    const pHi = (parityBytes[i] >> 4) & 0x0f;
    const pLo = parityBytes[i] & 0x0f;

    const hiRes = repairHammingNibble(hi, pHi);
    const loRes = repairHammingNibble(lo, pLo);

    if (hiRes.corrected) repairedBits++;
    if (loRes.corrected) repairedBits++;
    if (hiRes.doubleBitError || loRes.doubleBitError) {
      doubleBitErrorDetected = true;
    }

    repairedPayload[i] = (hiRes.repairedData << 4) | loRes.repairedData;
  }

  return { repairedPayload, repairedBits, doubleBitErrorDetected };
}

export function packFlagsByte(flags: FrameFlags): number {
  let b = 0;
  if (flags.encrypted) b |= PROTOCOL_CONSTANTS.FLAG_ENCRYPTED;
  if (flags.compressed) b |= PROTOCOL_CONSTANTS.FLAG_COMPRESSED;
  if (flags.ackRequest) b |= PROTOCOL_CONSTANTS.FLAG_ACK_REQUEST;
  const kindCode = PAYLOAD_KIND_CODES[flags.payloadKind] ?? 0;
  b |= (kindCode << PROTOCOL_CONSTANTS.PAYLOAD_KIND_SHIFT) & PROTOCOL_CONSTANTS.PAYLOAD_KIND_MASK;
  const typeCode = PACKET_TYPE_CODES[flags.packetType ?? 'standard'] ?? 0;
  b |= (typeCode << PROTOCOL_CONSTANTS.PACKET_TYPE_SHIFT) & PROTOCOL_CONSTANTS.PACKET_TYPE_MASK;
  return b & 0xff;
}

export function unpackFlagsByte(flagsByte: number): FrameFlags {
  const kindCode =
    (flagsByte & PROTOCOL_CONSTANTS.PAYLOAD_KIND_MASK) >>
    PROTOCOL_CONSTANTS.PAYLOAD_KIND_SHIFT;
  const typeCode =
    (flagsByte & PROTOCOL_CONSTANTS.PACKET_TYPE_MASK) >>
    PROTOCOL_CONSTANTS.PACKET_TYPE_SHIFT;
  return {
    encrypted: (flagsByte & PROTOCOL_CONSTANTS.FLAG_ENCRYPTED) !== 0,
    compressed: (flagsByte & PROTOCOL_CONSTANTS.FLAG_COMPRESSED) !== 0,
    ackRequest: (flagsByte & PROTOCOL_CONSTANTS.FLAG_ACK_REQUEST) !== 0,
    payloadKind: CODE_TO_PAYLOAD_KIND[kindCode] ?? 'text',
    packetType: CODE_TO_PACKET_TYPE[typeCode] ?? 'standard',
  };
}

export function bytesToBits(bytes: Uint8Array): number[] {
  const bits: number[] = [];
  for (let i = 0; i < bytes.length; i++) {
    for (let bit = 7; bit >= 0; bit--) {
      bits.push((bytes[i] >> bit) & 1);
    }
  }
  return bits;
}

export function bitsToBytes(bits: readonly number[]): Uint8Array {
  const byteCount = Math.floor(bits.length / 8);
  const bytes = new Uint8Array(byteCount);
  for (let i = 0; i < byteCount; i++) {
    let val = 0;
    for (let b = 0; b < 8; b++) {
      val = (val << 1) | (bits[i * 8 + b] ? 1 : 0);
    }
    bytes[i] = val;
  }
  return bytes;
}

export interface EncodeFrameOptions {
  encrypted?: boolean;
  ackRequest?: boolean;
  enableCompression?: boolean;
  payloadKind?: PayloadKind;
  packetType?: PacketType;
}

/**
 * Encodes raw payload bytes into a complete SonicDrop acoustic frame:
 * [Preamble: 0xAB] + [Flags: 1B] + [Length: 1B] + [Payload: NB] + [Hamming(7,4) FEC: NB] + [CRC-8: 1B]
 */
export function encodeFrame(
  rawPayload: Uint8Array,
  options: EncodeFrameOptions = {}
): EncodedFrame {
  const {
    encrypted = false,
    ackRequest = false,
    enableCompression = true,
    payloadKind = 'text',
    packetType = 'standard',
  } = options;

  let wirePayload = rawPayload;
  let compressed = false;
  let compressionSavedBytes = 0;

  // Don't compress encrypted ciphertext or binary ECDH handshake/data frames
  if (
    packetType === 'standard' &&
    enableCompression &&
    !encrypted &&
    rawPayload.length >= 6
  ) {
    const candidate = compressBytes(rawPayload);
    if (candidate.length < rawPayload.length) {
      wirePayload = candidate;
      compressed = true;
      compressionSavedBytes = rawPayload.length - candidate.length;
    }
  }

  if (wirePayload.length > PROTOCOL_CONSTANTS.MAX_PAYLOAD_BYTES) {
    throw new Error(
      `Payload exceeds acoustic frame maximum of ${PROTOCOL_CONSTANTS.MAX_PAYLOAD_BYTES} bytes (got ${wirePayload.length} bytes).`
    );
  }

  const flags: FrameFlags = {
    encrypted: encrypted || packetType === 'ecdh_data',
    compressed,
    ackRequest,
    payloadKind,
    packetType,
  };

  const preamble = PROTOCOL_CONSTANTS.SYNC_PREAMBLE;
  const flagsByte = packFlagsByte(flags);
  const lengthByte = wirePayload.length;
  const fecParityBytes = encodeHammingParityBytes(wirePayload);

  // CRC-8 covers [Flags, Length, ...WirePayload]
  const crcInput = new Uint8Array(2 + wirePayload.length);
  crcInput[0] = flagsByte;
  crcInput[1] = lengthByte;
  crcInput.set(wirePayload, 2);
  const crc8 = computeCrc8(crcInput);

  // Assemble full frame
  const totalBytes = 3 + wirePayload.length + fecParityBytes.length + 1;
  const bytes = new Uint8Array(totalBytes);
  bytes[0] = preamble;
  bytes[1] = flagsByte;
  bytes[2] = lengthByte;
  bytes.set(wirePayload, 3);
  bytes.set(fecParityBytes, 3 + wirePayload.length);
  bytes[totalBytes - 1] = crc8;

  return {
    preamble,
    flagsByte,
    flags,
    lengthByte,
    rawPayloadBytes: rawPayload,
    wirePayloadBytes: wirePayload,
    fecParityBytes,
    crc8,
    bytes,
    bits: bytesToBits(bytes),
    compressionSavedBytes,
  };
}

/**
 * Decodes a received byte frame, applies Hamming(7,4) FEC bit repair,
 * validates CRC-8, and decompresses the payload if flagged.
 */
export function decodeFrame(frameBytes: Uint8Array): DecodedFrameResult {
  if (frameBytes.length < 4) {
    return {
      valid: false,
      crcValid: false,
      flagsByte: 0,
      flags: unpackFlagsByte(0),
      payloadBytes: new Uint8Array(0),
      rawWireBytes: frameBytes,
      expectedCrc8: 0,
      computedCrc8: 0,
      repairedBits: 0,
      uncorrectableDetected: true,
      error: 'Frame too short (minimum 4 bytes required).',
    };
  }

  if (frameBytes[0] !== PROTOCOL_CONSTANTS.SYNC_PREAMBLE) {
    return {
      valid: false,
      crcValid: false,
      flagsByte: frameBytes[1],
      flags: unpackFlagsByte(frameBytes[1]),
      payloadBytes: new Uint8Array(0),
      rawWireBytes: frameBytes,
      expectedCrc8: frameBytes[frameBytes.length - 1],
      computedCrc8: 0,
      repairedBits: 0,
      uncorrectableDetected: true,
      error: `Invalid sync preamble 0x${frameBytes[0].toString(16).toUpperCase().padStart(2, '0')} (expected 0xAB).`,
    };
  }

  const flagsByte = frameBytes[1];
  const flags = unpackFlagsByte(flagsByte);
  const lengthByte = frameBytes[2];
  const expectedFrameLen = 3 + lengthByte * 2 + 1;

  if (frameBytes.length < expectedFrameLen) {
    return {
      valid: false,
      crcValid: false,
      flagsByte,
      flags,
      payloadBytes: new Uint8Array(0),
      rawWireBytes: frameBytes,
      expectedCrc8: frameBytes[frameBytes.length - 1],
      computedCrc8: 0,
      repairedBits: 0,
      uncorrectableDetected: true,
      error: `Truncated frame: expected ${expectedFrameLen} bytes for payload length ${lengthByte}, got ${frameBytes.length}.`,
    };
  }

  const receivedPayload = frameBytes.slice(3, 3 + lengthByte);
  const receivedFec = frameBytes.slice(3 + lengthByte, 3 + lengthByte * 2);
  const expectedCrc8 = frameBytes[3 + lengthByte * 2];

  const { repairedPayload, repairedBits, doubleBitErrorDetected } =
    repairPayloadWithHamming(receivedPayload, receivedFec);

  const crcInput = new Uint8Array(2 + repairedPayload.length);
  crcInput[0] = flagsByte;
  crcInput[1] = lengthByte;
  crcInput.set(repairedPayload, 2);
  const computedCrc8 = computeCrc8(crcInput);

  const crcValid = computedCrc8 === expectedCrc8;

  if (!crcValid) {
    return {
      valid: false,
      crcValid: false,
      flagsByte,
      flags,
      payloadBytes: repairedPayload,
      rawWireBytes: frameBytes.slice(0, expectedFrameLen),
      expectedCrc8,
      computedCrc8,
      repairedBits,
      uncorrectableDetected: true,
      error: `CRC-8 mismatch (expected 0x${expectedCrc8.toString(16).toUpperCase().padStart(2, '0')}, computed 0x${computedCrc8.toString(16).toUpperCase().padStart(2, '0')}). Unrecoverable acoustic corruption.`,
    };
  }

  let finalPayload = repairedPayload;
  if (flags.compressed) {
    const decompressed = decompressBytes(repairedPayload);
    if (!decompressed) {
      return {
        valid: false,
        crcValid: true,
        flagsByte,
        flags,
        payloadBytes: repairedPayload,
        rawWireBytes: frameBytes.slice(0, expectedFrameLen),
        expectedCrc8,
        computedCrc8,
        repairedBits,
        uncorrectableDetected: true,
        error: 'Decompression failed on received payload.',
      };
    }
    finalPayload = decompressed;
  }

  return {
    valid: true,
    crcValid: true,
    flagsByte,
    flags,
    payloadBytes: finalPayload,
    rawWireBytes: frameBytes.slice(0, expectedFrameLen),
    expectedCrc8,
    computedCrc8,
    repairedBits,
    uncorrectableDetected: doubleBitErrorDetected && !crcValid,
  };
}

// ============================================================================
// SonicDrop v2.0.0 — X25519 ECDH Handshake & Encrypted Data Frame Codecs
// ============================================================================

export interface EcdhHandshakePayload {
  publicKey: Uint8Array; // 32 bytes X25519 raw public key
  sessionId: Uint8Array; // 4 bytes session ID
}

export interface EcdhDataPayload {
  messageCounter: number; // 32-bit unsigned monotonic counter
  iv: Uint8Array; // 12 bytes AES-GCM IV
  ciphertext: Uint8Array; // AES-256-GCM ciphertext + 16-byte auth tag
}

function packHandshakeBytes(
  pubKey32: Uint8Array,
  sessionId4: Uint8Array
): Uint8Array {
  if (pubKey32.length !== 32) {
    throw new Error(`ECDH public key must be 32 bytes (got ${pubKey32.length}).`);
  }
  if (sessionId4.length !== 4) {
    throw new Error(`ECDH sessionId must be 4 bytes (got ${sessionId4.length}).`);
  }
  const payload = new Uint8Array(36);
  payload.set(pubKey32, 0);
  payload.set(sessionId4, 32);
  return payload;
}

/**
 * Encodes an ECDH_INIT acoustic frame: [32B Initiator PubKey | 4B SessionId]
 * protected by Hamming(7,4) FEC and CRC-8.
 */
export function encodeEcdhInitFrame(
  initiatorPubKey32: Uint8Array,
  sessionId4: Uint8Array,
  options: { ackRequest?: boolean } = {}
): EncodedFrame {
  const payload = packHandshakeBytes(initiatorPubKey32, sessionId4);
  return encodeFrame(payload, {
    packetType: 'ecdh_init',
    encrypted: false,
    enableCompression: false,
    ackRequest: options.ackRequest ?? false,
    payloadKind: 'text',
  });
}

/**
 * Encodes an ECDH_REPLY acoustic frame: [32B Responder PubKey | 4B SessionId]
 * protected by Hamming(7,4) FEC and CRC-8.
 */
export function encodeEcdhReplyFrame(
  responderPubKey32: Uint8Array,
  sessionId4: Uint8Array,
  options: { ackRequest?: boolean } = {}
): EncodedFrame {
  const payload = packHandshakeBytes(responderPubKey32, sessionId4);
  return encodeFrame(payload, {
    packetType: 'ecdh_reply',
    encrypted: false,
    enableCompression: false,
    ackRequest: options.ackRequest ?? false,
    payloadKind: 'text',
  });
}

/**
 * Parses a 36-byte ECDH_INIT or ECDH_REPLY wire payload.
 */
export function parseEcdhHandshakePayload(
  payloadBytes: Uint8Array
): EcdhHandshakePayload | null {
  if (payloadBytes.length !== 36) return null;
  return {
    publicKey: payloadBytes.slice(0, 32),
    sessionId: payloadBytes.slice(32, 36),
  };
}

/**
 * Computes the exact FLG byte for an ECDH_DATA frame so the sender can bind
 * it into AES-256-GCM AAD before sealing the payload.
 */
export function buildEcdhDataFlagsByte(
  options: { ackRequest?: boolean; payloadKind?: PayloadKind } = {}
): number {
  return packFlagsByte({
    encrypted: true,
    compressed: false,
    ackRequest: options.ackRequest ?? false,
    payloadKind: options.payloadKind ?? 'text',
    packetType: 'ecdh_data',
  });
}

/**
 * Encodes an ECDH_DATA acoustic frame: [4B Counter BE | 12B IV | Ciphertext + 16B GCM Tag]
 * protected by Hamming(7,4) FEC and CRC-8.
 */
export function encodeEcdhDataFrame(
  messageCounter: number,
  iv12: Uint8Array,
  ciphertextWithTag: Uint8Array,
  options: { ackRequest?: boolean; payloadKind?: PayloadKind } = {}
): EncodedFrame {
  if (iv12.length !== 12) {
    throw new Error(`ECDH_DATA IV must be 12 bytes (got ${iv12.length}).`);
  }
  if (ciphertextWithTag.length < 16) {
    throw new Error('ECDH_DATA ciphertext must include a 16-byte GCM tag.');
  }

  const totalLen = 4 + 12 + ciphertextWithTag.length;
  const buf = new ArrayBuffer(totalLen);
  const payload = new Uint8Array(buf);
  const view = new DataView(buf);
  view.setUint32(0, messageCounter >>> 0, false);
  payload.set(iv12, 4);
  payload.set(ciphertextWithTag, 16);

  return encodeFrame(payload, {
    packetType: 'ecdh_data',
    encrypted: true,
    enableCompression: false,
    ackRequest: options.ackRequest ?? false,
    payloadKind: options.payloadKind ?? 'text',
  });
}

/**
 * Parses an ECDH_DATA wire payload into counter, IV, and ciphertext+tag.
 */
export function parseEcdhDataPayload(
  payloadBytes: Uint8Array
): EcdhDataPayload | null {
  if (payloadBytes.length < 32) return null;
  const view = new DataView(
    payloadBytes.buffer,
    payloadBytes.byteOffset,
    payloadBytes.byteLength
  );
  const messageCounter = view.getUint32(0, false);
  const iv = payloadBytes.slice(4, 16);
  const ciphertext = payloadBytes.slice(16);
  return { messageCounter, iv, ciphertext };
}

export function formatHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).toUpperCase().padStart(2, '0'))
    .join(' ');
}

export function formatBinary(byte: number): string {
  return (byte & 0xff).toString(2).padStart(8, '0');
}
