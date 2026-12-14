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
 * Measures peak magnitude (dBFS) within ±1 bin of target frequency to handle
 * slight hardware clock tolerance between transmitting and receiving devices.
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
 * Estimates local ambient noise floor (dBFS) from adjacent bins around the two carriers,
 * excluding the carrier bins themselves.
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
  // Median noise floor resists narrowband interference spikes
  return samples[Math.floor(samples.length / 2)];
}

/**
 * Real-time FSK Acoustic Receiver powered by Web Audio AnalyserNode (fftSize=2048).
 * Features explicit mic DSP bypass, live SNR telemetry, preamble lock, debounce,
 * and edge-tracked clock-drift recovery.
 */
export class AcousticReceiver {
  private audioCtx: AudioContext | null = null;
  private ownsContext = false;
  private mediaStream: MediaStream | null = null;
  private sourceNode: AudioNode | null = null;
  private analyser: AnalyserNode | null = null;
  private fftBuffer: Float32Array<ArrayBuffer> = new Float32Array(
    new ArrayBuffer(PROTOCOL_CONSTANTS.FFT_SIZE * 2)
  );
  private pollTimer: number | null = null;
  private running = false;

  private band: CarrierBandId;
  private speed: SymbolSpeedId;
  private snrThresholdDb: number;
  private onTelemetry?: (telemetry: ReceiverTelemetry) => void;
  private onPacket?: (packet: ReceivedPacketEvent) => void;
  private onError?: (error: Error) => void;

  // Synchronizer state machine variables
  private state: ReceiverState = 'IDLE';
  private stateFlashUntil = 0;
  private lastRawBit: 0 | 1 | null = null;
  private debounceCount = 0;
  private stableBit: 0 | 1 | null = null;
  private nextSampleTime = 0;
  private frameStartTime = 0;
  private clockDriftMs = 0;

  private preambleShiftReg: number[] = [];
  private decodedBits: number[] = [];
  private recentBits: number[] = [];
  private expectedTotalBits = 0;
  private snrAccumulator = 0;
  private snrSampleCount = 0;
  private lastTelemetryEmit = 0;

  constructor(options: AcousticReceiverOptions) {
    this.band = options.band;
    this.speed = options.speed;
    this.snrThresholdDb = options.snrThresholdDb ?? 8;
    this.onTelemetry = options.onTelemetry;
    this.onPacket = options.onPacket;
    this.onError = options.onError;
  }

  public updateConfig(band: CarrierBandId, speed: SymbolSpeedId): void {
    const changed = this.band !== band || this.speed !== speed;
    this.band = band;
    this.speed = speed;
    if (changed) {
      this.resetSyncState();
    }
  }

  public setSnrThreshold(db: number): void {
    this.snrThresholdDb = db;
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
   * Starts microphone capture with browser audio processing explicitly disabled.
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
    analyser.smoothingTimeConstant = 0.12;
    analyser.minDecibels = -125;
    analyser.maxDecibels = -5;

    sourceNode.connect(analyser);
    this.analyser = analyser;
    this.fftBuffer = new Float32Array(
      new ArrayBuffer(analyser.frequencyBinCount * 4)
    );
    this.running = true;
    this.resetSyncState();

    // High-resolution 10ms DSP sampling loop (independent of background tab RAF throttling)
    this.pollTimer = window.setInterval(() => {
      this.processFrame();
    }, 10);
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
    this.resetSyncState();
  }

  private resetSyncState(): void {
    this.state = 'IDLE';
    this.lastRawBit = null;
    this.debounceCount = 0;
    this.stableBit = null;
    this.nextSampleTime = 0;
    this.clockDriftMs = 0;
    this.preambleShiftReg = [];
    this.decodedBits = [];
    this.expectedTotalBits = 0;
    this.snrAccumulator = 0;
    this.snrSampleCount = 0;
  }

