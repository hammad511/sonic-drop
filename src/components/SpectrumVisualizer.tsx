import { useEffect, useRef } from 'react';
import { CARRIER_BANDS, type CarrierBandId } from '../audio/config';
import type { ReceiverTelemetry } from '../audio/receiver';

interface SpectrumVisualizerProps {
  band: CarrierBandId;
  telemetryRef: React.RefObject<ReceiverTelemetry | null>;
  active: boolean;
  title?: string;
}

/**
 * Maps normalized signal intensity [0..1] to a calibrated dark-studio Signal Orange thermal scale.
 */
function intensityToRgb(t: number): [number, number, number] {
  const v = Math.max(0, Math.min(1, t));
  if (v < 0.25) {
    const k = v / 0.25;
    return [
      Math.round(8 + k * 24),
      Math.round(9 + k * 14),
      Math.round(11 + k * 14),
    ];
  }
  if (v < 0.6) {
    const k = (v - 0.25) / 0.35;
    return [
      Math.round(32 + k * 140),
      Math.round(23 + k * 36),
      Math.round(25 - k * 18),
    ];
  }
  if (v < 0.85) {
    const k = (v - 0.6) / 0.25;
    return [
      Math.round(172 + k * 83),
      Math.round(59 + k * 34),
      Math.round(7 - k * 7),
    ];
  }
  const k = (v - 0.85) / 0.15;
  return [255, Math.round(93 + k * 145), Math.round(k * 185)];
}

