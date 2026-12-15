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
import {
  CARRIER_BANDS,
  PROTOCOL_CONSTANTS,
  SYMBOL_SPEEDS,
  type CarrierBandId,
  type SymbolSpeedId,
} from '../config';
import {
  FskSymbolDemodulator,
  measureBandPowerFromPcm,
} from '../receiver';
import { WAKEUP_LEAD_BITS } from '../transmitter';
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

/**
 * Synthesizes real 48kHz CP-BFSK PCM audio with 2-bit F0 wake-up lead-in,
 * 4ms smooth frequency ramps, and optional additive white noise, then feeds
 * 8ms stepped windows into the real Goertzel + FskSymbolDemodulator pipeline.
 */
function simulateRealAcousticModem(
  payloadText: string,
  band: CarrierBandId,
  speed: SymbolSpeedId,
  noiseAmplitude = 0
): { decodedText: string | null; valid: boolean; repairedBits: number } {
  const sampleRate = 48000;
  const bandCfg = CARRIER_BANDS[band];
  const speedCfg = SYMBOL_SPEEDS[speed];
  const bitDurSec = speedCfg.bitDurationMs / 1000;
  const rampSec = PROTOCOL_CONSTANTS.RAMP_TIME_SEC;

  const frame = encodeFrame(new TextEncoder().encode(payloadText), {
    enableCompression: true,
  });

  const leadSilenceSec = 0.08;
  const wakeupSec = WAKEUP_LEAD_BITS * bitDurSec;
  const tailSec = 0.12;
  const totalSec = leadSilenceSec + wakeupSec + frame.bits.length * bitDurSec + tailSec;
  const totalSamples = Math.ceil(totalSec * sampleRate);
  const pcm = new Float32Array(totalSamples);

  // Deterministic PRNG for repeatable noise
  let seed = 0x13579bdf;
  const nextRand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return (seed / 0xffffffff) * 2 - 1;
  };

  let phase = 0;
  for (let i = 0; i < totalSamples; i++) {
    const t = i / sampleRate;
    let sample = 0;

    if (t >= leadSilenceSec && t < leadSilenceSec + wakeupSec + frame.bits.length * bitDurSec + 0.03) {
      let freq = bandCfg.freq0;
      const dataT = t - (leadSilenceSec + wakeupSec);

      if (dataT >= 0) {
        const bitIdx = Math.min(
          frame.bits.length - 1,
          Math.floor(dataT / bitDurSec)
        );
        const bitStart = bitIdx * bitDurSec;
        const targetFreq = frame.bits[bitIdx] === 1 ? bandCfg.freq1 : bandCfg.freq0;
        const prevBit = bitIdx === 0 ? 0 : frame.bits[bitIdx - 1];
        const prevFreq = prevBit === 1 ? bandCfg.freq1 : bandCfg.freq0;

        if (dataT - bitStart < rampSec && targetFreq !== prevFreq) {
          const frac = (dataT - bitStart) / rampSec;
          freq = prevFreq + (targetFreq - prevFreq) * frac;
        } else {
          freq = targetFreq;
        }
      }

      phase += (2 * Math.PI * freq) / sampleRate;
      sample = 0.72 * Math.sin(phase);
    }

    pcm[i] = sample + noiseAmplitude * nextRand();
  }

  let decodedText: string | null = null;
  let valid = false;
  let repairedBits = 0;

  const demod = new FskSymbolDemodulator(
    speedCfg.bitDurationMs,
    8,
    ({ result }) => {
      valid = result.valid;
      repairedBits = result.repairedBits;
      if (result.valid) {
        decodedText = new TextDecoder().decode(result.payloadBytes);
      }
    }
  );

  // Poll every 8ms using the most recent 512 PCM samples (identical to AcousticReceiver)
  const stepSamples = Math.round(0.008 * sampleRate);
  for (let end = 512; end <= totalSamples; end += stepSamples) {
    const windowSlice = pcm.subarray(end - 512, end);
    const nowMs = (end / sampleRate) * 1000;
    const { bit0Db, bit1Db, snrDb } = measureBandPowerFromPcm(
      windowSlice,
      bandCfg.freq0,
      bandCfg.freq1,
      sampleRate
    );
    demod.pushObservation(nowMs, bit0Db, bit1Db, snrDb);
  }

  return { decodedText, valid, repairedBits };
}

