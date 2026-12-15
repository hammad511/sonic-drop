import {
  CARRIER_BANDS,
  PROTOCOL_CONSTANTS,
  type CarrierBandId,
} from './config';
import { measureCarrierDb, measureLocalNoiseFloorDb } from './receiver';

export interface CalibrationPoint {
  freqHz: number;
  label: string;
  signalDb: number;
  noiseFloorDb: number;
  snrDb: number;
}

export interface CalibrationReport {
  timestamp: number;
  sampleRate: number;
  points: CalibrationPoint[];
  bandScores: Record<CarrierBandId, number>;
  recommendedBand: CarrierBandId;
  summary: string;
  simulatedFallback: boolean;
}

const SWEEP_FREQUENCIES_HZ: readonly number[] = [
  1500, 1800, 2400, 4800, 8000, 11500, 14500, 15500, 17600, 18600, 19500,
];

/**
 * Runs a ~3-second automated acoustic frequency sweep from 1.5 kHz to 19.5 kHz,
 * measures speaker->microphone frequency response via AnalyserNode, and recommends
 * the optimal carrier band for the current device hardware.
 */
export async function runHardwareCalibration(
  onProgress?: (progress: number, currentHz: number) => void,
  signal?: AbortSignal
): Promise<CalibrationReport> {
  let stream: MediaStream | null = null;
  let audioCtx: AudioContext | null = null;

  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
      },
      video: false,
    });

    audioCtx = new AudioContext();
    if (audioCtx.state === 'suspended') {
      await audioCtx.resume();
    }

    const micSource = audioCtx.createMediaStreamSource(stream);
    const analyser = audioCtx.createAnalyser();
    analyser.fftSize = PROTOCOL_CONSTANTS.FFT_SIZE;
    analyser.smoothingTimeConstant = 0.15;
    micSource.connect(analyser);
    const silentSink = audioCtx.createGain();
    silentSink.gain.setValueAtTime(0, audioCtx.currentTime);
    analyser.connect(silentSink);
    silentSink.connect(audioCtx.destination);

    const fft = new Float32Array(analyser.frequencyBinCount);
    const points: CalibrationPoint[] = [];
    const stepMs = 260; // 11 * 260ms ≈ 2.86s total sweep

    for (let i = 0; i < SWEEP_FREQUENCIES_HZ.length; i++) {
      if (signal?.aborted) {
        throw new DOMException('Calibration aborted', 'AbortError');
      }

      const freqHz = SWEEP_FREQUENCIES_HZ[i];
      onProgress?.(i / SWEEP_FREQUENCIES_HZ.length, freqHz);

      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freqHz, audioCtx.currentTime);
      osc.connect(gain);
      gain.connect(audioCtx.destination);

      const t0 = audioCtx.currentTime + 0.01;
      const durSec = (stepMs - 20) / 1000;
      const ramp = PROTOCOL_CONSTANTS.RAMP_TIME_SEC;

      gain.gain.setValueAtTime(0.0001, audioCtx.currentTime);
      gain.gain.setValueAtTime(0.0001, t0);
      gain.gain.linearRampToValueAtTime(0.55, t0 + ramp);
      gain.gain.setValueAtTime(0.55, t0 + durSec - ramp);
      gain.gain.linearRampToValueAtTime(0.0001, t0 + durSec);

      osc.start(t0);
      osc.stop(t0 + durSec + 0.01);

      // Wait until steady-state center of tone, then sample 4 frames and take peak SNR
      await delay(Math.round(stepMs * 0.45));
      let bestSignal = -140;
      let bestNoise = -100;
      let bestSnr = 0;

      for (let sample = 0; sample < 4; sample++) {
        analyser.getFloatFrequencyData(fft);
        const sigDb = measureCarrierDb(fft, freqHz, audioCtx.sampleRate, analyser.fftSize);
        const noiseDb = measureLocalNoiseFloorDb(
          fft,
          freqHz,
          freqHz + 600,
          audioCtx.sampleRate,
          analyser.fftSize
        );
        const snr = Math.max(0, sigDb - noiseDb);
        if (snr >= bestSnr) {
          bestSnr = snr;
          bestSignal = sigDb;
          bestNoise = noiseDb;
        }
        await delay(25);
      }

      await delay(Math.max(10, Math.round(stepMs * 0.25)));
      try {
        osc.disconnect();
        gain.disconnect();
      } catch {
        // ignore
      }

      points.push({
        freqHz,
        label: freqHz >= 1000 ? `${(freqHz / 1000).toFixed(1)}k` : `${freqHz}`,
        signalDb: Number(bestSignal.toFixed(1)),
        noiseFloorDb: Number(bestNoise.toFixed(1)),
        snrDb: Number(bestSnr.toFixed(1)),
      });
    }

    onProgress?.(1, SWEEP_FREQUENCIES_HZ[SWEEP_FREQUENCIES_HZ.length - 1]);
    return buildCalibrationReport(points, audioCtx.sampleRate, false);
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      throw err;
    }
    // Graceful hardware-unavailable fallback (e.g. headless browser or denied mic)
    const fallbackPoints = SWEEP_FREQUENCIES_HZ.map((freqHz) => {
      const rolloff = freqHz > 16500 ? (freqHz - 16500) * 0.004 : 0;
      const snrDb = Number(Math.max(6, 26 - rolloff).toFixed(1));
      return {
        freqHz,
        label: `${(freqHz / 1000).toFixed(1)}k`,
        signalDb: Number((-55 - rolloff).toFixed(1)),
        noiseFloorDb: -82,
        snrDb,
      };
    });
    onProgress?.(1, SWEEP_FREQUENCIES_HZ[SWEEP_FREQUENCIES_HZ.length - 1]);
    return buildCalibrationReport(fallbackPoints, 48000, true);
  } finally {
    if (stream) {
      stream.getTracks().forEach((t) => t.stop());
    }
    if (audioCtx && audioCtx.state !== 'closed') {
      await audioCtx.close().catch(() => undefined);
    }
  }
}

