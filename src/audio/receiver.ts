import {
  CARRIER_BANDS,
  PROTOCOL_CONSTANTS,
  SYMBOL_SPEEDS,
  type CarrierBandId,
  type SymbolSpeedId,
} from './config';
import {
  bitsToBytes,
  decodeFrame,
  repairHammingNibble,
  type DecodedFrameResult,
} from './protocol';

export type ReceiverState =
  | 'IDLE'
  | 'PREAMBLE_LOCK'
  | 'DECODING'
  | 'VERIFIED'
  | 'CRC_ERROR';

export interface ReceiverTelemetry {
  state: ReceiverState;
  snrDb: number;
  bit0Db: number;
  bit1Db: number;
  noiseFloorDb: number;
  dominantBit: 0 | 1 | null;
  sampleRate: number;
  fftSize: number;
  fftData: Float32Array;
  recentBits: number[];
  decodedBitCount: number;
  expectedTotalBits: number;
  clockDriftMs: number;
}

export interface ReceivedPacketEvent {
  id: string;
  timestamp: number;
  band: CarrierBandId;
  speed: SymbolSpeedId;
  snrDb: number;
  latencyMs: number;
  result: DecodedFrameResult;
}

export interface AcousticReceiverOptions {
  band: CarrierBandId;
  speed: SymbolSpeedId;
  snrThresholdDb?: number;
  onTelemetry?: (telemetry: ReceiverTelemetry) => void;
  onPacket?: (packet: ReceivedPacketEvent) => void;
  onError?: (error: Error) => void;
}

export function freqToBin(
  freqHz: number,
  sampleRate: number,
  fftSize: number
): number {
  const nyquist = sampleRate / 2;
  const clamped = Math.max(0, Math.min(nyquist, freqHz));
  return Math.round((clamped / sampleRate) * fftSize);
}

/**
 * Measures peak magnitude (dBFS) within ±1 bin of target frequency (used by ACK & Calibrator).
 */
export function measureCarrierDb(
  fftData: Float32Array,
  targetHz: number,
  sampleRate: number,
  fftSize: number
): number {
  const center = freqToBin(targetHz, sampleRate, fftSize);
  let peak = -160;
  for (let offset = -1; offset <= 1; offset++) {
    const idx = center + offset;
    if (idx >= 0 && idx < fftData.length) {
      const val = fftData[idx];
      if (Number.isFinite(val) && val > peak) {
        peak = val;
      }
    }
  }
  return peak;
}

/**
 * Estimates local ambient noise floor (dBFS) from adjacent FFT bins around the two carriers.
 */
export function measureLocalNoiseFloorDb(
  fftData: Float32Array,
  freq0Hz: number,
  freq1Hz: number,
  sampleRate: number,
  fftSize: number
): number {
  const bin0 = freqToBin(freq0Hz, sampleRate, fftSize);
  const bin1 = freqToBin(freq1Hz, sampleRate, fftSize);
  const lo = Math.max(2, Math.min(bin0, bin1) - 18);
  const hi = Math.min(fftData.length - 2, Math.max(bin0, bin1) + 18);

  const samples: number[] = [];
  for (let i = lo; i <= hi; i++) {
    if (Math.abs(i - bin0) <= 3 || Math.abs(i - bin1) <= 3) continue;
    const val = fftData[i];
    if (Number.isFinite(val)) {
      samples.push(val);
    }
  }

  if (samples.length === 0) return -110;
  samples.sort((a, b) => a - b);
  return samples[Math.floor(samples.length / 2)];
}

// Precomputed Hann window for short-window Goertzel demodulation (512 samples ≈ 10.67 ms @ 48 kHz)
const GOERTZEL_WINDOW_SIZE = 512;
const HANN_WINDOW = new Float32Array(GOERTZEL_WINDOW_SIZE);
for (let i = 0; i < GOERTZEL_WINDOW_SIZE; i++) {
  HANN_WINDOW[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (GOERTZEL_WINDOW_SIZE - 1)));
}

/**
 * Exact Hann-windowed Goertzel power detector (dBFS) over the most recent
 * `GOERTZEL_WINDOW_SIZE` PCM samples.
 */
export function measureGoertzelDb(
  pcmSamples: Float32Array,
  targetHz: number,
  sampleRate: number
): number {
  const n = Math.min(GOERTZEL_WINDOW_SIZE, pcmSamples.length);
  if (n < 64) return -140;

  const start = pcmSamples.length - n;
  const omega = (2 * Math.PI * targetHz) / sampleRate;
  const coeff = 2 * Math.cos(omega);

  let s1 = 0;
  let s2 = 0;
  for (let i = 0; i < n; i++) {
    const windowed = pcmSamples[start + i] * HANN_WINDOW[i];
    const s0 = windowed + coeff * s1 - s2;
    s2 = s1;
    s1 = s0;
  }

  const power = s1 * s1 + s2 * s2 - coeff * s1 * s2;
  const normScale = (n * 0.25) * (n * 0.25);
  const normalizedPower = Math.max(power / normScale, 1e-14);
  return 10 * Math.log10(normalizedPower);
}