export function SpectrumVisualizer({
  band,
  telemetryRef,
  active,
  title = 'FFT Frequency Spectrum & Waterfall Spectrogram',
}: SpectrumVisualizerProps) {
  const spectrumCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const waterfallCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const peakHoldRef = useRef<Float32Array | null>(null);

  useEffect(() => {
    peakHoldRef.current = null;
  }, [band]);

  useEffect(() => {
    const specCanvas = spectrumCanvasRef.current;
    const wfCanvas = waterfallCanvasRef.current;
    if (!specCanvas || !wfCanvas) return;

    const specCtx = specCanvas.getContext('2d');
    const wfCtx = wfCanvas.getContext('2d');
    if (!specCtx || !wfCtx) return;

    const width = specCanvas.width;
    const specH = specCanvas.height;
    const wfH = wfCanvas.height;

    const bandCfg = CARRIER_BANDS[band];
    const minHz = bandCfg.minDisplayHz;
    const maxHz = bandCfg.maxDisplayHz;
    const hzSpan = maxHz - minHz;
    const freqToX = (hz: number) => ((hz - minHz) / hzSpan) * width;
    const x0 = freqToX(bandCfg.freq0);
    const x1 = freqToX(bandCfg.freq1);

    // Pre-allocate reusable 2px waterfall row ImageData (zero per-frame GC churn)
    const scrollStep = 2;
    const rowImage = wfCtx.createImageData(width, scrollStep);
    const pixels = rowImage.data;

    const drawGridAndMarkers = () => {
      specCtx.fillStyle = '#08090B';
      specCtx.fillRect(0, 0, width, specH);

      specCtx.strokeStyle = '#17191E';
      specCtx.lineWidth = 1;
      for (let db = -100; db <= -20; db += 20) {
        const y = ((db - -20) / (-115 - -20)) * specH;
        specCtx.beginPath();
        specCtx.moveTo(0, y);
        specCtx.lineTo(width, y);
        specCtx.stroke();

        specCtx.fillStyle = '#525866';
        specCtx.font = '10px JetBrains Mono, monospace';
        specCtx.fillText(`${db} dB`, 6, Math.max(11, y - 3));
      }

      const stepHz = hzSpan <= 4500 ? 500 : 1000;
      const firstTick = Math.ceil(minHz / stepHz) * stepHz;
      for (let hz = firstTick; hz <= maxHz; hz += stepHz) {
        const x = freqToX(hz);
        specCtx.strokeStyle = '#17191E';
        specCtx.beginPath();
        specCtx.moveTo(x, 0);
        specCtx.lineTo(x, specH);
        specCtx.stroke();

        specCtx.fillStyle = '#7C8290';
        specCtx.font = '10px JetBrains Mono, monospace';
        specCtx.fillText(`${(hz / 1000).toFixed(1)}k`, x + 3, specH - 6);
      }

      if (bandCfg.modulation === '16fsk' && bandCfg.symbolFreqs) {
        bandCfg.symbolFreqs.forEach((hz, idx) => {
          const sx = freqToX(hz);
          specCtx.strokeStyle =
            idx % 4 === 0 ? 'rgba(255, 85, 0, 0.55)' : 'rgba(124, 130, 144, 0.25)';
          specCtx.lineWidth = 1;
          specCtx.beginPath();
          specCtx.moveTo(sx, 16);
          specCtx.lineTo(sx, specH);
          specCtx.stroke();

          specCtx.font = '600 9px JetBrains Mono, monospace';
          specCtx.fillStyle = idx % 2 === 0 ? '#FF5500' : '#7C8290';
          specCtx.fillText(idx.toString(16).toUpperCase(), sx - 3, 12);
        });
      } else {
        specCtx.fillStyle = 'rgba(243, 244, 246, 0.04)';
        specCtx.fillRect(x0 - 9, 0, 18, specH);
        specCtx.fillStyle = 'rgba(255, 85, 0, 0.08)';
        specCtx.fillRect(x1 - 9, 0, 18, specH);

        specCtx.setLineDash([4, 3]);
        specCtx.strokeStyle = '#7C8290';
        specCtx.lineWidth = 1.25;
        specCtx.beginPath();
        specCtx.moveTo(x0, 0);
        specCtx.lineTo(x0, specH);
        specCtx.stroke();

        specCtx.strokeStyle = '#FF5500';
        specCtx.lineWidth = 1.5;
        specCtx.beginPath();
        specCtx.moveTo(x1, 0);
        specCtx.lineTo(x1, specH);
        specCtx.stroke();
        specCtx.setLineDash([]);

        specCtx.font = '600 10px JetBrains Mono, monospace';
        specCtx.fillStyle = '#F3F4F6';
        specCtx.fillText(`F0 · ${(bandCfg.freq0 / 1000).toFixed(1)}k`, x0 + 5, 14);
        specCtx.fillStyle = '#FF5500';
        specCtx.fillText(`F1 · ${(bandCfg.freq1 / 1000).toFixed(1)}k`, x1 + 5, 14);
      }
    };

    if (!active) {
      drawGridAndMarkers();
      specCtx.strokeStyle = '#23262E';
      specCtx.lineWidth = 1.25;
      specCtx.beginPath();
      for (let x = 0; x <= width; x += 6) {
        const y = specH - 22 + Math.sin(x * 0.05) * 1.5;
        if (x === 0) specCtx.moveTo(x, y);
        else specCtx.lineTo(x, y);
      }
      specCtx.stroke();

      wfCtx.fillStyle = '#08090B';
      wfCtx.fillRect(0, 0, width, wfH);
      wfCtx.strokeStyle = '#17191E';
      wfCtx.beginPath();
      wfCtx.moveTo(x0, 0);
      wfCtx.lineTo(x0, wfH);
      wfCtx.moveTo(x1, 0);
      wfCtx.lineTo(x1, wfH);
      wfCtx.stroke();
      return;
    }

    // Active lightweight RAF loop throttled to ~20fps (50ms) — zero React re-renders!
    let rafId = 0;
    let lastDraw = 0;
    const grad = specCtx.createLinearGradient(0, 0, 0, specH);
    grad.addColorStop(0, 'rgba(255, 85, 0, 0.35)');
    grad.addColorStop(0.65, 'rgba(255, 85, 0, 0.08)');
    grad.addColorStop(1, 'rgba(255, 85, 0, 0.01)');

    const render = (now: number) => {
      rafId = requestAnimationFrame(render);
      if (now - lastDraw < 50) return;
      lastDraw = now;

      drawGridAndMarkers();
      const telemetry = telemetryRef.current;
      if (!telemetry || telemetry.fftData.length === 0) return;

      const { fftData, sampleRate, fftSize, noiseFloorDb } = telemetry;
      const binWidthHz = sampleRate / fftSize;
      const minBin = Math.max(0, Math.floor(minHz / binWidthHz));
      const maxBin = Math.min(fftData.length - 1, Math.ceil(maxHz / binWidthHz));

      if (!peakHoldRef.current || peakHoldRef.current.length !== fftData.length) {
        peakHoldRef.current = new Float32Array(fftData);
      } else {
        for (let i = minBin; i <= maxBin; i++) {
          const val = fftData[i];
          const prev = peakHoldRef.current[i];
          peakHoldRef.current[i] = val > prev ? val : prev - 0.65;
        }
      }

      const nfY = Math.max(
        4,
        Math.min(specH - 4, ((noiseFloorDb - -20) / (-115 - -20)) * specH)
      );
      specCtx.setLineDash([3, 4]);
      specCtx.strokeStyle = 'rgba(124, 130, 144, 0.6)';
      specCtx.lineWidth = 1;
      specCtx.beginPath();
      specCtx.moveTo(0, nfY);
      specCtx.lineTo(width, nfY);
      specCtx.stroke();
      specCtx.setLineDash([]);

      specCtx.strokeStyle = 'rgba(124, 130, 144, 0.35)';
      specCtx.lineWidth = 1;
      specCtx.beginPath();
      for (let bin = minBin; bin <= maxBin; bin++) {
        const hz = bin * binWidthHz;
        const x = freqToX(hz);
        const db = Math.max(-115, Math.min(-20, peakHoldRef.current[bin]));
        const y = ((db - -20) / (-115 - -20)) * specH;
        if (bin === minBin) specCtx.moveTo(x, y);
        else specCtx.lineTo(x, y);
      }
      specCtx.stroke();

      specCtx.beginPath();
      let started = false;
      for (let bin = minBin; bin <= maxBin; bin++) {
        const hz = bin * binWidthHz;
        const x = freqToX(hz);
        const db = Math.max(-115, Math.min(-20, fftData[bin]));
        const y = ((db - -20) / (-115 - -20)) * specH;
        if (!started) {
          specCtx.moveTo(x, y);
          started = true;
        } else {
          specCtx.lineTo(x, y);
        }
      }
      specCtx.strokeStyle = '#FF5500';
      specCtx.lineWidth = 1.8;
      specCtx.stroke();

      specCtx.lineTo(freqToX(maxBin * binWidthHz), specH);
      specCtx.lineTo(freqToX(minBin * binWidthHz), specH);
      specCtx.closePath();
      specCtx.fillStyle = grad;
      specCtx.fill();

      // Scroll Waterfall Spectrogram
      wfCtx.drawImage(
        wfCanvas,
        0,
        0,
        width,
        wfH - scrollStep,
        0,
        scrollStep,
        width,
        wfH - scrollStep
      );

      for (let x = 0; x < width; x++) {
        const hz = minHz + (x / width) * hzSpan;
        const bin = Math.min(
          fftData.length - 1,
          Math.max(0, Math.round(hz / binWidthHz))
        );
        const db = fftData[bin];
        const norm = (db - (noiseFloorDb - 6)) / 42;
        const [r, g, b] = intensityToRgb(norm);

        for (let row = 0; row < scrollStep; row++) {
          const offset = (row * width + x) * 4;
          pixels[offset] = r;
          pixels[offset + 1] = g;
          pixels[offset + 2] = b;
          pixels[offset + 3] = 255;
        }
      }
      wfCtx.putImageData(rowImage, 0, 0);

      wfCtx.fillStyle = 'rgba(243, 244, 246, 0.45)';
      wfCtx.fillRect(x0, 0, 1, 4);
      wfCtx.fillStyle = 'rgba(255, 85, 0, 0.65)';
      wfCtx.fillRect(x1, 0, 1, 4);
    };

    rafId = requestAnimationFrame(render);
    return () => cancelAnimationFrame(rafId);
  }, [active, band, telemetryRef]);

  const bandCfg = CARRIER_BANDS[band];

  return (
    <div className="hw-recessed overflow-hidden rounded-[6px]">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#23262E] bg-[#111215] px-3 py-2">
        <div className="flex items-center gap-2">
          <span
            className={`h-1.5 w-1.5 rounded-full ${
              active ? 'animate-pulse bg-[#EF4444]' : 'bg-[#525866]'
            }`}
          />
          <span className="font-mono text-[11px] font-semibold uppercase tracking-wider text-[#F3F4F6]">
            {title}
          </span>
        </div>
        <div className="flex items-center gap-3 font-mono text-[10px] text-[#7C8290]">
          {bandCfg.modulation === '16fsk' ? (
            <span className="text-[#FF5500]">16-FSK: 1.6–4.6 kHz (4 bits/sym)</span>
          ) : (
            <>
              <span>F0: {(bandCfg.freq0 / 1000).toFixed(1)} kHz</span>
              <span className="text-[#FF5500]">
                F1: {(bandCfg.freq1 / 1000).toFixed(1)} kHz
              </span>
            </>
          )}
          <span>FFT: 2048</span>
        </div>
      </div>

      {/* Live FFT Spectrum */}
      <div className="relative border-b border-[#23262E]">
        <canvas
          ref={spectrumCanvasRef}
          width={760}
          height={165}
          className="block h-[155px] w-full sm:h-[170px]"
        />
        {!active && (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
            <span className="rounded-[4px] border border-[#23262E] bg-[#0A0B0D]/90 px-3 py-1.5 font-mono text-[11px] text-[#7C8290]">
              STANDBY — Start receiver or virtual loopback bus to capture live FFT spectrum
            </span>
          </div>
        )}
      </div>

      {/* Scrolling Waterfall Spectrogram */}
      <div className="relative">
        <canvas
          ref={waterfallCanvasRef}
          width={760}
          height={110}
          className="block h-[100px] w-full sm:h-[115px]"
        />
        <span className="pointer-events-none absolute bottom-1.5 left-2 rounded-[3px] bg-[#0A0B0D]/80 px-1.5 py-0.5 font-mono text-[9px] uppercase tracking-wider text-[#7C8290]">
          Waterfall Spectrogram (Time ↓ vs Freq →)
        </span>
      </div>
    </div>
  );
}