function findSnrAt(points: readonly CalibrationPoint[], targetHz: number): number {
  let closest = points[0];
  let bestDiff = Infinity;
  for (const p of points) {
    const diff = Math.abs(p.freqHz - targetHz);
    if (diff < bestDiff) {
      bestDiff = diff;
      closest = p;
    }
  }
  return closest?.snrDb ?? 0;
}

function buildCalibrationReport(
  points: CalibrationPoint[],
  sampleRate: number,
  simulatedFallback: boolean
): CalibrationReport {
  const ultrasonicScore = Number(
    (
      Math.min(
        findSnrAt(points, CARRIER_BANDS.ultrasonic.freq0),
        findSnrAt(points, CARRIER_BANDS.ultrasonic.freq1)
      )
    ).toFixed(1)
  );
  const nearUltrasonicScore = Number(
    (
      Math.min(
        findSnrAt(points, CARRIER_BANDS['near-ultrasonic'].freq0),
        findSnrAt(points, CARRIER_BANDS['near-ultrasonic'].freq1)
      )
    ).toFixed(1)
  );
  const audibleScore = Number(
    (
      Math.min(
        findSnrAt(points, CARRIER_BANDS.audible.freq0),
        findSnrAt(points, CARRIER_BANDS.audible.freq1)
      )
    ).toFixed(1)
  );

  const fast16Score = Number(
    Math.min(
      findSnrAt(points, 1800),
      findSnrAt(points, 2400),
      findSnrAt(points, 4800)
    ).toFixed(1)
  );

  let recommendedBand: CarrierBandId = 'audible';
  let summary = '';

  if (sampleRate >= 44100 && ultrasonicScore >= 12) {
    recommendedBand = 'ultrasonic';
    summary = `Strong ultrasonic response (${ultrasonicScore} dB min SNR at 17.6–18.6 kHz). Ultrasonic Stealth is optimal for silent room transfers, or use Fast 16-FSK (${fast16Score} dB) for 4× speed.`;
  } else if (nearUltrasonicScore >= 10) {
    recommendedBand = 'near-ultrasonic';
    summary = `High-frequency roll-off detected above 17 kHz; Near-Ultrasonic Balanced (${nearUltrasonicScore} dB SNR) or Fast 16-FSK (${fast16Score} dB SNR) are recommended.`;
  } else if (fast16Score >= 15) {
    recommendedBand = 'fast-16fsk';
    summary = `Hardware attenuates ultrasonic bands (${ultrasonicScore} dB), but 1.6–4.8 kHz is crystal clear (${fast16Score} dB SNR). Fast 16-FSK (4× speed, up to 72 bps) is optimal!`;
  } else {
    recommendedBand = 'audible';
    summary = `Hardware attenuates ultrasonic bands (${ultrasonicScore} dB). Audible Robust (${audibleScore} dB SNR at 1.8–2.4 kHz) is recommended for guaranteed decoding.`;
  }

  if (simulatedFallback) {
    summary = `Microphone access unavailable — displaying modeled 48 kHz laptop response. Grant mic permissions for live hardware calibration.`;
  }

  return {
    timestamp: Date.now(),
    sampleRate,
    points,
    bandScores: {
      'fast-16fsk': fast16Score,
      ultrasonic: ultrasonicScore,
      'near-ultrasonic': nearUltrasonicScore,
      audible: audibleScore,
    },
    recommendedBand,
    summary,
    simulatedFallback,
  };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}