/**
 * Measures carrier F0, carrier F1, and median adjacent noise floor directly from PCM samples.
 */
export function measureBandPowerFromPcm(
  pcmSamples: Float32Array,
  freq0Hz: number,
  freq1Hz: number,
  sampleRate: number
): { bit0Db: number; bit1Db: number; noiseFloorDb: number; snrDb: number } {
  const nyquist = sampleRate * 0.5;
  const bit0Db = measureGoertzelDb(pcmSamples, freq0Hz, sampleRate);
  const bit1Db = measureGoertzelDb(pcmSamples, freq1Hz, sampleRate);

  const lowFreq = Math.min(freq0Hz, freq1Hz);
  const highFreq = Math.max(freq0Hz, freq1Hz);
  const refFreqs = [
    Math.max(250, lowFreq - 480),
    Math.max(250, lowFreq - 320),
    Math.min(nyquist - 250, highFreq + 320),
    Math.min(nyquist - 250, highFreq + 480),
  ];

  const noiseVals = refFreqs
    .map((f) => measureGoertzelDb(pcmSamples, f, sampleRate))
    .sort((a, b) => a - b);
  const noiseFloorDb = (noiseVals[1] + noiseVals[2]) * 0.5;
  const peakDb = Math.max(bit0Db, bit1Db);
  const snrDb = Math.max(0, peakDb - noiseFloorDb);

  return { bit0Db, bit1Db, noiseFloorDb, snrDb };
}

interface SoftObservation {
  t: number; // timestamp in ms
  bit0Db: number;
  bit1Db: number;
  snrDb: number;
}

export interface DemodulatorFrameCallback {
  (event: {
    result: DecodedFrameResult;
    avgSnrDb: number;
    latencyMs: number;
  }): void;
}

/**
 * Pure, testable soft-decision FSK symbol synchronizer with:
 * - Automatic Per-Carrier Channel Equalization (cancels up to ±28 dB speaker/mic tilt!)
 * - Peak-tracked 8-bit matched-filter preamble correlator (0xAB = 10101011)
 * - Late-center [32%..86%] echo-rejecting matched-filter bit integration
 * - Echo-safe bounded proportional clock-drift tracking
 */
export class FskSymbolDemodulator {
  private bitDurMs: number;
  private snrThresholdDb: number;
  private onDecoded: DemodulatorFrameCallback;

  private state: ReceiverState = 'IDLE';
  private stateFlashUntil = 0;
  private observations: SoftObservation[] = [];

  // Preamble peak-tracking state
  private bestPreambleScore = -Infinity;
  private bestPreambleEndMs = 0;
  private bestPreambleEqDb = 0;
  private bestPreambleActive1Db = -40;
  private bestPreambleActive0Db = -40;

  // Active frame decoding state
  private frameStartMs = 0;
  private dataOriginMs = 0;
  private lockedEqOffsetDb = 0; // Equalizer bias: (mean bit1Db on 1s) - (mean bit0Db on 0s)
  private emaActive1Db = -40;
  private emaActive0Db = -40;
  private nextDataBitIdx = 0;
  private decodedBits: number[] = [];
  private decodedSoftValues: number[] = [];
  private decodedConfidences: number[] = [];
  private recentBits: number[] = [];
  private expectedTotalBits = 0;
  private snrSum = 0;
  private snrCount = 0;
  private consecutiveLowSnrBits = 0;
  private clockDriftMs = 0;

  // Acoustic HARQ soft-combining buffer (persists across reset() for up to 90s)
  private harqBuffer: {
    bitCount: number;
    softSum: number[];
    passes: number;
    updatedAtMs: number;
  } | null = null;

  constructor(
    bitDurMs: number,
    snrThresholdDb: number,
    onDecoded: DemodulatorFrameCallback
  ) {
    this.bitDurMs = bitDurMs;
    this.snrThresholdDb = snrThresholdDb;
    this.onDecoded = onDecoded;
  }

  public configure(bitDurMs: number, snrThresholdDb: number): void {
    const speedChanged = Math.abs(this.bitDurMs - bitDurMs) > 0.1;
    this.bitDurMs = bitDurMs;
    this.snrThresholdDb = snrThresholdDb;
    if (speedChanged) {
      this.harqBuffer = null;
      this.reset();
    }
  }

  public clearHarqBuffer(): void {
    this.harqBuffer = null;
  }

  public setSnrThreshold(db: number): void {
    this.snrThresholdDb = db;
  }

  public reset(): void {
    this.state = 'IDLE';
    this.observations = [];
    this.bestPreambleScore = -Infinity;
    this.bestPreambleEndMs = 0;
    this.bestPreambleEqDb = 0;
    this.frameStartMs = 0;
    this.dataOriginMs = 0;
    this.lockedEqOffsetDb = 0;
    this.emaActive1Db = -40;
    this.emaActive0Db = -40;
    this.nextDataBitIdx = 0;
    this.decodedBits = [];
    this.decodedSoftValues = [];
    this.decodedConfidences = [];
    this.expectedTotalBits = 0;
    this.snrSum = 0;
    this.snrCount = 0;
    this.consecutiveLowSnrBits = 0;
    this.clockDriftMs = 0;
  }

