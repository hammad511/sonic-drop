import { ACK_CONFIG, PROTOCOL_CONSTANTS } from './config';
import type { EncodedFrame } from './protocol';
import {
  measureCarrierDb,
  measureLocalNoiseFloorDb,
} from './receiver';
import {
  sleepAbortable,
  transmitFrameOnce,
  type TransmitOptions,
  type TransmitterState,
} from './transmitter';

export interface AckListenResult {
  confirmed: boolean;
  snrDb: number;
  latencyMs: number;
}

export interface HandshakeStatusEvent {
  state: TransmitterState;
  attempt: number;
  maxAttempts: number;
  message: string;
  ackSnrDb?: number;
}

/**
 * Emits a brief dual-tone acoustic ACK chirp (19.2 kHz -> 19.6 kHz)
 * with smooth 4ms amplitude ramping so the receiver can confirm CRC-8 delivery.
 */
export async function emitAckChirp(
  audioCtx?: AudioContext,
  destination?: AudioNode
): Promise<void> {
  const ownCtx = !audioCtx;
  const ctx = audioCtx ?? new AudioContext();
  if (ctx.state === 'suspended') {
    await ctx.resume();
  }

  const dest = destination ?? ctx.destination;
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = 'sine';
  osc.connect(gain);
  gain.connect(dest);

  const toneDurSec = ACK_CONFIG.toneDurationMs / 1000;
  const rampSec = ACK_CONFIG.rampMs / 1000;
  const start = ctx.currentTime + 0.03;
  const mid = start + toneDurSec;
  const end = mid + toneDurSec;

  gain.gain.setValueAtTime(0.0001, ctx.currentTime);
  gain.gain.setValueAtTime(0.0001, start);
  gain.gain.linearRampToValueAtTime(0.75, start + rampSec);
  gain.gain.setValueAtTime(0.75, end - rampSec);
  gain.gain.linearRampToValueAtTime(0.0001, end);

  osc.frequency.setValueAtTime(ACK_CONFIG.freqStart, start);
  osc.frequency.setValueAtTime(ACK_CONFIG.freqStart, mid);
  osc.frequency.linearRampToValueAtTime(ACK_CONFIG.freqEnd, mid + rampSec);

  osc.start(start);
  osc.stop(end + 0.015);

  return new Promise<void>((resolve) => {
    osc.onended = () => {
      try {
        osc.disconnect();
        gain.disconnect();
      } catch {
        // ignore
      }
      if (ownCtx && ctx.state !== 'closed') {
        void ctx.close().catch(() => undefined);
      }
      resolve();
    };
  });
}

/**
 * Listens on the microphone for the receiver's dual-tone ACK chirp (19.2 kHz -> 19.6 kHz).
 */