  private processFrame(): void {
    if (!this.running || !this.analyser || !this.audioCtx) return;

    const now = performance.now();
    this.analyser.getFloatFrequencyData(this.fftBuffer);

    const bandCfg = CARRIER_BANDS[this.band];
    const speedCfg = SYMBOL_SPEEDS[this.speed];
    const bitDurMs = speedCfg.bitDurationMs;
    const sampleRate = this.audioCtx.sampleRate;
    const fftSize = this.analyser.fftSize;

    const bit0Db = measureCarrierDb(this.fftBuffer, bandCfg.freq0, sampleRate, fftSize);
    const bit1Db = measureCarrierDb(this.fftBuffer, bandCfg.freq1, sampleRate, fftSize);
    const noiseFloorDb = measureLocalNoiseFloorDb(
      this.fftBuffer,
      bandCfg.freq0,
      bandCfg.freq1,
      sampleRate,
      fftSize
    );

    const peakDb = Math.max(bit0Db, bit1Db);
    const snrDb = Math.max(0, peakDb - noiseFloorDb);
    const carrierSeparationDb = Math.abs(bit1Db - bit0Db);

    // Debounced bit classification
    let dominantBit: 0 | 1 | null = null;
    if (snrDb >= this.snrThresholdDb && carrierSeparationDb >= 2.5) {
      dominantBit = bit1Db > bit0Db ? 1 : 0;
    }

    const prevStableBit = this.stableBit;
    if (dominantBit !== null) {
      if (dominantBit === this.lastRawBit) {
        this.debounceCount++;
        if (this.debounceCount >= 2) {
          this.stableBit = dominantBit;
        }
      } else {
        this.lastRawBit = dominantBit;
        this.debounceCount = 1;
      }
    } else {
      this.lastRawBit = null;
      this.debounceCount = 0;
    }

    const bitTransitioned =
      this.stableBit !== null &&
      prevStableBit !== null &&
      this.stableBit !== prevStableBit;

    // Clear brief VERIFIED / CRC_ERROR display latch after 1.6s
    if (
      (this.state === 'VERIFIED' || this.state === 'CRC_ERROR') &&
      now >= this.stateFlashUntil
    ) {
      this.resetSyncState();
    }

    // State machine: IDLE -> PREAMBLE_LOCK -> DECODING -> VERIFIED/CRC_ERROR
    if (this.state === 'IDLE') {
      // Wait for leading Bit 1 of Sync Preamble (10101011)
      if (this.stableBit === 1 && snrDb >= this.snrThresholdDb) {
        this.state = 'PREAMBLE_LOCK';
        this.frameStartTime = now;
        this.preambleShiftReg = [1];
        this.pushRecentBit(1);
        // Sample center of next bit
        this.nextSampleTime = now + bitDurMs * 1.45;
        this.snrAccumulator = snrDb;
        this.snrSampleCount = 1;
      }
    } else if (this.state === 'PREAMBLE_LOCK' || this.state === 'DECODING') {
      // Clock-drift recovery: re-center sampling clock on detected bit edges
      if (bitTransitioned) {
        const idealNext = now + bitDurMs * 0.5;
        const errorMs = idealNext - this.nextSampleTime;
        // Only apply drift correction if transition is reasonably close to expected boundary
        if (Math.abs(errorMs) <= bitDurMs * 0.35) {
          this.nextSampleTime += errorMs * 0.45;
          this.clockDriftMs = errorMs;
        }
      }

      // Timeout protection if carrier drops out completely for > 4 bit periods
      if (dominantBit === null && now - this.nextSampleTime > bitDurMs * 3.5) {
        this.resetSyncState();
      } else if (now >= this.nextSampleTime) {
        // Sample current symbol
        const sampledBit: 0 | 1 =
          dominantBit !== null ? dominantBit : bit1Db >= bit0Db ? 1 : 0;
        this.nextSampleTime += bitDurMs;
        this.snrAccumulator += snrDb;
        this.snrSampleCount++;
        this.pushRecentBit(sampledBit);

        if (this.state === 'PREAMBLE_LOCK') {
          this.preambleShiftReg.push(sampledBit);
          if (this.preambleShiftReg.length > 8) {
            this.preambleShiftReg.shift();
          }

          if (this.matchesPreamble(this.preambleShiftReg)) {
            this.state = 'DECODING';
            this.decodedBits = [...PROTOCOL_CONSTANTS.SYNC_PREAMBLE_BITS];
            this.expectedTotalBits = 32; // Minimum header (24) + CRC (8) until Length arrives
          } else if (now - this.frameStartTime > bitDurMs * 18) {
            // False trigger timeout
            this.resetSyncState();
          }
        } else if (this.state === 'DECODING') {
          this.decodedBits.push(sampledBit);

          // Once we have Preamble (8) + Flags (8) + Length (8) = 24 bits, compute exact total frame bits
          if (this.decodedBits.length === 24) {
            const headerBytes = bitsToBytes(this.decodedBits);
            const payloadLen = headerBytes[2];
            // Total bytes = 1(Preamble) + 1(Flags) + 1(Len) + payloadLen + payloadLen(FEC) + 1(CRC)
            const totalBytes = 4 + payloadLen * 2;
            this.expectedTotalBits = totalBytes * 8;
          }

          if (
            this.expectedTotalBits >= 32 &&
            this.decodedBits.length >= this.expectedTotalBits
          ) {
            this.finalizePacket(now);
          }
        }
      }
    }

    // Throttle UI telemetry callbacks to ~30fps
    if (now - this.lastTelemetryEmit >= 33) {
      this.lastTelemetryEmit = now;
      this.onTelemetry?.({
        state: this.state,
        snrDb,
        bit0Db,
        bit1Db,
        noiseFloorDb,
        dominantBit,
        sampleRate,
        fftSize,
        fftData: this.fftBuffer,
        recentBits: [...this.recentBits],
        decodedBitCount: this.decodedBits.length,
        expectedTotalBits: this.expectedTotalBits,
        clockDriftMs: this.clockDriftMs,
      });
    }
  }

  private matchesPreamble(bits: readonly number[]): boolean {
    if (bits.length !== 8) return false;
    const expected = PROTOCOL_CONSTANTS.SYNC_PREAMBLE_BITS;
    for (let i = 0; i < 8; i++) {
      if (bits[i] !== expected[i]) return false;
    }
    return true;
  }

  private pushRecentBit(bit: 0 | 1): void {
    this.recentBits.push(bit);
    if (this.recentBits.length > 64) {
      this.recentBits.shift();
    }
  }

  private finalizePacket(now: number): void {
    const frameBytes = bitsToBytes(this.decodedBits);
    const result = decodeFrame(frameBytes);
    const avgSnr =
      this.snrSampleCount > 0 ? this.snrAccumulator / this.snrSampleCount : 0;
    const latencyMs = Math.max(0, Math.round(now - this.frameStartTime));

    this.state = result.valid ? 'VERIFIED' : 'CRC_ERROR';
    this.stateFlashUntil = now + 1600;

    this.onPacket?.({
      id: `pkt-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      timestamp: Date.now(),
      band: this.band,
      speed: this.speed,
      snrDb: Number(avgSnr.toFixed(1)),
      latencyMs,
      result,
    });
  }
}