  public getState(): ReceiverState {
    return this.state;
  }

  public getRecentBits(): number[] {
    return [...this.recentBits];
  }

  public getDecodedBitCount(): number {
    return this.decodedBits.length;
  }

  public getExpectedTotalBits(): number {
    return this.expectedTotalBits;
  }

  public getClockDriftMs(): number {
    return this.clockDriftMs;
  }

  /**
   * Feeds a single Goertzel observation into the synchronizer state machine.
   */
  public pushObservation(
    nowMs: number,
    bit0Db: number,
    bit1Db: number,
    snrDb: number
  ): void {
    this.observations.push({ t: nowMs, bit0Db, bit1Db, snrDb });

    const retentionMs = Math.max(1500, this.bitDurMs * 13);
    const cutoff = nowMs - retentionMs;
    while (this.observations.length > 0 && this.observations[0].t < cutoff) {
      this.observations.shift();
    }

    if (
      (this.state === 'VERIFIED' || this.state === 'CRC_ERROR') &&
      nowMs >= this.stateFlashUntil
    ) {
      this.reset();
    }

    if (this.state === 'VERIFIED' || this.state === 'CRC_ERROR') {
      return;
    }

    if (this.state === 'IDLE' || this.state === 'PREAMBLE_LOCK') {
      this.evaluatePreambleSearch(nowMs, snrDb);
    } else if (this.state === 'DECODING') {
      this.decodeAvailableBits(nowMs);
    }
  }

  private averageWindowRaw(
    startMs: number,
    endMs: number
  ): { avg0: number; avg1: number; avgSnr: number; count: number } {
    const vals0: number[] = [];
    const vals1: number[] = [];
    const snrs: number[] = [];

    for (let i = this.observations.length - 1; i >= 0; i--) {
      const obs = this.observations[i];
      if (obs.t > endMs) continue;
      if (obs.t < startMs) break;
      vals0.push(obs.bit0Db);
      vals1.push(obs.bit1Db);
      snrs.push(obs.snrDb);
    }

    const count = vals0.length;
    if (count === 0) {
      const center = (startMs + endMs) * 0.5;
      const maxDist = this.bitDurMs * 0.45;
      let bestDist = Infinity;
      let bestObs: SoftObservation | null = null;
      for (let i = this.observations.length - 1; i >= 0; i--) {
        const obs = this.observations[i];
        const dist = Math.abs(obs.t - center);
        if (dist < bestDist && dist <= maxDist) {
          bestDist = dist;
          bestObs = obs;
        }
        if (obs.t < center - maxDist) break;
      }
      if (!bestObs) {
        return { avg0: -120, avg1: -120, avgSnr: 0, count: 0 };
      }
      return {
        avg0: bestObs.bit0Db,
        avg1: bestObs.bit1Db,
        avgSnr: bestObs.snrDb,
        count: 1,
      };
    }

    // Median filter rejects impulsive clicks, coughs, and chair taps inside a bit window
    const median = (arr: number[]): number => {
      arr.sort((a, b) => a - b);
      const mid = arr.length >> 1;
      return arr.length % 2 === 1 ? arr[mid] : (arr[mid - 1] + arr[mid]) * 0.5;
    };

    return {
      avg0: median(vals0),
      avg1: median(vals1),
      avgSnr: median(snrs),
      count,
    };
  }

