import { describe, expect, it } from 'vitest';
import {
  bitsToBytes,
  bytesToBits,
  compressBytes,
  computeCrc8,
  computeHammingParityNibble,
  decodeFrame,
  decompressBytes,
  encodeFrame,
  repairHammingNibble,
} from '../protocol';
import { runFecStressSimulation } from '../loopback';
import { PROTOCOL_CONSTANTS } from '../config';
import {
  AcousticCryptoError,
  decryptPayload,
  encryptPayload,
} from '../../utils/crypto';
import {
  buildWifiString,
  parseSmartPayload,
} from '../../utils/payloadParser';

describe('SonicDrop Acoustic Protocol Codec', () => {
  it('encodes and decodes UTF-8 payloads cleanly with 0xAB sync preamble and flags', () => {
    const message = 'Hello SonicDrop Air-Gap!';
    const raw = new TextEncoder().encode(message);

    const encoded = encodeFrame(raw, {
      ackRequest: true,
      payloadKind: 'text',
      enableCompression: true,
    });

    expect(encoded.preamble).toBe(PROTOCOL_CONSTANTS.SYNC_PREAMBLE);
    expect(encoded.bytes[0]).toBe(0xab);
    expect(encoded.flags.ackRequest).toBe(true);
    expect(encoded.flags.encrypted).toBe(false);
    expect(encoded.bits.length).toBe(encoded.bytes.length * 8);

    // Round-trip bits -> bytes -> decodeFrame
    const roundTrippedBytes = bitsToBytes(encoded.bits);
    expect(roundTrippedBytes).toEqual(encoded.bytes);

    const decoded = decodeFrame(roundTrippedBytes);
    expect(decoded.valid).toBe(true);
    expect(decoded.crcValid).toBe(true);
    expect(decoded.repairedBits).toBe(0);
    expect(decoded.flags.ackRequest).toBe(true);
    expect(new TextDecoder().decode(decoded.payloadBytes)).toBe(message);
  });

  it('compresses common URLs and Wi-Fi strings to shorten acoustic airtime', () => {
    const wifi = 'WIFI:S:HackathonLab_5G;T:WPA2;P:SuperSecretAirGap2026!;;';
    const raw = new TextEncoder().encode(wifi);
    const compressed = compressBytes(raw);

    expect(compressed.length).toBeLessThan(raw.length);
    const restored = decompressBytes(compressed);
    expect(restored).not.toBeNull();
    expect(new TextDecoder().decode(restored!)).toBe(wifi);

    const frame = encodeFrame(raw, { enableCompression: true, payloadKind: 'wifi' });
    expect(frame.flags.compressed).toBe(true);
    expect(frame.compressionSavedBytes).toBeGreaterThan(0);

    const decoded = decodeFrame(frame.bytes);
    expect(decoded.valid).toBe(true);
    expect(new TextDecoder().decode(decoded.payloadBytes)).toBe(wifi);
  });

  it('repairs every possible single-bit error in a 4-bit data or parity nibble via Hamming(7,4)', () => {
    for (let nibble = 0; nibble < 16; nibble++) {
      const parity = computeHammingParityNibble(nibble);

      // Flip each of the 4 data bits individually
      for (let bit = 0; bit < 4; bit++) {
        const corruptedData = nibble ^ (1 << bit);
        const res = repairHammingNibble(corruptedData, parity);
        expect(res.repairedData).toBe(nibble);
        expect(res.corrected).toBe(true);
        expect(res.doubleBitError).toBe(false);
      }

      // Flip each of the 4 parity bits individually
      for (let bit = 0; bit < 4; bit++) {
        const corruptedParity = parity ^ (1 << bit);
        const res = repairHammingNibble(nibble, corruptedParity);
        expect(res.repairedData).toBe(nibble);
        expect(res.repairedParity).toBe(parity);
        expect(res.corrected).toBe(true);
        expect(res.doubleBitError).toBe(false);
      }
    }
  });

  it('automatically repairs scattered single-bit acoustic flips across a full packet frame', () => {
    const original = 'https://github.com/sonicdrop/airgap-protocol';
    const encoded = encodeFrame(new TextEncoder().encode(original), {
      enableCompression: true,
      payloadKind: 'url',
    });

    const corrupted = new Uint8Array(encoded.bytes);
    // Flip 1 bit in high nibble AND 1 bit in low nibble of multiple payload bytes
    corrupted[3] ^= 0b0100_0001; // 1 bit in hi nibble + 1 bit in lo nibble
    corrupted[4] ^= 0b0010_0000; // 1 bit in hi nibble
    // Also flip 1 bit in the Hamming FEC parity section
    const fecStart = 3 + encoded.lengthByte;
    corrupted[fecStart + 2] ^= 0b0000_0100;

    const decoded = decodeFrame(corrupted);
    expect(decoded.valid).toBe(true);
    expect(decoded.crcValid).toBe(true);
    expect(decoded.repairedBits).toBe(4);
    expect(new TextDecoder().decode(decoded.payloadBytes)).toBe(original);
  });

  it('detects unrecoverable multi-bit corruption via CRC-8 checksum verification', () => {
    const original = 'CRITICAL-OFFLINE-PAYLOAD-2026';
    const encoded = encodeFrame(new TextEncoder().encode(original), {
      enableCompression: false,
    });

    // Inject 2-bit burst inside the same 4-bit nibble (beyond Hamming(7,4) repair)
    const stress = runFecStressSimulation(encoded, 'double-bit-burst');
    expect(stress.decoded.valid).toBe(false);
    expect(stress.decoded.crcValid).toBe(false);
    expect(stress.decoded.uncorrectableDetected).toBe(true);
    expect(stress.decoded.error).toContain('CRC-8 mismatch');

    // Also test corrupting the CRC-8 byte directly
    const badCrc = new Uint8Array(encoded.bytes);
    badCrc[badCrc.length - 1] ^= 0x01;
    const badCrcResult = decodeFrame(badCrc);
    expect(badCrcResult.valid).toBe(false);
    expect(badCrcResult.crcValid).toBe(false);
  });

  it('computes deterministic CRC-8/SMBUS values and bit/byte conversions', () => {
    const checkInput = new TextEncoder().encode('123456789');
    // Standard CRC-8/SMBUS check vector for ASCII "123456789" is 0xF4
    expect(computeCrc8(checkInput)).toBe(0xf4);

    const sample = new Uint8Array([0xab, 0x05, 0xff, 0x00]);
    expect(bitsToBytes(bytesToBits(sample))).toEqual(sample);
  });

  it('rejects frames with invalid sync preamble or exceeding 255-byte payload limit', () => {
    const oversized = new Uint8Array(260).fill(0x41);
    expect(() =>
      encodeFrame(oversized, { enableCompression: false })
    ).toThrow(/exceeds acoustic frame maximum/);

    const badPreamble = new Uint8Array([0x55, 0x00, 0x01, 0x41, 0x00, 0x00]);
    const res = decodeFrame(badPreamble);
    expect(res.valid).toBe(false);
    expect(res.error).toContain('Invalid sync preamble');
  });
});

