import {
  CARRIER_BANDS,
  PROTOCOL_CONSTANTS,
  SYMBOL_SPEEDS,
  type CarrierBandId,
  type SymbolSpeedId,
} from './config';
import type { EncodedFrame } from './protocol';

export type TransmitterState =
  | 'IDLE'
  | 'TRANSMITTING'
  | 'WAITING_ACK'
  | 'RETRYING'
  | 'ACK_CONFIRMED'
  | 'ACK_TIMEOUT';

export interface TransmitProgress {
  bitIndex: number;
  totalBits: number;
  currentBit: number;
  currentFreqHz: number;
  progress: number; // 0..1
  elapsedMs: number;
  estimatedTotalMs: number;
  broadcastCycle: number;
}

export interface TransmitOptions {
  band: CarrierBandId;
  speed: SymbolSpeedId;
  volume?: number; // 0.05..1.0
  repeatLoop?: boolean;
  repeatPauseMs?: number;
  destination?: AudioNode;
  audioContext?: AudioContext;
  signal?: AbortSignal;
  onProgress?: (progress: TransmitProgress) => void;
  onCycleComplete?: (cycle: number) => void;
}

/**
 * Wake-up carrier duration in bit periods played on F0 (Bit 0) right before
 * the 0xAB (10101011) preamble so speaker amps settle and the receiver sees
 * a sharp 0 -> 1 rising edge at bit 0 of the preamble.
 */
export const WAKEUP_LEAD_BITS = 2;

export function estimateTransmissionDurationMs(
  totalBits: number,
  speed: SymbolSpeedId
): number {
  const cfg = SYMBOL_SPEEDS[speed];
  return Math.ceil((totalBits + WAKEUP_LEAD_BITS) * cfg.bitDurationMs + 60);
}

/**
 * Plays a single encoded acoustic FSK frame using a sine-wave OscillatorNode
 * with 2-bit F0 speaker wake-up lead-in and 4ms smooth amplitude ramping
 * to prevent audible speaker clicks.
 */