  /**
   * Evaluates per-carrier equalized matched-filter correlation against the 8-bit
   * 0xAB (10101011) preamble, cancelling speaker/mic frequency tilt up to ±28 dB.
   */
  private evaluatePreambleSearch(nowMs: number, currentSnrDb: number): void {
    const bitDur = this.bitDurMs;
    const expected = PROTOCOL_CONSTANTS.SYNC_PREAMBLE_BITS;

    if (currentSnrDb >= this.snrThresholdDb) {
      this.state = 'PREAMBLE_LOCK';
    } else if (this.bestPreambleScore === -Infinity) {
      this.state = 'IDLE';
    }

    const candidateEnd = nowMs - bitDur * 0.12;
    const earliestNeeded = candidateEnd - 8 * bitDur;
    if (
      this.observations.length === 0 ||
      this.observations[0].t > earliestNeeded + bitDur * 0.25
    ) {
      return;
    }

    // 1. Collect raw F0/F1 averages for each of the 8 candidate preamble bits (late-center [30%..85%])
    const bitStats: { avg0: number; avg1: number; avgSnr: number; count: number }[] = [];
    let ones1Sum = 0;
    let onesCount = 0;
    let zeros0Sum = 0;
    let zerosCount = 0;
    let totalSnr = 0;

    for (let k = 0; k < 8; k++) {
      const bitStart = candidateEnd - (8 - k) * bitDur;
      const stats = this.averageWindowRaw(
        bitStart + bitDur * 0.3,
        bitStart + bitDur * 0.85
      );
      if (stats.count === 0 || stats.avgSnr < Math.min(this.snrThresholdDb * 0.55, 4.5)) {
        bitStats.length = 0;
        break;
      }
      bitStats.push(stats);
      totalSnr += stats.avgSnr;
      if (expected[k] === 1) {
        ones1Sum += stats.avg1;
        onesCount++;
      } else {
        zeros0Sum += stats.avg0;
        zerosCount++;
      }
    }

    let allBitsMatched = false;
    let score = 0;
    let candidateEqDb = 0;

    if (bitStats.length === 8 && onesCount > 0 && zerosCount > 0) {
      // Compute automatic per-carrier gain tilt offset (clamped to ±28 dB)
      const meanActive1 = ones1Sum / onesCount;
      const meanActive0 = zeros0Sum / zerosCount;
      candidateEqDb = Math.max(-28, Math.min(28, meanActive1 - meanActive0));

      // Verify every single preamble bit matches cleanly AFTER equalization
      allBitsMatched = true;
      for (let k = 0; k < 8; k++) {
        const eqSoft = Math.max(
          -24,
          Math.min(24, bitStats[k].avg1 - bitStats[k].avg0 - candidateEqDb)
        );
        const signed = expected[k] === 1 ? eqSoft : -eqSoft;
        if (signed < 2.2) {
          allBitsMatched = false;
          break;
        }
        score += signed;
      }

      // Bonus discrimination: verify the F0 carrier actually rose during 0-bits vs 1-bits
      // and F1 carrier actually rose during 1-bits vs 0-bits (prevents constant-tone false locks)
      if (allBitsMatched) {
        let ones0Sum = 0;
        let zeros1Sum = 0;
        for (let k = 0; k < 8; k++) {
          if (expected[k] === 1) ones0Sum += bitStats[k].avg0;
          else zeros1Sum += bitStats[k].avg1;
        }
        const f1Contrast = meanActive1 - zeros1Sum / zerosCount;
        const f0Contrast = meanActive0 - ones0Sum / onesCount;
        if (f1Contrast < 3.0 || f0Contrast < 3.0) {
          allBitsMatched = false;
        }
      }
    }

    if (allBitsMatched) {
      if (score >= this.bestPreambleScore) {
        this.bestPreambleScore = score;
        this.bestPreambleEndMs = candidateEnd;
        this.bestPreambleEqDb = candidateEqDb;
        this.bestPreambleActive1Db = ones1Sum / onesCount;
        this.bestPreambleActive0Db = zeros0Sum / zerosCount;
      }
    }

    if (
      this.bestPreambleScore > -Infinity &&
      (nowMs - this.bestPreambleEndMs >= bitDur * 0.42 ||
        (!allBitsMatched && nowMs - this.bestPreambleEndMs >= bitDur * 0.2))
    ) {
      this.state = 'DECODING';
      this.frameStartMs = this.bestPreambleEndMs - 8 * bitDur;
      this.dataOriginMs = this.bestPreambleEndMs;
      this.lockedEqOffsetDb = this.bestPreambleEqDb;
      this.emaActive1Db = this.bestPreambleActive1Db;
      this.emaActive0Db = this.bestPreambleActive0Db;
      this.nextDataBitIdx = 0;
      this.decodedBits = [...PROTOCOL_CONSTANTS.SYNC_PREAMBLE_BITS];
      this.decodedSoftValues = PROTOCOL_CONSTANTS.SYNC_PREAMBLE_BITS.map((b) =>
        b === 1 ? 24 : -24
      );
      this.decodedConfidences = [24, 24, 24, 24, 24, 24, 24, 24];
      this.expectedTotalBits = 32;
      this.snrSum = totalSnr > 0 ? totalSnr : currentSnrDb * 8;
      this.snrCount = 8;
      this.consecutiveLowSnrBits = 0;
      this.clockDriftMs = 0;

      for (const b of PROTOCOL_CONSTANTS.SYNC_PREAMBLE_BITS) {
        this.pushRecentBit(b);
      }

      this.bestPreambleScore = -Infinity;
      this.bestPreambleEndMs = 0;
      this.bestPreambleEqDb = 0;

      this.decodeAvailableBits(nowMs);
    }
  }

