import {
  CARRIER_BANDS,
  FSK16_FREQUENCIES,
  FSK16_SYNC_PREFIX_NIBBLES,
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
 * Wake-up carrier duration in symbol periods played on F0 right before
 * the sync preamble so speaker amps settle before data starts.
 */
export const WAKEUP_LEAD_BITS = 2;

export function frameToNibbles(bytes: Uint8Array): number[] {
  const nibbles: number[] = [];
  for (let i = 0; i < bytes.length; i++) {
    nibbles.push((bytes[i] >> 4) & 0x0f);
    nibbles.push(bytes[i] & 0x0f);
  }
  return nibbles;
}

export function estimateTransmissionDurationMs(
  totalBits: number,
  speed: SymbolSpeedId,
  band: CarrierBandId = 'audible'
): number {
  const speedCfg = SYMBOL_SPEEDS[speed];
  const bandCfg = CARRIER_BANDS[band];
  if (bandCfg.modulation === '16fsk') {
    const dataSymbols = Math.ceil(totalBits / 4);
    const totalSymbols =
      WAKEUP_LEAD_BITS + FSK16_SYNC_PREFIX_NIBBLES.length + dataSymbols;
    return Math.ceil(totalSymbols * speedCfg.bitDurationMs + 70);
  }
  return Math.ceil((totalBits + WAKEUP_LEAD_BITS) * speedCfg.bitDurationMs + 60);
}

/**
 * Plays a single encoded acoustic FSK frame (either 2-FSK or 4x-faster 16-FSK)
 * using a sine-wave OscillatorNode with speaker wake-up lead-in and 4ms smooth
 * amplitude/frequency ramping to prevent speaker clicks.
 */
export async function transmitFrameOnce(
  frame: EncodedFrame,
  options: TransmitOptions,
  cycleNumber = 1
): Promise<void> {
  const bandCfg = CARRIER_BANDS[options.band];
  const speedCfg = SYMBOL_SPEEDS[options.speed];
  const symDurSec = speedCfg.bitDurationMs / 1000;
  const rampSec = PROTOCOL_CONSTANTS.RAMP_TIME_SEC;
  const volume = Math.min(1, Math.max(0.05, options.volume ?? 0.78));

  const ownContext = !options.audioContext;
  const audioCtx = options.audioContext ?? new AudioContext();
  if (audioCtx.state === 'suspended') {
    await audioCtx.resume();
  }

  const destination = options.destination ?? audioCtx.destination;
  const totalBits = frame.bits.length;

  if (totalBits === 0) {
    if (ownContext) {
      await audioCtx.close();
    }
    return;
  }

  // Build symbol frequency schedule for either 16-FSK (4 bits/symbol) or 2-FSK (1 bit/symbol)
  const is16Fsk = bandCfg.modulation === '16fsk';
  const freqTable = bandCfg.symbolFreqs ?? FSK16_FREQUENCIES;

  const symbolFreqsToSend: number[] = [];
  let dataStartSymbolOffset = WAKEUP_LEAD_BITS;

  if (is16Fsk) {
    // 2 wake-up symbols on F0 (1600 Hz) + 4-nibble sync prefix [0x0, 0xF, 0x5, 0xA]
    for (let w = 0; w < WAKEUP_LEAD_BITS; w++) {
      symbolFreqsToSend.push(freqTable[0]);
    }
    for (const syncNib of FSK16_SYNC_PREFIX_NIBBLES) {
      symbolFreqsToSend.push(freqTable[syncNib]);
    }
    dataStartSymbolOffset = WAKEUP_LEAD_BITS + FSK16_SYNC_PREFIX_NIBBLES.length;
    const nibbles = frameToNibbles(frame.bytes);
    for (const nib of nibbles) {
      symbolFreqsToSend.push(freqTable[nib]);
    }
  } else {
    for (let w = 0; w < WAKEUP_LEAD_BITS; w++) {
      symbolFreqsToSend.push(bandCfg.freq0);
    }
    for (let i = 0; i < totalBits; i++) {
      symbolFreqsToSend.push(frame.bits[i] === 1 ? bandCfg.freq1 : bandCfg.freq0);
    }
  }

  const totalSymbols = symbolFreqsToSend.length;
  const osc = audioCtx.createOscillator();
  const gain = audioCtx.createGain();
  osc.type = 'sine';
  osc.connect(gain);
  gain.connect(destination);

  const leadSilenceSec = 0.03;
  const tailHoldSec = 0.035;
  const oscStartTime = audioCtx.currentTime + leadSilenceSec;
  const oscEndTime = oscStartTime + totalSymbols * symDurSec + tailHoldSec;

  // Initialize silent before lead-in to prevent pop
  gain.gain.setValueAtTime(0.0001, audioCtx.currentTime);
  gain.gain.setValueAtTime(0.0001, oscStartTime);
  gain.gain.linearRampToValueAtTime(volume, oscStartTime + rampSec);

  // Schedule phase-continuous FSK tones with smooth 4ms transitions
  let prevFreq = symbolFreqsToSend[0];
  osc.frequency.setValueAtTime(prevFreq, oscStartTime);

  for (let s = 1; s < totalSymbols; s++) {
    const freq = symbolFreqsToSend[s];
    if (freq !== prevFreq) {
      const t = oscStartTime + s * symDurSec;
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
  const wallOscStart = performance.now() + leadSilenceSec * 1000;
  const bitsPerSym = bandCfg.bitsPerSymbol;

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
      const elapsedTotalMs = Math.max(0, performance.now() - wallOscStart);
      const symIdx = Math.min(
        totalSymbols - 1,
        Math.floor(elapsedTotalMs / speedCfg.bitDurationMs)
      );
      const dataSymIdx = Math.max(0, symIdx - dataStartSymbolOffset);
      const bitIndex = Math.min(totalBits - 1, dataSymIdx * bitsPerSym);
      const currentBit = frame.bits[bitIndex] ?? 0;
      const currentFreqHz = symbolFreqsToSend[symIdx] ?? bandCfg.freq0;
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
        currentBit: frame.bits[totalBits - 1] ?? 0,
        currentFreqHz: symbolFreqsToSend[totalSymbols - 1] ?? bandCfg.freq0,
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