export async function listenForAckChirp(
  timeoutMs: number = ACK_CONFIG.listenTimeoutMs,
  signal?: AbortSignal
): Promise<AckListenResult> {
  const startWall = performance.now();
  let stream: MediaStream | null = null;
  let ctx: AudioContext | null = null;

  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
      },
      video: false,
    });

    ctx = new AudioContext();
    if (ctx.state === 'suspended') {
      await ctx.resume();
    }

    const src = ctx.createMediaStreamSource(stream);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = PROTOCOL_CONSTANTS.FFT_SIZE;
    analyser.smoothingTimeConstant = 0.1;
    src.connect(analyser);
    const silentSink = ctx.createGain();
    silentSink.gain.setValueAtTime(0, ctx.currentTime);
    analyser.connect(silentSink);
    silentSink.connect(ctx.destination);

    const fft = new Float32Array(analyser.frequencyBinCount);
    let sawFirstToneAt: number | null = null;
    let peakSnr = 0;

    return await new Promise<AckListenResult>((resolve, reject) => {
      const cleanup = () => {
        window.clearInterval(intervalId);
        signal?.removeEventListener('abort', onAbort);
      };

      const onAbort = () => {
        cleanup();
        reject(new DOMException('ACK listen aborted', 'AbortError'));
      };

      if (signal?.aborted) {
        onAbort();
        return;
      }

      signal?.addEventListener('abort', onAbort, { once: true });

      const intervalId = window.setInterval(() => {
        const elapsed = performance.now() - startWall;
        if (elapsed >= timeoutMs) {
          cleanup();
          resolve({ confirmed: false, snrDb: peakSnr, latencyMs: Math.round(elapsed) });
          return;
        }

        analyser.getFloatFrequencyData(fft);
        const f1Db = measureCarrierDb(
          fft,
          ACK_CONFIG.freqStart,
          ctx!.sampleRate,
          analyser.fftSize
        );
        const f2Db = measureCarrierDb(
          fft,
          ACK_CONFIG.freqEnd,
          ctx!.sampleRate,
          analyser.fftSize
        );
        const noiseDb = measureLocalNoiseFloorDb(
          fft,
          ACK_CONFIG.freqStart,
          ACK_CONFIG.freqEnd,
          ctx!.sampleRate,
          analyser.fftSize
        );

        const snr1 = f1Db - noiseDb;
        const snr2 = f2Db - noiseDb;
        peakSnr = Math.max(peakSnr, snr1, snr2);

        if (snr1 >= ACK_CONFIG.snrThresholdDb && f1Db > f2Db + 2) {
          sawFirstToneAt = performance.now();
        } else if (
          sawFirstToneAt !== null &&
          performance.now() - sawFirstToneAt <= 450 &&
          snr2 >= ACK_CONFIG.snrThresholdDb &&
          f2Db > f1Db + 2
        ) {
          cleanup();
          resolve({
            confirmed: true,
            snrDb: Number(Math.max(snr1, snr2).toFixed(1)),
            latencyMs: Math.round(performance.now() - startWall),
          });
        }
      }, 15);
    });
  } finally {
    if (stream) {
      stream.getTracks().forEach((t) => t.stop());
    }
    if (ctx && ctx.state !== 'closed') {
      await ctx.close().catch(() => undefined);
    }
  }
}

/**
 * Transmits a frame and waits for a two-way acoustic ACK chirp.
 * Auto-retries up to 2 times (3 total attempts) if no ACK is heard.
 */
export async function transmitWithAckHandshake(
  frame: EncodedFrame,
  options: TransmitOptions,
  onStatus?: (event: HandshakeStatusEvent) => void
): Promise<{ confirmed: boolean; attempts: number; ackSnrDb: number }> {
  const maxAttempts = ACK_CONFIG.maxRetries + 1;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (options.signal?.aborted) {
      throw new DOMException('Handshake aborted', 'AbortError');
    }

    onStatus?.({
      state: attempt === 1 ? 'TRANSMITTING' : 'RETRYING',
      attempt,
      maxAttempts,
      message:
        attempt === 1
          ? 'Transmitting FSK packet over acoustic channel...'
          : `No ACK detected — auto-retrying (attempt ${attempt}/${maxAttempts})...`,
    });

    await transmitFrameOnce(frame, options, attempt);

    onStatus?.({
      state: 'WAITING_ACK',
      attempt,
      maxAttempts,
      message: `Listening for ${ACK_CONFIG.freqStart / 1000} -> ${ACK_CONFIG.freqEnd / 1000} kHz ACK chirp...`,
    });

    try {
      const ack = await listenForAckChirp(ACK_CONFIG.listenTimeoutMs, options.signal);
      if (ack.confirmed) {
        onStatus?.({
          state: 'ACK_CONFIRMED',
          attempt,
          maxAttempts,
          ackSnrDb: ack.snrDb,
          message: `Acoustic ACK confirmed (${ack.snrDb} dB SNR, ${ack.latencyMs} ms).`,
        });
        return { confirmed: true, attempts: attempt, ackSnrDb: ack.snrDb };
      }
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        throw err;
      }
      // If microphone unavailable for ACK listen, stop retrying cleanly
      onStatus?.({
        state: 'ACK_TIMEOUT',
        attempt,
        maxAttempts,
        message: 'Microphone unavailable to listen for acoustic ACK.',
      });
      return { confirmed: false, attempts: attempt, ackSnrDb: 0 };
    }

    if (attempt < maxAttempts) {
      await sleepAbortable(350, options.signal);
    }
  }

  onStatus?.({
    state: 'ACK_TIMEOUT',
    attempt: maxAttempts,
    maxAttempts,
    message: `Delivery unconfirmed after ${maxAttempts} attempts (no ACK chirp heard).`,
  });

  return { confirmed: false, attempts: maxAttempts, ackSnrDb: 0 };
}
