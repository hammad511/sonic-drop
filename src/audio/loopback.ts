import {
  type CarrierBandId,
  type SymbolSpeedId,
} from './config';
import {
  decodeFrame,
  type DecodedFrameResult,
  type EncodedFrame,
} from './protocol';
import {
  AcousticReceiver,
  type ReceivedPacketEvent,
  type ReceiverTelemetry,
} from './receiver';
import { transmitFrameOnce, type TransmitProgress } from './transmitter';

export type NoiseColor = 'white' | 'pink';

export interface LoopbackChannelConfig {
  band: CarrierBandId;
  speed: SymbolSpeedId;
  noiseColor: NoiseColor;
  noiseLevel: number; // 0.0 to 1.0
  monitorSpeakers: boolean;
}

export interface SyntheticStressTestResult {
  injectedBitFlips: number[];
  corruptedBytes: Uint8Array;
  decoded: DecodedFrameResult;
  recoveredText: string | null;
}

/**
 * Generates a 3-second looping AudioBuffer containing either White Noise
 * or Paul Kellet's accurate -3dB/octave Pink Noise filter.
 */
function createNoiseBuffer(
  audioCtx: AudioContext,
  color: NoiseColor
): AudioBuffer {
  const sampleRate = audioCtx.sampleRate;
  const length = sampleRate * 3;
  const buffer = audioCtx.createBuffer(1, length, sampleRate);
  const data = buffer.getChannelData(0);

  if (color === 'white') {
    for (let i = 0; i < length; i++) {
      data[i] = Math.random() * 2 - 1;
    }
    return buffer;
  }

  // Paul Kellet's pink noise filter approximation
  let b0 = 0;
  let b1 = 0;
  let b2 = 0;
  let b3 = 0;
  let b4 = 0;
  let b5 = 0;
  let b6 = 0;
  for (let i = 0; i < length; i++) {
    const white = Math.random() * 2 - 1;
    b0 = 0.99886 * b0 + white * 0.0555179;
    b1 = 0.99332 * b1 + white * 0.0750759;
    b2 = 0.96900 * b2 + white * 0.1538520;
    b3 = 0.86650 * b3 + white * 0.3104856;
    b4 = 0.55000 * b4 + white * 0.5329522;
    b5 = -0.7616 * b5 - white * 0.0168980;
    data[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362) * 0.16;
    b6 = white * 0.115926;
  }

  return buffer;
}

/**
 * Real-time single-device Web Audio Acoustic Loopback Bus:
 * Routes real OscillatorNode FSK signal + real White/Pink Noise generator into
 * the real AcousticReceiver AnalyserNode with optional speaker monitoring.
 */
export class AcousticLoopbackLab {
  private audioCtx: AudioContext | null = null;
  private mixBus: GainNode | null = null;
  private monitorGain: GainNode | null = null;
  private noiseGain: GainNode | null = null;
  private noiseSource: AudioBufferSourceNode | null = null;
  private receiver: AcousticReceiver | null = null;
  private activeNoiseColor: NoiseColor = 'pink';
  private active = false;

  public async start(
    config: LoopbackChannelConfig,
    callbacks: {
      onTelemetry: (t: ReceiverTelemetry) => void;
      onPacket: (p: ReceivedPacketEvent) => void;
    }
  ): Promise<{ sampleRate: number }> {
    if (this.active) {
      this.stop();
    }

    const ctx = new AudioContext();
    if (ctx.state === 'suspended') {
      await ctx.resume();
    }

    const mixBus = ctx.createGain();
    mixBus.gain.setValueAtTime(1.0, ctx.currentTime);

    const monitorGain = ctx.createGain();
    monitorGain.gain.setValueAtTime(config.monitorSpeakers ? 0.2 : 0.0, ctx.currentTime);
    mixBus.connect(monitorGain);
    monitorGain.connect(ctx.destination);

    const noiseGain = ctx.createGain();
    noiseGain.gain.setValueAtTime(this.mapNoiseGain(config.noiseLevel), ctx.currentTime);
    noiseGain.connect(mixBus);

    this.audioCtx = ctx;
    this.mixBus = mixBus;
    this.monitorGain = monitorGain;
    this.noiseGain = noiseGain;
    this.activeNoiseColor = config.noiseColor;
    this.startNoiseNode(config.noiseColor);

    const receiver = new AcousticReceiver({
      band: config.band,
      speed: config.speed,
      snrThresholdDb: 7,
      onTelemetry: callbacks.onTelemetry,
      onPacket: callbacks.onPacket,
    });
    receiver.startFromAudioNode(ctx, mixBus);
    this.receiver = receiver;
    this.active = true;

    return { sampleRate: ctx.sampleRate };
  }