  private decodeAvailableBits(nowMs: number): void {
    const bitDur = this.bitDurMs;

    while (this.state === 'DECODING') {
      const bitStart = this.dataOriginMs + this.nextDataBitIdx * bitDur;
      const readyTime = bitStart + bitDur * 0.9;
      if (nowMs < readyTime) {
        break;
      }

      // Late-center [35%..88%] integration skips transition ramps AND room echo tails
      const stats = this.averageWindowRaw(
        bitStart + bitDur * 0.35,
        bitStart + bitDur * 0.88
      );

      const eqSoft = stats.avg1 - stats.avg0 - this.lockedEqOffsetDb;
      const bit: 0 | 1 = eqSoft >= 0 ? 1 : 0;
      const confidence = Math.abs(eqSoft);

      // Continuous adaptive per-carrier equalization: tracks standing-wave fades over long frames
      if (confidence >= 3.0 && stats.avgSnr >= Math.max(4.0, this.snrThresholdDb * 0.5)) {
        const alpha = 0.14;
        if (bit === 1) {
          this.emaActive1Db = this.emaActive1Db * (1 - alpha) + stats.avg1 * alpha;
        } else {
          this.emaActive0Db = this.emaActive0Db * (1 - alpha) + stats.avg0 * alpha;
        }
        this.lockedEqOffsetDb = Math.max(
          -28,
          Math.min(28, this.emaActive1Db - this.emaActive0Db)
        );
      }

      if (stats.avgSnr < Math.max(2.0, this.snrThresholdDb * 0.3)) {
        this.consecutiveLowSnrBits++;
        if (this.consecutiveLowSnrBits >= 8) {
          this.reset();
          return;
        }
      } else {
        this.consecutiveLowSnrBits = 0;
      }

      // Bounded proportional clock-drift tracking across long 600+ bit frames
      const prevBit = this.decodedBits[this.decodedBits.length - 1];
      if (prevBit !== undefined && bit !== prevBit) {
        const edgeError = this.findZeroCrossingError(bitStart);
        if (edgeError !== null && Math.abs(edgeError) <= bitDur * 0.3) {
          const nudge = Math.max(
            -bitDur * 0.08,
            Math.min(bitDur * 0.08, edgeError * 0.24)
          );
          this.dataOriginMs += nudge;
          this.clockDriftMs = edgeError;
        }
      }

      this.decodedBits.push(bit);
      this.decodedSoftValues.push(Math.max(-24, Math.min(24, eqSoft)));
      this.decodedConfidences.push(confidence);
      this.pushRecentBit(bit);
      this.snrSum += stats.avgSnr;
      this.snrCount++;
      this.nextDataBitIdx++;

      if (this.decodedBits.length === 24) {
        const headerBytes = bitsToBytes(this.decodedBits);
        const payloadLen = headerBytes[2];
        const totalBytes = 4 + payloadLen * 2;
        this.expectedTotalBits = totalBytes * 8;
      }

      if (
        this.expectedTotalBits >= 32 &&
        this.decodedBits.length >= this.expectedTotalBits
      ) {
        const frameBytes = bitsToBytes(this.decodedBits);
        let result = decodeFrame(frameBytes);

        // 1. Soft-decision Chase SECDED + CRC-8 recovery on current pass
        if (!result.valid) {
          const rescued = this.trySoftDecisionRescue(
            frameBytes,
            this.decodedConfidences
          );
          if (rescued) {
            result = rescued;
          }
        }

        // 2. Acoustic HARQ Soft-Packet Combining with previous corrupted pass (if same length within 90s)
        if (!result.valid) {
          const harqRescued = this.tryHarqCombine(nowMs);
          if (harqRescued) {
            result = harqRescued;
          }
        }

        // Update or clear HARQ cache
        if (result.valid) {
          this.harqBuffer = null;
        } else {
          this.saveForHarq(nowMs);
        }

        const avgSnrDb =
          this.snrCount > 0 ? Number((this.snrSum / this.snrCount).toFixed(1)) : 0;
        const latencyMs = Math.max(0, Math.round(nowMs - this.frameStartMs));

        this.state = result.valid ? 'VERIFIED' : 'CRC_ERROR';
        this.stateFlashUntil = nowMs + 1500;
        this.observations = [];

        this.onDecoded({ result, avgSnrDb, latencyMs });
        return;
      }
    }
  }

  private saveForHarq(nowMs: number): void {
    const bitCount = this.decodedSoftValues.length;
    if (
      this.harqBuffer &&
      this.harqBuffer.bitCount === bitCount &&
      nowMs - this.harqBuffer.updatedAtMs <= 90_000 &&
      this.harqBuffer.passes < 4
    ) {
      const nextSum = this.harqBuffer.softSum.map(
        (v, idx) => v + (this.decodedSoftValues[idx] ?? 0)
      );
      this.harqBuffer = {
        bitCount,
        softSum: nextSum,
        passes: this.harqBuffer.passes + 1,
        updatedAtMs: nowMs,
      };
    } else {
      this.harqBuffer = {
        bitCount,
        softSum: [...this.decodedSoftValues],
        passes: 1,
        updatedAtMs: nowMs,
      };
    }
  }

  private tryHarqCombine(nowMs: number): DecodedFrameResult | null {
    if (
      !this.harqBuffer ||
      this.harqBuffer.bitCount !== this.decodedSoftValues.length ||
      nowMs - this.harqBuffer.updatedAtMs > 90_000
    ) {
      return null;
    }

    const combinedSoft = this.harqBuffer.softSum.map(
      (v, idx) => v + (this.decodedSoftValues[idx] ?? 0)
    );
    const combinedBits = combinedSoft.map((v) => (v >= 0 ? 1 : 0));
    const combinedConf = combinedSoft.map((v) => Math.abs(v));
    const combinedBytes = bitsToBytes(combinedBits);

    const direct = decodeFrame(combinedBytes);
    if (direct.valid && !direct.uncorrectableDetected) {
      return direct;
    }

    return this.trySoftDecisionRescue(combinedBytes, combinedConf);
  }