describe('Zero-Knowledge Web Crypto Vault (PBKDF2 + AES-GCM-256)', () => {
  it('encrypts, frames over FSK protocol, repairs a bit flip, and decrypts with matching PIN', async () => {
    const secret = 'OTP-RECOVERY-CODE: 8492-1940-K9X2';
    const pin = '7391-vault';
    const plaintext = new TextEncoder().encode(secret);

    const encrypted = await encryptPayload(plaintext, pin);
    expect(encrypted.length).toBe(plaintext.length + 36);

    const frame = encodeFrame(encrypted, {
      encrypted: true,
      enableCompression: false,
      ackRequest: true,
      payloadKind: 'text',
    });

    // Simulate a single-bit acoustic echo flip in the encrypted ciphertext
    const noisyFrame = new Uint8Array(frame.bytes);
    noisyFrame[6] ^= 0b0001_0000;

    const decoded = decodeFrame(noisyFrame);
    expect(decoded.valid).toBe(true);
    expect(decoded.flags.encrypted).toBe(true);
    expect(decoded.repairedBits).toBe(1);

    const decrypted = await decryptPayload(decoded.payloadBytes, pin);
    expect(new TextDecoder().decode(decrypted)).toBe(secret);
  });

  it('rejects decryption when the wrong PIN is provided', async () => {
    const plaintext = new TextEncoder().encode('Top Secret Acoustic Key');
    const encrypted = await encryptPayload(plaintext, 'correct-pin');

    await expect(decryptPayload(encrypted, 'wrong-pin')).rejects.toBeInstanceOf(
      AcousticCryptoError
    );
  });
});

describe('Smart Payload Parsers', () => {
  it('detects Wi-Fi configs, URLs with safety warnings, and code snippets', () => {
    const wifiStr = buildWifiString('StudioLab_5G', 'AirGap!2026', 'WPA2');
    const wifi = parseSmartPayload(wifiStr);
    expect(wifi.kind).toBe('wifi');
    if (wifi.kind === 'wifi') {
      expect(wifi.ssid).toBe('StudioLab_5G');
      expect(wifi.password).toBe('AirGap!2026');
      expect(wifi.security).toBe('WPA2');
    }

    const httpUrl = parseSmartPayload('http://192.168.1.10/setup');
    expect(httpUrl.kind).toBe('url');
    if (httpUrl.kind === 'url') {
      expect(httpUrl.isHttps).toBe(false);
      expect(httpUrl.warnings.length).toBeGreaterThanOrEqual(2);
    }

    const code = parseSmartPayload('const add = (a, b) => a + b;');
    expect(code.kind).toBe('code');
  });
});
