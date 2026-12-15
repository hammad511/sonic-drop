import {
  CARRIER_BANDS,
  FSK16_FREQUENCIES,
  FSK16_FULL_SYNC_NIBBLES,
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

// Precomputed Hann windows: 512 samples (~10.7ms) for 2-FSK, 1024 samples (~21.3ms) for 16-FSK
const GOERTZEL_WINDOW_SIZE = 512;
const HANN_WINDOW = new Float32Array(GOERTZEL_WINDOW_SIZE);
for (let i = 0; i < GOERTZEL_WINDOW_SIZE; i++) {
  HANN_WINDOW[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (GOERTZEL_WINDOW_SIZE - 1)));
}

const GOERTZEL_16FSK_WINDOW_SIZE = 1280;
const HANN_WINDOW_1280 = new Float32Array(GOERTZEL_16FSK_WINDOW_SIZE);
for (let i = 0; i < GOERTZEL_16FSK_WINDOW_SIZE; i++) {
  HANN_WINDOW_1280[i] =
    0.5 * (1 - Math.cos((2 * Math.PI * i) / (GOERTZEL_16FSK_WINDOW_SIZE - 1)));
}
const WINDOWED_16FSK_SCRATCH = new Float32Array(GOERTZEL_16FSK_WINDOW_SIZE);

function measureGoertzelPreWindowedDb(
  windowed: Float32Array,
  n: number,
  targetHz: number,
  sampleRate: number
): number {
  const omega = (2 * Math.PI * targetHz) / sampleRate;
  const coeff = 2 * Math.cos(omega);
  let s1 = 0;
  let s2 = 0;
  for (let i = 0; i < n; i++) {
    const s0 = windowed[i] + coeff * s1 - s2;
    s2 = s1;
    s1 = s0;
  }
  const power = s1 * s1 + s2 * s2 - coeff * s1 * s2;
  const normScale = n * 0.25 * (n * 0.25);
  return 10 * Math.log10(Math.max(power / normScale, 1e-14));
}

/**
 * Exact Hann-windowed Goertzel power detector (dBFS) over the most recent
 * `windowSize` PCM samples (512 for 2-FSK, 1280 for sub-octave 16-FSK).
 */