  /**
   * Soft-decision Chase SECDED + CRC-8 recovery:
   * - 1 SECDED-flagged nibble: tests all 8 bit positions ordered by weakest confidence.
   * - 2 SECDED-flagged nibbles: tests the 4x4 weakest bit pairs across both nibbles.
   * - 3-4 SECDED-flagged nibbles: flips weakest bit in each flagged nibble.
   * - Header/CRC fallback: tests single weak bit flips in Flags or CRC-8.
   * Strictly verifies zero remaining SECDED double-bit errors and valid CRC-8.
   */
  private trySoftDecisionRescue(
    frameBytes: Uint8Array,
    confidences: readonly number[]
  ): DecodedFrameResult | null {
    if (frameBytes.length < 4) return null;
    const payloadLen = frameBytes[2];
    const expectedLen = 4 + payloadLen * 2;
    if (frameBytes.length < expectedLen) return null;

    const base = frameBytes.slice(0, expectedLen);
    const doubleErrNibbles: { byteIdx: number; isHigh: boolean; fecByteIdx: number }[] = [];

    for (let i = 0; i < payloadLen; i++) {
      const dataByte = base[3 + i];
      const fecByte = base[3 + payloadLen + i];
      const hiRes = repairHammingNibble((dataByte >> 4) & 0x0f, (fecByte >> 4) & 0x0f);
      const loRes = repairHammingNibble(dataByte & 0x0f, fecByte & 0x0f);
      if (hiRes.doubleBitError) {
        doubleErrNibbles.push({ byteIdx: 3 + i, isHigh: true, fecByteIdx: 3 + payloadLen + i });
      }
      if (loRes.doubleBitError) {
        doubleErrNibbles.push({ byteIdx: 3 + i, isHigh: false, fecByteIdx: 3 + payloadLen + i });
      }
    }

    const getSortedNibbleBits = (nib: {
      byteIdx: number;
      isHigh: boolean;
      fecByteIdx: number;
    }): number[] => {
      const bitIndices: number[] = [];
      const baseBitOffset = nib.isHigh ? 0 : 4;
      for (let b = 0; b < 4; b++) {
        bitIndices.push(nib.byteIdx * 8 + baseBitOffset + b);
        bitIndices.push(nib.fecByteIdx * 8 + baseBitOffset + b);
      }
      bitIndices.sort((a, b) => (confidences[a] ?? 24) - (confidences[b] ?? 24));
      return bitIndices;
    };

    const flipBit = (buf: Uint8Array, bitIdx: number): void => {
      const targetByte = Math.floor(bitIdx / 8);
      const bitInByte = 7 - (bitIdx % 8);
      buf[targetByte] ^= 1 << bitInByte;
    };

    const verifyClean = (
      buf: Uint8Array,
      extraFlips: number
    ): DecodedFrameResult | null => {
      const res = decodeFrame(buf);
      if (res.valid && res.crcValid && !res.uncorrectableDetected) {
        return { ...res, repairedBits: res.repairedBits + extraFlips };
      }
      return null;
    };

    // Case 1: Exactly 1 SECDED-flagged nibble -> exhaustive 8-bit check ordered by confidence
    if (doubleErrNibbles.length === 1) {
      const bits = getSortedNibbleBits(doubleErrNibbles[0]);
      for (const bitIdx of bits) {
        const attempt = new Uint8Array(base);
        flipBit(attempt, bitIdx);
        const ok = verifyClean(attempt, 1);
        if (ok) return ok;
      }
    }

    // Case 2: Exactly 2 SECDED-flagged nibbles -> test 4x4 weakest pairs
    if (doubleErrNibbles.length === 2) {
      const bitsA = getSortedNibbleBits(doubleErrNibbles[0]).slice(0, 4);
      const bitsB = getSortedNibbleBits(doubleErrNibbles[1]).slice(0, 4);
      for (const a of bitsA) {
        for (const b of bitsB) {
          const attempt = new Uint8Array(base);
          flipBit(attempt, a);
          flipBit(attempt, b);
          const ok = verifyClean(attempt, 2);
          if (ok) return ok;
        }
      }
    }

    // Case 3: 3-4 SECDED-flagged nibbles -> flip single weakest bit in each
    if (doubleErrNibbles.length >= 3 && doubleErrNibbles.length <= 4) {
      const attempt = new Uint8Array(base);
      for (const nib of doubleErrNibbles) {
        const weakest = getSortedNibbleBits(nib)[0];
        flipBit(attempt, weakest);
      }
      const ok = verifyClean(attempt, doubleErrNibbles.length);
      if (ok) return ok;
    }

    // Case 4: Zero SECDED double-bit errors -> single weak bit flip in CRC-8 or Flags byte
    if (doubleErrNibbles.length === 0) {
      const crcByteIdx = expectedLen - 1;
      const unprotected: number[] = [];
      for (let b = 0; b < 8; b++) {
        unprotected.push(crcByteIdx * 8 + b);
        unprotected.push(1 * 8 + b);
      }
      unprotected.sort((a, b) => (confidences[a] ?? 24) - (confidences[b] ?? 24));

      for (const bitIdx of unprotected.slice(0, 8)) {
        if ((confidences[bitIdx] ?? 24) > 12) continue;
        const attempt = new Uint8Array(base);
        flipBit(attempt, bitIdx);
        const ok = verifyClean(attempt, 1);
        if (ok) return ok;
      }
    }

    return null;
  }

