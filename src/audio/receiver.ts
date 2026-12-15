import {
  CARRIER_BANDS,
  PROTOCOL_CONSTANTS,
  SYMBOL_SPEEDS,
  type CarrierBandId,
  type SymbolSpeedId,
} from './config';
import { bitsToBytes, decodeFrame, type DecodedFrameResult } from './protocol';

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
 * `GOERTZEL_WINDOW_SIZE` PCM samples. Provides ~10.7 ms time resolution with
 * zero FFT bin-quantization loss and -31.5 dB sidelobe suppression.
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
  // Normalize by coherent Hann window gain (0.5 * n / 2)^2 = (n / 4)^2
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

  // Sample 4 adjacent off-carrier reference frequencies for robust local noise-floor estimation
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
  soft: number; // bit1Db - bit0Db clamped to [-24, 24]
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
 * - Peak-tracked 8-bit matched-filter preamble correlator (0xAB = 10101011)
 * - Center-60% matched-filter integration per symbol (rejects transition ramps & echoes)
 * - Zero-crossing proportional clock-drift recovery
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

  // Active frame decoding state
  private frameStartMs = 0;
  private dataOriginMs = 0; // Exact timestamp where Bit 0 of Flags begins
  private nextDataBitIdx = 0; // 0 = first bit after 8-bit preamble
  private decodedBits: number[] = [];
  private recentBits: number[] = [];
  private expectedTotalBits = 0;
  private snrSum = 0;
  private snrCount = 0;
  private consecutiveLowSnrBits = 0;
  private clockDriftMs = 0;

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
      this.reset();
    }
  }

  public setSnrThreshold(db: number): void {
    this.snrThresholdDb = db;
  }

  public reset(): void {
    this.state = 'IDLE';
    this.observations = [];
    this.bestPreambleScore = -Infinity;
    this.bestPreambleEndMs = 0;
    this.frameStartMs = 0;
    this.dataOriginMs = 0;
    this.nextDataBitIdx = 0;
    this.decodedBits = [];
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
    const soft = Math.max(-24, Math.min(24, bit1Db - bit0Db));
    this.observations.push({ t: nowMs, soft, snrDb });

    // Retain ~12 bit periods of rolling soft history
    const retentionMs = Math.max(1400, this.bitDurMs * 13);
    const cutoff = nowMs - retentionMs;
    while (this.observations.length > 0 && this.observations[0].t < cutoff) {
      this.observations.shift();
    }

    // Clear VERIFIED / CRC_ERROR latch after 1.5s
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

  private averageWindow(
    startMs: number,
    endMs: number
  ): { avgSoft: number; avgSnr: number; count: number } {
    let softSum = 0;
    let snrSum = 0;
    let count = 0;

    for (let i = this.observations.length - 1; i >= 0; i--) {
      const obs = this.observations[i];
      if (obs.t > endMs) continue;
      if (obs.t < startMs) break;
      softSum += obs.soft;
      snrSum += obs.snrDb;
      count++;
    }

    if (count === 0) {
      // Jitter fallback: pick nearest observation within ±0.45 bit periods of window center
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
        return { avgSoft: 0, avgSnr: 0, count: 0 };
      }
      return { avgSoft: bestObs.soft, avgSnr: bestObs.snrDb, count: 1 };
    }
    return {
      avgSoft: softSum / count,
      avgSnr: snrSum / count,
      count,
    };
  }

  /**
   * Evaluates soft matched-filter correlation against the 8-bit 0xAB (10101011) preamble
   * and locks onto the exact correlation peak timestamp.
   */
  private evaluatePreambleSearch(nowMs: number, currentSnrDb: number): void {
    const bitDur = this.bitDurMs;
    const expected = PROTOCOL_CONSTANTS.SYNC_PREAMBLE_BITS;

    if (currentSnrDb >= this.snrThresholdDb) {
      this.state = 'PREAMBLE_LOCK';
    } else if (this.bestPreambleScore === -Infinity) {
      this.state = 'IDLE';
    }

    // Candidate preamble end is slightly behind `nowMs` so center-60% of bit 7 is complete
    const candidateEnd = nowMs - bitDur * 0.12;
    const earliestNeeded = candidateEnd - 8 * bitDur;
    if (
      this.observations.length === 0 ||
      this.observations[0].t > earliestNeeded + bitDur * 0.25
    ) {
      return;
    }

    let allBitsMatched = true;
    let score = 0;
    let totalSnr = 0;

    for (let k = 0; k < 8; k++) {
      const bitStart = candidateEnd - (8 - k) * bitDur;
      const winStart = bitStart + bitDur * 0.22;
      const winEnd = bitStart + bitDur * 0.78;
      const stats = this.averageWindow(winStart, winEnd);

      if (stats.count === 0 || stats.avgSnr < Math.min(this.snrThresholdDb * 0.6, 5)) {
        allBitsMatched = false;
        break;
      }

      const signed = expected[k] === 1 ? stats.avgSoft : -stats.avgSoft;
      if (signed < 1.6) {
        allBitsMatched = false;
        break;
      }

      score += signed;
      totalSnr += stats.avgSnr;
    }

    if (allBitsMatched) {
      if (score >= this.bestPreambleScore) {
        this.bestPreambleScore = score;
        this.bestPreambleEndMs = candidateEnd;
      }
    }

    // Once we have seen a valid preamble correlation and passed its peak by ~0.35 bit periods, lock!
    if (
      this.bestPreambleScore > -Infinity &&
      (nowMs - this.bestPreambleEndMs >= bitDur * 0.42 ||
        (!allBitsMatched && nowMs - this.bestPreambleEndMs >= bitDur * 0.2))
    ) {
      this.state = 'DECODING';
      this.frameStartMs = this.bestPreambleEndMs - 8 * bitDur;
      this.dataOriginMs = this.bestPreambleEndMs;
      this.nextDataBitIdx = 0;
      this.decodedBits = [...PROTOCOL_CONSTANTS.SYNC_PREAMBLE_BITS];
      this.expectedTotalBits = 32; // Header (24) + CRC (8) until Length byte arrives
      this.snrSum = totalSnr > 0 ? totalSnr : currentSnrDb * 8;
      this.snrCount = 8;
      this.consecutiveLowSnrBits = 0;
      this.clockDriftMs = 0;

      for (const b of PROTOCOL_CONSTANTS.SYNC_PREAMBLE_BITS) {
        this.pushRecentBit(b);
      }

      this.bestPreambleScore = -Infinity;
      this.bestPreambleEndMs = 0;

      // Immediately process any data bits that already elapsed during peak confirmation
      this.decodeAvailableBits(nowMs);
    }
  }

  private decodeAvailableBits(nowMs: number): void {
    const bitDur = this.bitDurMs;

    while (this.state === 'DECODING') {
      const bitStart = this.dataOriginMs + this.nextDataBitIdx * bitDur;
      const readyTime = bitStart + bitDur * 0.85;
      if (nowMs < readyTime) {
        break;
      }

      // Integrate over the center 60% of the symbol window (avoids 4ms ramp edges & echo smear)
      const winStart = bitStart + bitDur * 0.2;
      const winEnd = bitStart + bitDur * 0.8;
      const stats = this.averageWindow(winStart, winEnd);

      const bit: 0 | 1 = stats.avgSoft >= 0 ? 1 : 0;

      // Dropout protection if transmitter stopped mid-frame
      if (stats.avgSnr < Math.max(2.5, this.snrThresholdDb * 0.35)) {
        this.consecutiveLowSnrBits++;
        if (this.consecutiveLowSnrBits >= 8) {
          this.reset();
          return;
        }
      } else {
        this.consecutiveLowSnrBits = 0;
      }

      // Proportional zero-crossing clock-drift tracking on 0 <-> 1 transitions
      const prevBit = this.decodedBits[this.decodedBits.length - 1];
      if (prevBit !== undefined && bit !== prevBit) {
        const edgeError = this.findZeroCrossingError(bitStart);
        if (edgeError !== null && Math.abs(edgeError) <= bitDur * 0.32) {
          const nudge = Math.max(
            -bitDur * 0.12,
            Math.min(bitDur * 0.12, edgeError * 0.32)
          );
          this.dataOriginMs += nudge;
          this.clockDriftMs = edgeError;
        }
      }

      this.decodedBits.push(bit);
      this.pushRecentBit(bit);
      this.snrSum += stats.avgSnr;
      this.snrCount++;
      this.nextDataBitIdx++;

      // After Preamble (8) + Flags (8) + Length (8) = 24 bits, compute exact total frame bits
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
        const result = decodeFrame(frameBytes);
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
   * Finds the linearly interpolated timestamp where `soft` crossed 0 near `expectedBoundaryMs`.
   */
  private findZeroCrossingError(expectedBoundaryMs: number): number | null {
    const searchRadius = this.bitDurMs * 0.35;
    const minT = expectedBoundaryMs - searchRadius;
    const maxT = expectedBoundaryMs + searchRadius;

    let bestError: number | null = null;
    for (let i = 1; i < this.observations.length; i++) {
      const a = this.observations[i - 1];
      const b = this.observations[i];
      if (b.t < minT) continue;
      if (a.t > maxT) break;

      if ((a.soft <= 0 && b.soft > 0) || (a.soft >= 0 && b.soft < 0)) {
        const span = b.soft - a.soft;
        const frac = span !== 0 ? -a.soft / span : 0.5;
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
 * - 512-sample (~10.7ms) Hann-windowed Goertzel detector + matched-filter preamble lock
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

    // Connect a muted 0-gain sink to destination so Chromium/Safari never suspend pull processing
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

    // 8ms high-resolution sampling loop (~125 Hz)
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

    // Use Web Audio hardware clock for exact synchronization with OscillatorNode/AnalyserNode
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

    // Update FFT & telemetry ref at ~20fps (50ms) or immediately on state transitions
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