  private mapNoiseGain(level01: number): number {
    // Exponential curve gives smooth perceptual SNR control from 0dB clean to severe interference
    const clamped = Math.max(0, Math.min(1, level01));
    return clamped === 0 ? 0 : Math.pow(clamped, 1.8) * 1.45;
  }

  private startNoiseNode(color: NoiseColor): void {
    if (!this.audioCtx || !this.noiseGain) return;
    if (this.noiseSource) {
      try {
        this.noiseSource.stop();
        this.noiseSource.disconnect();
      } catch {
        // ignore
      }
    }
    const src = this.audioCtx.createBufferSource();
    src.buffer = createNoiseBuffer(this.audioCtx, color);
    src.loop = true;
    src.connect(this.noiseGain);
    src.start();
    this.noiseSource = src;
  }

  public updateChannel(config: LoopbackChannelConfig): void {
    if (!this.active || !this.audioCtx) return;

    this.receiver?.updateConfig(config.band, config.speed);

    if (this.noiseGain) {
      this.noiseGain.gain.setTargetAtTime(
        this.mapNoiseGain(config.noiseLevel),
        this.audioCtx.currentTime,
        0.03
      );
    }

    if (this.monitorGain) {
      this.monitorGain.gain.setTargetAtTime(
        config.monitorSpeakers ? 0.2 : 0.0,
        this.audioCtx.currentTime,
        0.03
      );
    }

    if (config.noiseColor !== this.activeNoiseColor) {
      this.activeNoiseColor = config.noiseColor;
      this.startNoiseNode(config.noiseColor);
    }
  }

  public async transmitThroughBus(
    frame: EncodedFrame,
    band: CarrierBandId,
    speed: SymbolSpeedId,
    signal?: AbortSignal,
    onProgress?: (progress: TransmitProgress) => void
  ): Promise<void> {
    if (!this.active || !this.audioCtx || !this.mixBus) {
      throw new Error('Loopback bus is not running.');
    }

    await transmitFrameOnce(frame, {
      band,
      speed,
      volume: 0.65,
      audioContext: this.audioCtx,
      destination: this.mixBus,
      signal,
      onProgress,
    });
  }

  public stop(): void {
    this.active = false;
    this.receiver?.stop();
    this.receiver = null;
    if (this.noiseSource) {
      try {
        this.noiseSource.stop();
        this.noiseSource.disconnect();
      } catch {
        // ignore
      }
      this.noiseSource = null;
    }
    if (this.audioCtx && this.audioCtx.state !== 'closed') {
      void this.audioCtx.close().catch(() => undefined);
    }
    this.audioCtx = null;
    this.mixBus = null;
    this.monitorGain = null;
    this.noiseGain = null;
  }
}

/**
 * Deterministic bit-flip channel stress-tester to instantly visualize how
 * Hamming(7,4) FEC repairs single-bit flips per nibble vs. how CRC-8 catches
 * unrecoverable multi-bit corruption in the same nibble.
 */
export function runFecStressSimulation(
  frame: EncodedFrame,
  mode: 'single-bit-scattered' | 'double-bit-burst'
): SyntheticStressTestResult {
  const corrupted = new Uint8Array(frame.bytes);
  const payloadStart = 3;
  const payloadLen = frame.lengthByte;
  const injectedBitFlips: number[] = [];

  if (payloadLen > 0) {
    if (mode === 'single-bit-scattered') {
      // Flip 1 bit in up to 4 distinct payload nibbles — Hamming(7,4) repairs 100% of them!
      const count = Math.min(payloadLen, 4);
      for (let i = 0; i < count; i++) {
        const byteIdx = payloadStart + i;
        const bitPos = i % 2 === 0 ? 5 : 1; // Alternating high nibble / low nibble
        corrupted[byteIdx] ^= 1 << bitPos;
        injectedBitFlips.push(byteIdx * 8 + (7 - bitPos));
      }
    } else {
      // Flip 2 bits in the same 4-bit nibble — exceeds Hamming(7,4) correction, caught by CRC-8!
      const byteIdx = payloadStart;
      corrupted[byteIdx] ^= 0b00110000; // Two bits in high nibble
      injectedBitFlips.push(byteIdx * 8 + 2, byteIdx * 8 + 3);
    }
  }

  const decoded = decodeFrame(corrupted);
  let recoveredText: string | null = null;
  if (decoded.valid) {
    recoveredText = new TextDecoder().decode(decoded.payloadBytes);
  }

  return {
    injectedBitFlips,
    corruptedBytes: corrupted,
    decoded,
    recoveredText,
  };
}