  /**
   * Finds the linearly interpolated timestamp where equalized soft score crossed 0 near `expectedBoundaryMs`.
   */
  private findZeroCrossingError(expectedBoundaryMs: number): number | null {
    const searchRadius = this.bitDurMs * 0.28;
    const minT = expectedBoundaryMs - searchRadius;
    const maxT = expectedBoundaryMs + searchRadius;
    const eq = this.lockedEqOffsetDb;

    let bestError: number | null = null;
    for (let i = 1; i < this.observations.length; i++) {
      const a = this.observations[i - 1];
      const b = this.observations[i];
      if (b.t < minT) continue;
      if (a.t > maxT) break;

      const softA = a.bit1Db - a.bit0Db - eq;
      const softB = b.bit1Db - b.bit0Db - eq;

      if ((softA <= 0 && softB > 0) || (softA >= 0 && softB < 0)) {
        const span = softB - softA;
        const frac = span !== 0 ? -softA / span : 0.5;
        const crossT = a.t + frac * (b.t - a.t);
        const err = crossT - expectedBoundaryMs;
        if (bestError === null || Math.abs(err) < Math.abs(bestError)) {
          bestError = err;
        }
      }
    }
    return bestError;
  }

  private pushRecentBit(bit: 0 | 1): void {
    this.recentBits.push(bit);
    if (this.recentBits.length > 64) {
      this.recentBits.shift();
    }
  }
}

/**
 * Real-time FSK Acoustic Receiver powered by Web Audio AnalyserNode:
 * - 2048-pt FFT spectrum for live visualizer
 * - 512-sample (~10.7ms) Hann-windowed Goertzel detector + equalized preamble lock
 * - Zero-gain silent sink to prevent browser audio graph suspension
 */
export class AcousticReceiver {
  private audioCtx: AudioContext | null = null;
  private ownsContext = false;
  private mediaStream: MediaStream | null = null;
  private sourceNode: AudioNode | null = null;
  private analyser: AnalyserNode | null = null;
  private silentSink: GainNode | null = null;

  private fftBuffer: Float32Array<ArrayBuffer> = new Float32Array(
    new ArrayBuffer(PROTOCOL_CONSTANTS.FFT_SIZE * 2)
  );
  private timeBuffer: Float32Array<ArrayBuffer> = new Float32Array(
    new ArrayBuffer(PROTOCOL_CONSTANTS.FFT_SIZE * 4)
  );

  private pollTimer: number | null = null;
  private running = false;

  private band: CarrierBandId;
  private speed: SymbolSpeedId;
  private snrThresholdDb: number;
  private onTelemetry?: (telemetry: ReceiverTelemetry) => void;
  private onPacket?: (packet: ReceivedPacketEvent) => void;
  private onError?: (error: Error) => void;

  private demodulator: FskSymbolDemodulator;
  private lastTelemetryEmit = 0;