export async function transmitFrameOnce(
  frame: EncodedFrame,
  options: TransmitOptions,
  cycleNumber = 1
): Promise<void> {
  const bandCfg = CARRIER_BANDS[options.band];
  const speedCfg = SYMBOL_SPEEDS[options.speed];
  const bitDurSec = speedCfg.bitDurationMs / 1000;
  const rampSec = PROTOCOL_CONSTANTS.RAMP_TIME_SEC;
  const volume = Math.min(1, Math.max(0.05, options.volume ?? 0.78));

  const ownContext = !options.audioContext;
  const audioCtx = options.audioContext ?? new AudioContext();
  if (audioCtx.state === 'suspended') {
    await audioCtx.resume();
  }

  const destination = options.destination ?? audioCtx.destination;
  const bits = frame.bits;
  const totalBits = bits.length;

  if (totalBits === 0) {
    if (ownContext) {
      await audioCtx.close();
    }
    return;
  }

  const osc = audioCtx.createOscillator();
  const gain = audioCtx.createGain();
  osc.type = 'sine';
  osc.connect(gain);
  gain.connect(destination);

  const leadSilenceSec = 0.03;
  const wakeupDurSec = WAKEUP_LEAD_BITS * bitDurSec;
  const tailHoldSec = 0.03;

  const oscStartTime = audioCtx.currentTime + leadSilenceSec;
  const dataStartTime = oscStartTime + wakeupDurSec;
  const dataEndTime = dataStartTime + totalBits * bitDurSec;
  const oscEndTime = dataEndTime + tailHoldSec;

  // Initialize silent before lead-in to prevent pop
  gain.gain.setValueAtTime(0.0001, audioCtx.currentTime);
  gain.gain.setValueAtTime(0.0001, oscStartTime);

  // Smooth 4ms attack envelope onto F0 wake-up carrier
  gain.gain.linearRampToValueAtTime(volume, oscStartTime + rampSec);
  osc.frequency.setValueAtTime(bandCfg.freq0, oscStartTime);

  // Schedule phase-continuous FSK symbols with smooth 4ms transitions
  let prevFreq = bandCfg.freq0;
  for (let i = 0; i < totalBits; i++) {
    const bit = bits[i];
    const freq = bit === 1 ? bandCfg.freq1 : bandCfg.freq0;
    const t = dataStartTime + i * bitDurSec;

    if (freq !== prevFreq) {
      osc.frequency.setValueAtTime(prevFreq, t);
      osc.frequency.linearRampToValueAtTime(freq, t + rampSec);
      prevFreq = freq;
    }
  }

  // Smooth 4ms release envelope after trailing hold
  gain.gain.setValueAtTime(volume, Math.max(oscStartTime + rampSec, oscEndTime - rampSec));
  gain.gain.linearRampToValueAtTime(0.0001, oscEndTime);

  osc.start(oscStartTime);
  osc.stop(oscEndTime + 0.015);

  const estimatedTotalMs = (oscEndTime - oscStartTime) * 1000;
  const wallDataStart = performance.now() + (leadSilenceSec + wakeupDurSec) * 1000;
  const wallOscStart = performance.now() + leadSilenceSec * 1000;

  return new Promise<void>((resolve, reject) => {
    let settled = false;
    let rafId = 0;

    const cleanup = async () => {
      if (rafId) cancelAnimationFrame(rafId);
      options.signal?.removeEventListener('abort', handleAbort);
      try {
        osc.disconnect();
        gain.disconnect();
      } catch {
        // Ignore already disconnected nodes
      }
      if (ownContext && audioCtx.state !== 'closed') {
        await audioCtx.close().catch(() => undefined);
      }
    };

    const handleAbort = () => {
      if (settled) return;
      settled = true;
      const now = audioCtx.currentTime;
      try {
        gain.gain.cancelScheduledValues(now);
        gain.gain.setValueAtTime(Math.max(0.0001, gain.gain.value), now);
        gain.gain.linearRampToValueAtTime(0.0001, now + rampSec);
        osc.stop(now + rampSec + 0.01);
      } catch {
        // Ignore stop errors if already stopped
      }
      void cleanup().then(() => {
        reject(new DOMException('Transmission aborted', 'AbortError'));
      });
    };

    if (options.signal?.aborted) {
      handleAbort();
      return;
    }

    options.signal?.addEventListener('abort', handleAbort, { once: true });

    const tick = () => {
      if (settled) return;
      const nowWall = performance.now();
      const elapsedTotalMs = Math.max(0, nowWall - wallOscStart);
      const elapsedDataMs = Math.max(0, nowWall - wallDataStart);
      const bitIndex = Math.min(
        totalBits - 1,
        Math.floor(elapsedDataMs / speedCfg.bitDurationMs)
      );
      const currentBit = nowWall < wallDataStart ? 0 : (bits[bitIndex] ?? 0);
      const currentFreqHz = currentBit === 1 ? bandCfg.freq1 : bandCfg.freq0;
      const progress = Math.min(1, elapsedTotalMs / Math.max(1, estimatedTotalMs));

      options.onProgress?.({
        bitIndex,
        totalBits,
        currentBit,
        currentFreqHz,
        progress,
        elapsedMs: elapsedTotalMs,
        estimatedTotalMs,
        broadcastCycle: cycleNumber,
      });

      if (elapsedTotalMs < estimatedTotalMs) {
        rafId = requestAnimationFrame(tick);
      }
    };

    rafId = requestAnimationFrame(tick);

    osc.onended = () => {
      if (settled) return;
      settled = true;
      options.onProgress?.({
        bitIndex: totalBits - 1,
        totalBits,
        currentBit: bits[totalBits - 1] ?? 0,
        currentFreqHz:
          (bits[totalBits - 1] ?? 0) === 1 ? bandCfg.freq1 : bandCfg.freq0,
        progress: 1,
        elapsedMs: estimatedTotalMs,
        estimatedTotalMs,
        broadcastCycle: cycleNumber,
      });
      void cleanup().then(() => {
        options.onCycleComplete?.(cycleNumber);
        resolve();
      });
    };
  });
}

/**
 * Supports single-shot or continuous repeat-broadcast loop transmission.
 */
export async function transmitFrame(
  frame: EncodedFrame,
  options: TransmitOptions
): Promise<void> {
  const repeatPauseMs = options.repeatPauseMs ?? 1800;
  let cycle = 1;

  while (true) {
    if (options.signal?.aborted) {
      throw new DOMException('Transmission aborted', 'AbortError');
    }

    await transmitFrameOnce(frame, options, cycle);

    if (!options.repeatLoop) {
      return;
    }

    cycle++;
    await sleepAbortable(repeatPauseMs, options.signal);
  }
}

export function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }
    const timer = window.setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      window.clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