export function measureGoertzelDb(
  pcmSamples: Float32Array,
  targetHz: number,
  sampleRate: number,
  windowSize: 512 | 1280 = 512
): number {
  const n = Math.min(windowSize, pcmSamples.length);
  if (n < 64) return -140;

  const win = windowSize === 1280 && n === 1280 ? HANN_WINDOW_1280 : HANN_WINDOW;
  const start = pcmSamples.length - n;
  const omega = (2 * Math.PI * targetHz) / sampleRate;
  const coeff = 2 * Math.cos(omega);

  let s1 = 0;
  let s2 = 0;
  for (let i = 0; i < n; i++) {
    const w = i < win.length ? win[i] : 1;
    const windowed = pcmSamples[start + i] * w;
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
 * Measures all 16 sub-octave carrier frequencies (2.2-4.075 kHz, 125 Hz spacing)
 * plus harmonic-free adjacent noise floor using a 1280-sample (~26.7 ms) Hann-windowed
 * Goertzel filter bank (< -38 dB adjacent-channel leakage).
 */
export function measure16FskBandFromPcm(
  pcmSamples: Float32Array,
  symbolFreqs: readonly number[],
  sampleRate: number
): {
  powers: Float32Array;
  peakDb: number;
  bestSymbol: number;
  noiseFloorDb: number;
  snrDb: number;
} {
  const n = Math.min(GOERTZEL_16FSK_WINDOW_SIZE, pcmSamples.length);
  const start = pcmSamples.length - n;
  for (let i = 0; i < n; i++) {
    WINDOWED_16FSK_SCRATCH[i] = pcmSamples[start + i] * HANN_WINDOW_1280[i];
  }

  const powers = new Float32Array(16);
  let peakDb = -160;
  let bestSymbol = 0;

  for (let s = 0; s < 16; s++) {
    const db = measureGoertzelPreWindowedDb(
      WINDOWED_16FSK_SCRATCH,
      n,
      symbolFreqs[s],
      sampleRate
    );
    powers[s] = db;
    if (db > peakDb) {
      peakDb = db;
      bestSymbol = s;
    }
  }

  // Strictly sub-band noise floor references (1450..2000 Hz) so speaker 2nd harmonics (>= 4.4 kHz)
  // can NEVER inflate the noise floor or suppress SNR even at high speaker volume.
  const refFreqs = [1450, 1650, 1850, 2000];
  const noiseVals = refFreqs
    .map((f) => measureGoertzelPreWindowedDb(WINDOWED_16FSK_SCRATCH, n, f, sampleRate))
    .sort((a, b) => a - b);
  const noiseFloorDb = (noiseVals[1] + noiseVals[2]) * 0.5;
  const snrDb = Math.max(0, peakDb - noiseFloorDb);

  return { powers, peakDb, bestSymbol, noiseFloorDb, snrDb };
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

interface Fsk16Observation {
  t: number;
  powers: Float32Array; // 16 channel dBFS values
  snrDb: number;
}

/**
 * Pure, testable 16-FSK Multi-Tone Symbol Demodulator (4 bits/symbol = 4x speed):
 * - Sub-octave 2.2-4.075 kHz band (zero 2nd-harmonic self-interference)
 * - 6-symbol sync lock ([0x0, 0xF, 0x5, 0xA, 0xA, 0xB]) with peak correlation tracking
 * - Real-time symbol-edge PLL clock-drift tracker (zero drift over 15+ second packets)
 * - Online per-channel adaptive EQ + ISI-free [0.34..0.74] median sampling
 * - Max-Log-MAP soft LLRs + Chase bit-flipping SECDED + Acoustic HARQ + Hamming(7,4) + CRC-8
 */
export class Fsk16SymbolDemodulator {
  private symDurMs: number;
  private snrThresholdDb: number;
  private onDecoded: DemodulatorFrameCallback;

  private state: ReceiverState = 'IDLE';
  private stateFlashUntil = 0;
  private observations: Fsk16Observation[] = [];

  private bestSyncScore = -Infinity;
  private bestSyncEndMs = 0;
  private bestSlopeDbPerCh = 0;
  private bestRefPeakDb = -35;

  private frameStartMs = 0;
  private dataOriginMs = 0;
  private slopeDbPerCh = 0;
  private refPeakDb = -35;
  private channelBiasDb: Float32Array = new Float32Array(16);
  private prevDecodedSym = 0xb; // Last sync symbol is 0xB
  private prevDecodedMarginDb = 12;
  private clockDriftMs = 0;
  private nextDataSymIdx = 0;
  private decodedBits: number[] = [];
  private decodedSoftValues: number[] = [];
  private recentBits: number[] = [];
  private expectedTotalBits = 0;
  private snrSum = 0;
  private snrCount = 0;
  private consecutiveLowSnrSyms = 0;

  private harqBuffer: {
    bitCount: number;
    softSum: number[];
    passes: number;
    updatedAtMs: number;
  } | null = null;

  constructor(
    symDurMs: number,
    snrThresholdDb: number,
    onDecoded: DemodulatorFrameCallback
  ) {
    this.symDurMs = symDurMs;
    this.snrThresholdDb = snrThresholdDb;
    this.onDecoded = onDecoded;
  }

  public configure(symDurMs: number, snrThresholdDb: number): void {
    const changed = Math.abs(this.symDurMs - symDurMs) > 0.1;
    this.symDurMs = symDurMs;
    this.snrThresholdDb = snrThresholdDb;
    if (changed) {
      this.harqBuffer = null;
      this.reset();
    }
  }

  public setSnrThreshold(db: number): void {
    this.snrThresholdDb = db;
  }

  public clearHarqBuffer(): void {
    this.harqBuffer = null;
  }

  public reset(): void {
    this.state = 'IDLE';
    this.observations = [];
    this.bestSyncScore = -Infinity;
    this.bestSyncEndMs = 0;
    this.bestSlopeDbPerCh = 0;
    this.bestRefPeakDb = -35;
    this.frameStartMs = 0;
    this.dataOriginMs = 0;
    this.slopeDbPerCh = 0;
    this.refPeakDb = -35;
    this.channelBiasDb.fill(0);
    this.prevDecodedSym = 0xb;
    this.prevDecodedMarginDb = 12;
    this.clockDriftMs = 0;
    this.nextDataSymIdx = 0;
    this.decodedBits = [];
    this.decodedSoftValues = [];
    this.expectedTotalBits = 0;
    this.snrSum = 0;
    this.snrCount = 0;
    this.consecutiveLowSnrSyms = 0;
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
    return Number(this.clockDriftMs.toFixed(1));
  }

  public pushObservation(
    nowMs: number,
    powers: Float32Array,
    snrDb: number
  ): void {
    this.observations.push({ t: nowMs, powers, snrDb });

    const retentionMs = Math.max(1500, this.symDurMs * 10);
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
      this.evaluateSyncSearch(nowMs, snrDb);
    } else if (this.state === 'DECODING') {
      this.decodeAvailableSymbols(nowMs);
    }
  }

  private medianWindowPowers(
    startMs: number,
    endMs: number
  ): { powers: Float32Array; avgSnr: number; count: number } {
    const matched: Fsk16Observation[] = [];
    for (let i = this.observations.length - 1; i >= 0; i--) {
      const obs = this.observations[i];
      if (obs.t > endMs) continue;
      if (obs.t < startMs) break;
      matched.push(obs);
    }

    if (matched.length === 0) {
      const center = (startMs + endMs) * 0.5;
      const maxDist = this.symDurMs * 0.45;
      let bestDist = Infinity;
      let bestObs: Fsk16Observation | null = null;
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
        return { powers: new Float32Array(16).fill(-120), avgSnr: 0, count: 0 };
      }
      return { powers: bestObs.powers, avgSnr: bestObs.snrDb, count: 1 };
    }

    const medPowers = new Float32Array(16);
    const tmp = new Array<number>(matched.length);
    const mid = matched.length >> 1;

    for (let ch = 0; ch < 16; ch++) {
      for (let k = 0; k < matched.length; k++) {
        tmp[k] = matched[k].powers[ch];
      }
      tmp.sort((a, b) => a - b);
      medPowers[ch] =
        matched.length % 2 === 1 ? tmp[mid] : (tmp[mid - 1] + tmp[mid]) * 0.5;
    }

    for (let k = 0; k < matched.length; k++) tmp[k] = matched[k].snrDb;
    tmp.sort((a, b) => a - b);
    const avgSnr =
      matched.length % 2 === 1 ? tmp[mid] : (tmp[mid - 1] + tmp[mid]) * 0.5;

    return { powers: medPowers, avgSnr, count: matched.length };
  }

  private evaluateSyncSearch(nowMs: number, currentSnrDb: number): void {
    const symDur = this.symDurMs;
    const syncSeq = FSK16_FULL_SYNC_NIBBLES; // [0x0, 0xF, 0x5, 0xA, 0xA, 0xB]
    const syncLen = syncSeq.length;

    if (currentSnrDb >= this.snrThresholdDb) {
      this.state = 'PREAMBLE_LOCK';
    } else if (this.bestSyncScore === -Infinity) {
      this.state = 'IDLE';
    }

    const candidateEnd = nowMs - symDur * 0.12;
    const earliestNeeded = candidateEnd - syncLen * symDur;
    if (
      this.observations.length === 0 ||
      this.observations[0].t > earliestNeeded + symDur * 0.25
    ) {
      return;
    }

    const winStats: { powers: Float32Array; avgSnr: number; count: number }[] = [];
    let totalSnr = 0;

    for (let k = 0; k < syncLen; k++) {
      const sStart = candidateEnd - (syncLen - k) * symDur;
      const stats = this.medianWindowPowers(
        sStart + symDur * 0.34,
        sStart + symDur * 0.74
      );
      if (stats.count === 0 || stats.avgSnr < Math.min(this.snrThresholdDb * 0.55, 4.5)) {
        winStats.length = 0;
        break;
      }
      winStats.push(stats);
      totalSnr += stats.avgSnr;
    }

    let allMatched = false;
    let score = 0;
    let slope = 0;
    let refPeak = -35;

    if (winStats.length === syncLen) {
      // Estimate linear speaker/mic frequency tilt from 0x0 (2.2k) vs 0xF (4.075k)
      const pLow = winStats[0].powers[0];
      const pHigh = winStats[1].powers[15];
      slope = Math.max(-1.6, Math.min(1.6, (pHigh - pLow) / 15));
      refPeak = (pLow + pHigh) * 0.5;

      allMatched = true;
      for (let k = 0; k < syncLen; k++) {
        const expectedSym = syncSeq[k];
        const raw = winStats[k].powers;
        let bestSym = 0;
        let bestDb = -Infinity;
        let secondDb = -Infinity;

        for (let ch = 0; ch < 16; ch++) {
          const eqDb = raw[ch] - slope * (ch - 7.5);
          if (eqDb > bestDb) {
            secondDb = bestDb;
            bestDb = eqDb;
            bestSym = ch;
          } else if (eqDb > secondDb) {
            secondDb = eqDb;
          }
        }

        const margin = bestDb - secondDb;
        if (bestSym !== expectedSym || margin < 2.2) {
          allMatched = false;
          break;
        }
        score += Math.min(24, margin);
      }
    }

    if (allMatched && score >= this.bestSyncScore) {
      this.bestSyncScore = score;
      this.bestSyncEndMs = candidateEnd;
      this.bestSlopeDbPerCh = slope;
      this.bestRefPeakDb = refPeak;
    }

    if (
      this.bestSyncScore > -Infinity &&
      (nowMs - this.bestSyncEndMs >= symDur * 0.42 ||
        (!allMatched && nowMs - this.bestSyncEndMs >= symDur * 0.2))
    ) {
      this.state = 'DECODING';
      this.frameStartMs = this.bestSyncEndMs - syncLen * symDur;
      this.dataOriginMs = this.bestSyncEndMs;
      this.slopeDbPerCh = this.bestSlopeDbPerCh;
      this.refPeakDb = this.bestRefPeakDb;
      for (let ch = 0; ch < 16; ch++) {
        this.channelBiasDb[ch] = this.slopeDbPerCh * (ch - 7.5);
      }
      this.prevDecodedSym = 0xb;
      this.prevDecodedMarginDb = 12;
      this.clockDriftMs = 0;
      this.nextDataSymIdx = 0;
      this.decodedBits = [...PROTOCOL_CONSTANTS.SYNC_PREAMBLE_BITS];
      this.decodedSoftValues = PROTOCOL_CONSTANTS.SYNC_PREAMBLE_BITS.map((b) =>
        b === 1 ? 24 : -24
      );
      this.expectedTotalBits = 32;
      this.snrSum = totalSnr > 0 ? totalSnr : currentSnrDb * syncLen;
      this.snrCount = syncLen;
      this.consecutiveLowSnrSyms = 0;

      for (const b of PROTOCOL_CONSTANTS.SYNC_PREAMBLE_BITS) {
        this.pushRecentBit(b);
      }

      this.bestSyncScore = -Infinity;
      this.bestSyncEndMs = 0;
      this.bestSlopeDbPerCh = 0;
      this.bestRefPeakDb = -35;

      this.decodeAvailableSymbols(nowMs);
    }
  }

  private decodeAvailableSymbols(nowMs: number): void {
    const symDur = this.symDurMs;

    while (this.state === 'DECODING') {
      const symStart = this.dataOriginMs + this.nextDataSymIdx * symDur;
      if (nowMs < symStart + symDur * 0.82) {
        break;
      }

      // ISI-free center sampling window [0.34..0.74] keeps 1280-sample Hann window
      // strictly inside the current symbol even at Turbo 72 bps (55.56 ms/sym)
      const stats = this.medianWindowPowers(
        symStart + symDur * 0.34,
        symStart + symDur * 0.74
      );

      if (stats.avgSnr < Math.max(2.0, this.snrThresholdDb * 0.3)) {
        this.consecutiveLowSnrSyms++;
        if (this.consecutiveLowSnrSyms >= 6) {
          this.reset();
          return;
        }
      } else {
        this.consecutiveLowSnrSyms = 0;
      }

      // Equalize all 16 channels using online per-channel bias
      const eqPowers = new Float32Array(16);
      let bestSym = 0;
      let bestDb = -Infinity;
      let secondDb = -Infinity;
      for (let ch = 0; ch < 16; ch++) {
        const eq = stats.powers[ch] - this.channelBiasDb[ch];
        eqPowers[ch] = eq;
        if (eq > bestDb) {
          secondDb = bestDb;
          bestDb = eq;
          bestSym = ch;
        } else if (eq > secondDb) {
          secondDb = eq;
        }
      }
      const symMarginDb = bestDb - secondDb;

      // Online Symbol-Edge PLL Clock-Drift Tracker:
      // Whenever symbol changes (~94% of symbols in 16-FSK), locate the exact
      // acoustic power crossover between prevSym and bestSym to cancel phone/laptop
      // crystal skew & OS timer jitter across arbitrarily long packets.
      if (
        bestSym !== this.prevDecodedSym &&
        symMarginDb >= 4.0 &&
        this.prevDecodedMarginDb >= 3.5
      ) {
        const phaseErr = this.findTransitionOffset(
          symStart,
          this.prevDecodedSym,
          bestSym
        );
        if (phaseErr !== null && Math.abs(phaseErr) <= symDur * 0.32) {
          const clamped = Math.max(-symDur * 0.2, Math.min(symDur * 0.2, phaseErr));
          const nudge = clamped * 0.28;
          this.dataOriginMs += nudge;
          this.clockDriftMs += nudge;
        }
      }

      // Gently adapt per-channel EQ bias on clean high-margin symbols to cancel
      // non-linear phone microphone / laptop speaker resonances & notches
      if (symMarginDb >= 7.0 && stats.avgSnr >= this.snrThresholdDb) {
        const rawPeak = stats.powers[bestSym];
        this.refPeakDb = this.refPeakDb * 0.94 + bestDb * 0.06;
        const measuredBias = Math.max(-18, Math.min(18, rawPeak - this.refPeakDb));
        this.channelBiasDb[bestSym] =
          this.channelBiasDb[bestSym] * 0.8 + measuredBias * 0.2;
      }

      this.prevDecodedSym = bestSym;
      this.prevDecodedMarginDb = symMarginDb;

      // Max-Log-MAP per-bit soft LLRs across all 4 bits of the 16-FSK nibble
      for (let bitPos = 3; bitPos >= 0; bitPos--) {
        const mask = 1 << bitPos;
        let max1 = -Infinity;
        let max0 = -Infinity;
        for (let ch = 0; ch < 16; ch++) {
          if ((ch & mask) !== 0) {
            if (eqPowers[ch] > max1) max1 = eqPowers[ch];
          } else {
            if (eqPowers[ch] > max0) max0 = eqPowers[ch];
          }
        }
        const llr = Math.max(-24, Math.min(24, max1 - max0));
        const bit: 0 | 1 = ((bestSym >> bitPos) & 1) === 1 ? 1 : 0;
        this.decodedBits.push(bit);
        this.decodedSoftValues.push(llr);
        this.pushRecentBit(bit);
      }

      this.snrSum += stats.avgSnr;
      this.snrCount++;
      this.nextDataSymIdx++;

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

        // Soft-decision Chase bit-flipping SECDED fallback (rescues 1-2 marginal bit glitches)
        if (!result.valid) {
          const softRescued = this.trySoftBitRecovery();
          if (softRescued) {
            result = softRescued;
          }
        }

        // Acoustic HARQ soft-combining fallback if a burst corrupted this pass
        if (!result.valid) {
          const harqRescued = this.tryHarqCombine(nowMs);
          if (harqRescued) {
            result = harqRescued;
          }
        }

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

  /**
   * Locates the exact acoustic boundary where outgoing symbol `prevSym` crosses
   * incoming symbol `curSym`, returning (crossT - expectedBoundaryMs).
   */
  private findTransitionOffset(
    expectedBoundaryMs: number,
    prevSym: number,
    curSym: number
  ): number | null {
    const searchRadius = this.symDurMs * 0.42;
    const minT = expectedBoundaryMs - searchRadius;
    const maxT = expectedBoundaryMs + searchRadius;

    let bestErr: number | null = null;
    for (let i = 1; i < this.observations.length; i++) {
      const a = this.observations[i - 1];
      const b = this.observations[i];
      if (b.t < minT) continue;
      if (a.t > maxT) break;

      const diffA =
        (a.powers[curSym] - this.channelBiasDb[curSym]) -
        (a.powers[prevSym] - this.channelBiasDb[prevSym]);
      const diffB =
        (b.powers[curSym] - this.channelBiasDb[curSym]) -
        (b.powers[prevSym] - this.channelBiasDb[prevSym]);

      // Rising crossover: prevSym dominated at a, curSym dominates at b
      if (diffA <= 0 && diffB > 0) {
        const span = diffB - diffA;
        const frac = span > 0 ? -diffA / span : 0.5;
        const crossT = a.t + frac * (b.t - a.t);
        const err = crossT - expectedBoundaryMs;
        if (bestErr === null || Math.abs(err) < Math.abs(bestErr)) {
          bestErr = err;
        }
      }
    }
    return bestErr;
  }

  /**
   * Soft-decision Chase bit-flipping recovery: tries flipping the 1 or 2 lowest-LLR
   * bits in the frame (skipping preamble/length) and verifies CRC-8 + zero uncorrectable SECDED.
   */
  private trySoftBitRecovery(): DecodedFrameResult | null {
    const totalBits = this.decodedBits.length;
    if (totalBits < 32) return null;

    const candidates: { idx: number; absLlr: number }[] = [];
    for (let i = 8; i < totalBits; i++) {
      // Never mutate length byte (bits 16..23)
      if (i >= 16 && i < 24) continue;
      candidates.push({ idx: i, absLlr: Math.abs(this.decodedSoftValues[i] ?? 24) });
    }
    candidates.sort((a, b) => a.absLlr - b.absLlr);
    const weakest = candidates.slice(0, 12);

    const scratch = [...this.decodedBits];

    // 1-bit flips
    for (let i = 0; i < weakest.length; i++) {
      const idx = weakest[i].idx;
      scratch[idx] ^= 1;
      const res = decodeFrame(bitsToBytes(scratch));
      if (res.valid && !res.uncorrectableDetected) {
        return { ...res, repairedBits: res.repairedBits + 1 };
      }
      scratch[idx] ^= 1;
    }

    // 2-bit flips among weakest 8 bits
    const top8 = weakest.slice(0, 8);
    for (let i = 0; i < top8.length; i++) {
      for (let j = i + 1; j < top8.length; j++) {
        const a = top8[i].idx;
        const b = top8[j].idx;
        scratch[a] ^= 1;
        scratch[b] ^= 1;
        const res = decodeFrame(bitsToBytes(scratch));
        if (res.valid && !res.uncorrectableDetected) {
          return { ...res, repairedBits: res.repairedBits + 2 };
        }
        scratch[a] ^= 1;
        scratch[b] ^= 1;
      }
    }

    return null;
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
    const combinedBytes = bitsToBytes(combinedBits);
    const res = decodeFrame(combinedBytes);
    return res.valid && !res.uncorrectableDetected ? res : null;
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
 * - Supports both 2-FSK (512-pt Goertzel) and 4x-faster 16-FSK (1024-pt Goertzel)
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

  private demodulator2Fsk: FskSymbolDemodulator;
  private demodulator16Fsk: Fsk16SymbolDemodulator;
  private lastTelemetryEmit = 0;

  constructor(options: AcousticReceiverOptions) {
    this.band = options.band;
    this.speed = options.speed;
    this.snrThresholdDb = options.snrThresholdDb ?? 8;
    this.onTelemetry = options.onTelemetry;
    this.onPacket = options.onPacket;
    this.onError = options.onError;

    const emitPacket: DemodulatorFrameCallback = ({
      result,
      avgSnrDb,
      latencyMs,
    }) => {
      this.onPacket?.({
        id: `pkt-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        timestamp: Date.now(),
        band: this.band,
        speed: this.speed,
        snrDb: avgSnrDb,
        latencyMs,
        result,
      });
    };

    this.demodulator2Fsk = new FskSymbolDemodulator(
      SYMBOL_SPEEDS[this.speed].bitDurationMs,
      this.snrThresholdDb,
      emitPacket
    );
    this.demodulator16Fsk = new Fsk16SymbolDemodulator(
      SYMBOL_SPEEDS[this.speed].bitDurationMs,
      this.snrThresholdDb,
      emitPacket
    );
  }

  public updateConfig(band: CarrierBandId, speed: SymbolSpeedId): void {
    const bandChanged = this.band !== band;
    this.band = band;
    this.speed = speed;
    const symDur = SYMBOL_SPEEDS[speed].bitDurationMs;
    this.demodulator2Fsk.configure(symDur, this.snrThresholdDb);
    this.demodulator16Fsk.configure(symDur, this.snrThresholdDb);
    if (bandChanged) {
      this.demodulator2Fsk.clearHarqBuffer();
      this.demodulator2Fsk.reset();
      this.demodulator16Fsk.clearHarqBuffer();
      this.demodulator16Fsk.reset();
    }
  }

  public setSnrThreshold(db: number): void {
    this.snrThresholdDb = db;
    this.demodulator2Fsk.setSnrThreshold(db);
    this.demodulator16Fsk.setSnrThreshold(db);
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
    this.demodulator2Fsk.reset();
    this.demodulator16Fsk.reset();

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
    this.demodulator2Fsk.reset();
    this.demodulator16Fsk.reset();
  }

  private processFrame(): void {
    if (!this.running || !this.analyser || !this.audioCtx) return;

    const audioNowMs = this.audioCtx.currentTime * 1000;
    const wallNowMs = performance.now();
    this.analyser.getFloatTimeDomainData(this.timeBuffer);

    const bandCfg = CARRIER_BANDS[this.band];
    const sampleRate = this.audioCtx.sampleRate;
    const fftSize = this.analyser.fftSize;

    let bit0Db = -120;
    let bit1Db = -120;
    let noiseFloorDb = -110;
    let snrDb = 0;
    let prevState: ReceiverState = 'IDLE';
    let nextState: ReceiverState = 'IDLE';
    let dominantBit: 0 | 1 | null = null;
    let activeDemod: FskSymbolDemodulator | Fsk16SymbolDemodulator;

    if (bandCfg.modulation === '16fsk') {
      const freqs = bandCfg.symbolFreqs ?? FSK16_FREQUENCIES;
      const m = measure16FskBandFromPcm(this.timeBuffer, freqs, sampleRate);
      bit0Db = m.powers[0];
      bit1Db = m.peakDb;
      noiseFloorDb = m.noiseFloorDb;
      snrDb = m.snrDb;

      prevState = this.demodulator16Fsk.getState();
      this.demodulator16Fsk.pushObservation(audioNowMs, m.powers, snrDb);
      nextState = this.demodulator16Fsk.getState();
      activeDemod = this.demodulator16Fsk;
      dominantBit = snrDb >= this.snrThresholdDb ? ((m.bestSymbol & 1) as 0 | 1) : null;
    } else {
      const m = measureBandPowerFromPcm(
        this.timeBuffer,
        bandCfg.freq0,
        bandCfg.freq1,
        sampleRate
      );
      bit0Db = m.bit0Db;
      bit1Db = m.bit1Db;
      noiseFloorDb = m.noiseFloorDb;
      snrDb = m.snrDb;

      prevState = this.demodulator2Fsk.getState();
      this.demodulator2Fsk.pushObservation(audioNowMs, bit0Db, bit1Db, snrDb);
      nextState = this.demodulator2Fsk.getState();
      activeDemod = this.demodulator2Fsk;
      dominantBit =
        snrDb >= this.snrThresholdDb && Math.abs(bit1Db - bit0Db) >= 1.8
          ? bit1Db > bit0Db
            ? 1
            : 0
          : null;
    }

    if (nextState !== prevState || wallNowMs - this.lastTelemetryEmit >= 50) {
      this.lastTelemetryEmit = wallNowMs;
      this.analyser.getFloatFrequencyData(this.fftBuffer);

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
        recentBits: activeDemod.getRecentBits(),
        decodedBitCount: activeDemod.getDecodedBitCount(),
        expectedTotalBits: activeDemod.getExpectedTotalBits(),
        clockDriftMs: activeDemod.getClockDriftMs(),
      });
    }
  }
}