describe('End-to-End 48kHz PCM Acoustic CP-BFSK Modulation & Goertzel Demodulation', () => {
  const testMessage = 'https://github.com/hammad511/sonic-drop';

  it('decodes cleanly across all 3 carrier bands at Standard (11 bps) and Turbo (18 bps)', () => {
    const bands: CarrierBandId[] = ['audible', 'near-ultrasonic', 'ultrasonic'];
    const speeds: SymbolSpeedId[] = ['standard', 'turbo'];

    for (const band of bands) {
      for (const speed of speeds) {
        const res = simulateRealAcousticModem(testMessage, band, speed, 0.05);
        expect(res.valid, `Failed for ${band} @ ${speed}`).toBe(true);
        expect(res.decodedText, `Wrong text for ${band} @ ${speed}`).toBe(testMessage);
      }
    }
  }, 30_000);

  it('decodes accurately under heavy ambient room noise via Goertzel + Hamming(7,4) FEC', () => {
    const wifi = 'WIFI:S:AirGapLab_5G;T:WPA;P:HammingFEC2026!;;';
    const res = simulateRealAcousticModem(wifi, 'audible', 'standard', 0.45);
    expect(res.valid).toBe(true);
    expect(res.decodedText).toBe(wifi);
  });

  it('decodes accurately despite severe 22 dB speaker/mic frequency tilt and room echo', () => {
    // Models the real laptop profile: Bit 0 (1.8k) is 22 dB quieter than Bit 1 (2.4k) + 18ms echo!
    const sampleRate = 48000;
    const bandCfg = CARRIER_BANDS.audible;
    const speedCfg = SYMBOL_SPEEDS.turbo;
    const bitDurSec = speedCfg.bitDurationMs / 1000;
    const payloadText = 'https://github.com/hammad511/sonic-drop';
    const frame = encodeFrame(new TextEncoder().encode(payloadText), {
      enableCompression: true,
    });

    const leadSec = 0.08;
    const wakeupSec = WAKEUP_LEAD_BITS * bitDurSec;
    const totalSamples = Math.ceil(
      (leadSec + wakeupSec + frame.bits.length * bitDurSec + 0.15) * sampleRate
    );
    const dry = new Float32Array(totalSamples);
    let phase = 0;

    for (let i = 0; i < totalSamples; i++) {
      const t = i / sampleRate;
      if (t >= leadSec && t < leadSec + wakeupSec + frame.bits.length * bitDurSec + 0.03) {
        const dataT = t - (leadSec + wakeupSec);
        const bit =
          dataT < 0
            ? 0
            : frame.bits[
                Math.min(frame.bits.length - 1, Math.floor(dataT / bitDurSec))
              ];
        const freq = bit === 1 ? bandCfg.freq1 : bandCfg.freq0;
        // 22 dB tilt: F0 is 0.08 amplitude while F1 is 0.98 amplitude (21.8 dB difference!)
        const amp = bit === 1 ? 0.98 : 0.08;
        phase += (2 * Math.PI * freq) / sampleRate;
        dry[i] = amp * Math.sin(phase);
      }
    }

    // Apply 18ms room echo (35% reflection) + ambient noise
    const delaySamples = Math.round(0.018 * sampleRate);
    const wet = new Float32Array(totalSamples);
    for (let i = 0; i < totalSamples; i++) {
      wet[i] = dry[i] + (i >= delaySamples ? 0.35 * dry[i - delaySamples] : 0);
    }

    let decodedText: string | null = null;
    let valid = false;
    const demod = new FskSymbolDemodulator(speedCfg.bitDurationMs, 8, ({ result }) => {
      valid = result.valid;
      if (result.valid) decodedText = new TextDecoder().decode(result.payloadBytes);
    });

    const stepSamples = Math.round(0.008 * sampleRate);
    for (let end = 512; end <= totalSamples; end += stepSamples) {
      const slice = wet.subarray(end - 512, end);
      const nowMs = (end / sampleRate) * 1000;
      const { bit0Db, bit1Db, snrDb } = measureBandPowerFromPcm(
        slice,
        bandCfg.freq0,
        bandCfg.freq1,
        sampleRate
      );
      demod.pushObservation(nowMs, bit0Db, bit1Db, snrDb);
    }

    expect(valid).toBe(true);
    expect(decodedText).toBe(payloadText);
  });

  it('recovers packets via Acoustic HARQ Soft-Packet Combining when two passes have different burst corruptions', () => {
    const payload = 'HARQ-AIRGAP-2026';
    const frame = encodeFrame(new TextEncoder().encode(payload), {
      enableCompression: false,
    });
    const bitDurMs = SYMBOL_SPEEDS.turbo.bitDurationMs;
    const events: { valid: boolean; text: string | null }[] = [];

    const demod = new FskSymbolDemodulator(bitDurMs, 8, ({ result }) => {
      events.push({
        valid: result.valid,
        text: result.valid ? new TextDecoder().decode(result.payloadBytes) : null,
      });
    });

    // Helper: feed one complete pass with optional corrupted bit range (simulating loud room burst!)
    const feedPass = (startMs: number, corruptStartBit: number, corruptEndBit: number) => {
      // 2 wake-up 0-bits
      for (let t = 0; t < WAKEUP_LEAD_BITS * bitDurMs; t += 8) {
        demod.pushObservation(startMs + t, -15, -60, 40);
      }
      const dataBase = startMs + WAKEUP_LEAD_BITS * bitDurMs;
      for (let bitIdx = 0; bitIdx < frame.bits.length; bitIdx++) {
        const trueBit = frame.bits[bitIdx];
        const isCorrupted = bitIdx >= corruptStartBit && bitIdx <= corruptEndBit;
        // Corrupted burst slightly flips sign with weak confidence (-3 dB), clean bit is strong (+25 dB)
        const bit = isCorrupted ? (trueBit ^ 1) : trueBit;
        const strongDb = isCorrupted ? -34 : -15;
        const weakDb = isCorrupted ? -37 : -55;
        const bit1Db = bit === 1 ? strongDb : weakDb;
        const bit0Db = bit === 0 ? strongDb : weakDb;
        const snr = isCorrupted ? 12 : 40;

        for (let offset = 4; offset < bitDurMs; offset += 8) {
          demod.pushObservation(dataBase + bitIdx * bitDurMs + offset, bit0Db, bit1Db, snr);
        }
      }
      // Trailing silence so latch resets cleanly between passes
      const endMs = dataBase + (frame.bits.length + 2) * bitDurMs;
      for (let t = 0; t <= 1800; t += 50) {
        demod.pushObservation(endMs + t, -80, -80, 0);
      }
      return endMs + 2000;
    };

    // Pass 1: 12-bit loud room clap corrupts payload bytes 3..4 (unrecoverable alone!)
    const nextStart = feedPass(100, 24, 39);
    expect(events.length).toBe(1);
    expect(events[0].valid).toBe(false);

    // Pass 2: 12-bit chair scrape corrupts payload bytes 7..8 (also unrecoverable alone!)
    // HARQ combines Pass 1 + Pass 2 soft log-likelihoods -> 100% CRC-8 OK!
    feedPass(nextStart, 56, 71);
    expect(events.length).toBe(2);
    expect(events[1].valid).toBe(true);
    expect(events[1].text).toBe(payload);
  });

  it('decodes cleanly in Ultra-Robust 6 bps auditorium mode', () => {
    const res = simulateRealAcousticModem('AUDITORIUM-OK', 'audible', 'robust', 0.55);
    expect(res.valid).toBe(true);
    expect(res.decodedText).toBe('AUDITORIUM-OK');
  });
});