  constructor(options: AcousticReceiverOptions) {
    this.band = options.band;
    this.speed = options.speed;
    this.snrThresholdDb = options.snrThresholdDb ?? 8;
    this.onTelemetry = options.onTelemetry;
    this.onPacket = options.onPacket;
    this.onError = options.onError;

    this.demodulator = new FskSymbolDemodulator(
      SYMBOL_SPEEDS[this.speed].bitDurationMs,
      this.snrThresholdDb,
      ({ result, avgSnrDb, latencyMs }) => {
        this.onPacket?.({
          id: `pkt-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          timestamp: Date.now(),
          band: this.band,
          speed: this.speed,
          snrDb: avgSnrDb,
          latencyMs,
          result,
        });
      }
    );
  }

  public updateConfig(band: CarrierBandId, speed: SymbolSpeedId): void {
    const bandChanged = this.band !== band;
    this.band = band;
    this.speed = speed;
    this.demodulator.configure(
      SYMBOL_SPEEDS[speed].bitDurationMs,
      this.snrThresholdDb
    );
    if (bandChanged) {
      this.demodulator.clearHarqBuffer();
      this.demodulator.reset();
    }
  }

  public setSnrThreshold(db: number): void {
    this.snrThresholdDb = db;
    this.demodulator.setSnrThreshold(db);
  }

  public getAnalyser(): AnalyserNode | null {
    return this.analyser;
  }

  public getAudioContext(): AudioContext | null {
    return this.audioCtx;
  }

  public isRunning(): boolean {
    return this.running;
  }

  /**
   * Starts microphone capture with browser voice DSP explicitly disabled.
   */
  public async startMicrophone(): Promise<{ sampleRate: number }> {
    if (this.running) {
      return { sampleRate: this.audioCtx?.sampleRate ?? 48000 };
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
        },
        video: false,
      });

      const audioCtx = new AudioContext();
      if (audioCtx.state === 'suspended') {
        await audioCtx.resume();
      }

      const source = audioCtx.createMediaStreamSource(stream);
      this.mediaStream = stream;
      this.ownsContext = true;
      this.attachSource(audioCtx, source);

      return { sampleRate: audioCtx.sampleRate };
    } catch (err) {
      const error =
        err instanceof Error
          ? err
          : new Error('Unable to access microphone.');
      this.onError?.(error);
      throw error;
    }
  }

  /**
   * Attaches the receiver directly to an existing Web Audio node (used by Loopback Lab).
   */
  public startFromAudioNode(audioCtx: AudioContext, sourceNode: AudioNode): void {
    if (this.running) {
      this.stop();
    }
    this.ownsContext = false;
    this.attachSource(audioCtx, sourceNode);
  }

  private attachSource(audioCtx: AudioContext, sourceNode: AudioNode): void {
    this.audioCtx = audioCtx;
    this.sourceNode = sourceNode;

    const analyser = audioCtx.createAnalyser();
    analyser.fftSize = PROTOCOL_CONSTANTS.FFT_SIZE;
    analyser.smoothingTimeConstant = 0.2;
    analyser.minDecibels = -125;
    analyser.maxDecibels = -5;

    sourceNode.connect(analyser);

    const silentSink = audioCtx.createGain();
    silentSink.gain.setValueAtTime(0, audioCtx.currentTime);
    analyser.connect(silentSink);
    silentSink.connect(audioCtx.destination);

    this.analyser = analyser;
    this.silentSink = silentSink;
    this.fftBuffer = new Float32Array(
      new ArrayBuffer(analyser.frequencyBinCount * 4)
    );
    this.timeBuffer = new Float32Array(
      new ArrayBuffer(analyser.fftSize * 4)
    );
    this.running = true;
    this.demodulator.reset();

    this.pollTimer = window.setInterval(() => {
      this.processFrame();
    }, 8);
  }

  public stop(): void {
    this.running = false;
    if (this.pollTimer !== null) {
      window.clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    try {
      this.sourceNode?.disconnect();
      this.analyser?.disconnect();
      this.silentSink?.disconnect();
    } catch {
      // Ignore disconnect errors
    }
    if (this.mediaStream) {
      this.mediaStream.getTracks().forEach((track) => track.stop());
      this.mediaStream = null;
    }
    if (this.ownsContext && this.audioCtx && this.audioCtx.state !== 'closed') {
      void this.audioCtx.close().catch(() => undefined);
    }
    this.audioCtx = null;
    this.sourceNode = null;
    this.analyser = null;
    this.silentSink = null;
    this.demodulator.reset();
  }

  private processFrame(): void {
    if (!this.running || !this.analyser || !this.audioCtx) return;

    const audioNowMs = this.audioCtx.currentTime * 1000;
    const wallNowMs = performance.now();
    this.analyser.getFloatTimeDomainData(this.timeBuffer);

    const bandCfg = CARRIER_BANDS[this.band];
    const sampleRate = this.audioCtx.sampleRate;
    const fftSize = this.analyser.fftSize;

    const { bit0Db, bit1Db, noiseFloorDb, snrDb } = measureBandPowerFromPcm(
      this.timeBuffer,
      bandCfg.freq0,
      bandCfg.freq1,
      sampleRate
    );

    const prevState = this.demodulator.getState();
    this.demodulator.pushObservation(audioNowMs, bit0Db, bit1Db, snrDb);
    const nextState = this.demodulator.getState();

    if (nextState !== prevState || wallNowMs - this.lastTelemetryEmit >= 50) {
      this.lastTelemetryEmit = wallNowMs;
      this.analyser.getFloatFrequencyData(this.fftBuffer);

      const dominantBit: 0 | 1 | null =
        snrDb >= this.snrThresholdDb && Math.abs(bit1Db - bit0Db) >= 1.8
          ? bit1Db > bit0Db
            ? 1
            : 0
          : null;

      this.onTelemetry?.({
        state: nextState,
        snrDb,
        bit0Db,
        bit1Db,
        noiseFloorDb,
        dominantBit,
        sampleRate,
        fftSize,
        fftData: this.fftBuffer,
        recentBits: this.demodulator.getRecentBits(),
        decodedBitCount: this.demodulator.getDecodedBitCount(),
        expectedTotalBits: this.demodulator.getExpectedTotalBits(),
        clockDriftMs: this.demodulator.getClockDriftMs(),
      });
    }
  }
}
