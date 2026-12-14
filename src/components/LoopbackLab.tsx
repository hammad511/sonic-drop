import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  FlaskConical,
  Play,
  ShieldAlert,
  ShieldCheck,
  Square,
  Volume2,
  VolumeX,
  Zap,
} from 'lucide-react';
import {
  CARRIER_BANDS,
  type CarrierBandId,
  type SymbolSpeedId,
} from '../audio/config';
import {
  AcousticLoopbackLab,
  runFecStressSimulation,
  type NoiseColor,
  type SyntheticStressTestResult,
} from '../audio/loopback';
import { encodeFrame, formatHex } from '../audio/protocol';
import type {
  ReceivedPacketEvent,
  ReceiverTelemetry,
} from '../audio/receiver';
import type { TransmitProgress } from '../audio/transmitter';
import type { PacketHistoryRecord } from '../utils/payloadParser';
import { SmartPayloadCard } from './SmartPayloadCard';
import { SpectrumVisualizer } from './SpectrumVisualizer';

interface LoopbackLabProps {
  band: CarrierBandId;
  speed: SymbolSpeedId;
  onSampleRateDetected: (rate: number) => void;
}

export function LoopbackLab({
  band,
  speed,
  onSampleRateDetected,
}: LoopbackLabProps) {
  const [busActive, setBusActive] = useState(false);
  const [transmitting, setTransmitting] = useState(false);
  const [testPayload, setTestPayload] = useState(
    'WIFI:S:AirGapLab_5G;T:WPA;P:HammingFEC2026!;;'
  );
  const [noiseColor, setNoiseColor] = useState<NoiseColor>('pink');
  const [noiseLevel, setNoiseLevel] = useState(0.22);
  const [monitorSpeakers, setMonitorSpeakers] = useState(false);

  const [telemetry, setTelemetry] = useState<ReceiverTelemetry | null>(null);
  const [txProgress, setTxProgress] = useState<TransmitProgress | null>(null);
  const [loopbackHistory, setLoopbackHistory] = useState<PacketHistoryRecord[]>(
    []
  );
  const [stressResult, setStressResult] = useState<{
    mode: 'single-bit-scattered' | 'double-bit-burst';
    result: SyntheticStressTestResult;
  } | null>(null);

  const labRef = useRef<AcousticLoopbackLab | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const encodedPreview = useMemo(() => {
    try {
      const bytes = new TextEncoder().encode(testPayload);
      if (bytes.length === 0) return null;
      return encodeFrame(bytes, { enableCompression: true });
    } catch {
      return null;
    }
  }, [testPayload]);

  useEffect(() => {
    labRef.current?.updateChannel({
      band,
      speed,
      noiseColor,
      noiseLevel,
      monitorSpeakers,
    });
  }, [band, speed, noiseColor, noiseLevel, monitorSpeakers]);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      labRef.current?.stop();
    };
  }, []);

  const handlePacket = (event: ReceivedPacketEvent) => {
    const { result } = event;
    const text = result.valid
      ? new TextDecoder().decode(result.payloadBytes)
      : null;
    const record: PacketHistoryRecord = {
      id: event.id,
      timestamp: event.timestamp,
      band: event.band,
      speed: event.speed,
      snrDb: event.snrDb,
      latencyMs: event.latencyMs,
      valid: result.valid,
      crcValid: result.crcValid,
      repairedBits: result.repairedBits,
      encrypted: result.flags.encrypted,
      compressed: result.flags.compressed,
      ackRequested: result.flags.ackRequest,
      ackSent: false,
      payloadKind: result.flags.payloadKind,
      decryptedText: text,
      rawPayloadBytes: result.payloadBytes,
      rawFrameHex: formatHex(result.rawWireBytes),
      error: result.error,
    };
    setLoopbackHistory((prev) => [record, ...prev.slice(0, 14)]);
  };

  const handleToggleBus = async () => {
    if (busActive) {
      abortRef.current?.abort();
      labRef.current?.stop();
      labRef.current = null;
      setBusActive(false);
      setTransmitting(false);
      setTelemetry(null);
      return;
    }

    const lab = new AcousticLoopbackLab();
    const { sampleRate } = await lab.start(
      {
        band,
        speed,
        noiseColor,
        noiseLevel,
        monitorSpeakers,
      },
      {
        onTelemetry: (t) => setTelemetry(t),
        onPacket: handlePacket,
      }
    );
    labRef.current = lab;
    setBusActive(true);
    onSampleRateDetected(sampleRate);
  };

  const handleTransmitLoopback = async () => {
    if (!encodedPreview) return;

    if (!busActive) {
      await handleToggleBus();
    }

    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setTransmitting(true);
    setTxProgress(null);

    try {
      await labRef.current?.transmitThroughBus(
        encodedPreview,
        band,
        speed,
        controller.signal,
        (p) => setTxProgress(p)
      );
    } catch (err) {
      if (!(err instanceof DOMException && err.name === 'AbortError')) {
        console.error(err);
      }
    } finally {
      setTransmitting(false);
      abortRef.current = null;
    }
  };

  const handleRunStress = (mode: 'single-bit-scattered' | 'double-bit-burst') => {
    if (!encodedPreview) return;
    const res = runFecStressSimulation(encodedPreview, mode);
    setStressResult({ mode, result: res });
  };

  const bandCfg = CARRIER_BANDS[band];

  return (
    <div className="flex flex-1 flex-col border-b border-[#23262E]">
      {/* Top Split Controls */}
      <div className="grid grid-cols-1 border-b border-[#23262E] lg:grid-cols-12">
        {/* Left: Virtual Bus & Noise Controls */}
        <div className="space-y-4 border-b border-[#23262E] bg-[#111215] p-4 sm:p-5 lg:col-span-7 lg:border-r lg:border-b-0">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2.5">
              <div className="flex h-8 w-8 items-center justify-center rounded-[5px] border border-[#23262E] bg-[#17191E] text-[#FF5500]">
                <FlaskConical className="h-4 w-4" />
              </div>
              <div>
                <h2 className="text-xs font-semibold uppercase tracking-wider text-[#F3F4F6]">
                  Single-Device Acoustic Loopback Lab
                </h2>
                <p className="font-mono text-[11px] text-[#7C8290]">
                  Real Web Audio FSK + live ambient noise injection into the DSP receiver
                </p>
              </div>
            </div>

            <button
              type="button"
              onClick={handleToggleBus}
              className={`inline-flex items-center gap-1.5 rounded-[5px] border px-3 py-1.5 font-mono text-xs font-semibold transition-colors ${
                busActive
                  ? 'border-[#EF4444] bg-[#EF4444]/15 text-[#EF4444] hover:bg-[#EF4444]/25'
                  : 'border-[#23262E] bg-[#17191E] text-[#F3F4F6] hover:border-[#363B47]'
              }`}
            >
              {busActive ? (
                <>
                  <Square className="h-3.5 w-3.5 fill-current" />
                  Stop Virtual Bus
                </>
              ) : (
                <>
                  <Activity className="h-3.5 w-3.5 text-[#FF5500]" />
                  Power On Bus
                </>
              )}
            </button>
          </div>

          <div>
            <label className="mb-1 block font-mono text-[10px] uppercase tracking-wider text-[#7C8290]">
              Loopback Test Payload
            </label>
            <input
              type="text"
              value={testPayload}
              onChange={(e) => setTestPayload(e.target.value)}
              className="w-full rounded-[5px] border border-[#23262E] bg-[#08090B] px-3 py-2 font-mono text-xs text-[#F3F4F6] focus:border-[#FF5500] focus:outline-none"
            />
          </div>

          <div className="hw-recessed space-y-3 rounded-[6px] p-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-mono text-[11px] font-semibold uppercase tracking-wider text-[#F3F4F6]">
                Ambient Room Noise Injection
              </span>
              <div className="flex items-center rounded-[4px] border border-[#23262E] bg-[#111215] p-0.5 font-mono text-[11px]">
                {(['pink', 'white'] as const).map((color) => (
                  <button
                    key={color}
                    type="button"
                    onClick={() => setNoiseColor(color)}
                    className={`rounded-[3px] px-2.5 py-0.5 capitalize transition-colors ${
                      noiseColor === color
                        ? 'bg-[#FF5500] text-[#0A0B0D] font-semibold'
                        : 'text-[#7C8290] hover:text-[#F3F4F6]'
                    }`}
                  >
                    {color} Noise
                  </button>
                ))}
              </div>
            </div>

            <div className="flex items-center gap-3">
              <input
                type="range"
                min={0}
                max={1}
                step={0.02}
                value={noiseLevel}
                onChange={(e) => setNoiseLevel(Number(e.target.value))}
                className="hw-slider w-full"
                aria-label="Simulated room noise injection intensity"
              />
              <span className="w-12 text-right font-mono text-xs font-bold text-[#FF5500]">
                {Math.round(noiseLevel * 100)}%
              </span>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 font-mono text-[10px] text-[#7C8290]">
              <span>0% Clean Studio</span>
              <span>30% Office Chatter</span>
              <span>70%+ Heavy Interference</span>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3">
            <button
              type="button"
              onClick={() => setMonitorSpeakers((m) => !m)}
              className={`inline-flex items-center gap-1.5 rounded-[5px] border px-3 py-2 font-mono text-xs transition-colors ${
                monitorSpeakers
                  ? 'border-[#FF5500] bg-[#FF5500]/10 text-[#F3F4F6]'
                  : 'border-[#23262E] bg-[#17191E] text-[#7C8290] hover:text-[#F3F4F6]'
              }`}
            >
              {monitorSpeakers ? (
                <Volume2 className="h-3.5 w-3.5 text-[#FF5500]" />
              ) : (
                <VolumeX className="h-3.5 w-3.5" />
              )}
              Speaker Monitor: {monitorSpeakers ? 'ON' : 'MUTED'}
            </button>

            <button
              type="button"
              onClick={handleTransmitLoopback}
              disabled={!encodedPreview || transmitting}
              className="inline-flex items-center gap-2 rounded-[5px] bg-[#FF5500] px-4 py-2 font-mono text-xs font-bold text-[#0A0B0D] transition-colors hover:bg-[#FF6A1A] disabled:opacity-40"
            >
              <Play className="h-3.5 w-3.5 fill-current" />
              {transmitting
                ? `BEAMING (${Math.round((txProgress?.progress ?? 0) * 100)}%)...`
                : `TRANSMIT THROUGH NOISY BUS (${bandCfg.shortName})`}
            </button>
          </div>
        </div>

        {/* Right: Deterministic Hamming FEC & CRC-8 Fault Bench */}
        <div className="flex flex-col justify-between space-y-4 bg-[#0A0B0D] p-4 sm:p-5 lg:col-span-5">
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              <Zap className="h-4 w-4 text-[#FF5500]" />
              <h3 className="text-xs font-semibold uppercase tracking-wider text-[#F3F4F6]">
                Hamming(7,4) FEC &amp; CRC-8 Fault Bench
              </h3>
            </div>
            <p className="text-xs text-[#7C8290]">
              Inject deterministic acoustic bit-flips directly into the encoded frame to verify single-bit FEC repair vs. multi-bit CRC-8 rejection.
            </p>
          </div>

          <div className="grid grid-cols-1 gap-2">
            <button
              type="button"
              disabled={!encodedPreview}
              onClick={() => handleRunStress('single-bit-scattered')}
              className="flex items-center justify-between rounded-[6px] border border-[#23262E] bg-[#111215] px-3.5 py-2.5 text-left transition-colors hover:border-[#10B981]/60 disabled:opacity-40"
            >
              <div>
                <div className="font-mono text-xs font-semibold text-[#F3F4F6]">
                  Inject 4 Scattered Single-Bit Flips
                </div>
                <div className="mt-0.5 text-[11px] text-[#7C8290]">
                  Tests Hamming(7,4) automatic syndrome repair
                </div>
              </div>
              <ShieldCheck className="h-4 w-4 shrink-0 text-[#10B981]" />
            </button>

            <button
              type="button"
              disabled={!encodedPreview}
              onClick={() => handleRunStress('double-bit-burst')}
              className="flex items-center justify-between rounded-[6px] border border-[#23262E] bg-[#111215] px-3.5 py-2.5 text-left transition-colors hover:border-[#EF4444]/60 disabled:opacity-40"
            >
              <div>
                <div className="font-mono text-xs font-semibold text-[#F3F4F6]">
                  Inject Double-Bit Burst in One Nibble
                </div>
                <div className="mt-0.5 text-[11px] text-[#7C8290]">
                  Exceeds Hamming repair — tests CRC-8 rejection
                </div>
              </div>
              <ShieldAlert className="h-4 w-4 shrink-0 text-[#EF4444]" />
            </button>
          </div>

          {stressResult ? (
            <div
              className={`rounded-[6px] border p-3 font-mono text-xs ${
                stressResult.result.decoded.valid
                  ? 'border-[#10B981]/50 bg-[#10B981]/10'
                  : 'border-[#EF4444]/50 bg-[#EF4444]/10'
              }`}
            >
              <div className="flex items-center justify-between">
                <span
                  className={`font-bold ${
                    stressResult.result.decoded.valid
                      ? 'text-[#10B981]'
                      : 'text-[#EF4444]'
                  }`}
                >
                  {stressResult.result.decoded.valid
                    ? 'PASS: 100% RECOVERED BY HAMMING FEC'
                    : 'PASS: CORRUPTION CAUGHT BY CRC-8'}
                </span>
                <span className="text-[10px] text-[#7C8290]">
                  FLIPS: {stressResult.result.injectedBitFlips.length} BITS
                </span>
              </div>

              <div className="mt-2 space-y-1 text-[11px] text-[#F3F4F6]">
                <div>
                  Flipped Bit Indices:{' '}
                  <span className="text-[#FF5500]">
                    [{stressResult.result.injectedBitFlips.join(', ')}]
                  </span>
                </div>
                <div>
                  Hamming Repaired Bits:{' '}
                  <span className="text-[#10B981]">
                    {stressResult.result.decoded.repairedBits}
                  </span>{' '}
                  · CRC-8:{' '}
                  <span
                    className={
                      stressResult.result.decoded.crcValid
                        ? 'text-[#10B981]'
                        : 'text-[#EF4444]'
                    }
                  >
                    {stressResult.result.decoded.crcValid ? 'MATCH' : 'MISMATCH'}
                  </span>
                </div>
                {stressResult.result.recoveredText ? (
                  <div className="mt-1.5 rounded-[4px] border border-[#23262E] bg-[#08090B] p-2 text-[#F3F4F6] break-all">
                    Recovered: {stressResult.result.recoveredText}
                  </div>
                ) : (
                  <div className="mt-1.5 rounded-[4px] border border-[#23262E] bg-[#08090B] p-2 text-[#EF4444]">
                    {stressResult.result.decoded.error}
                  </div>
                )}
              </div>
            </div>
          ) : (
            <div className="hw-recessed rounded-[6px] p-3 font-mono text-[11px] text-[#7C8290]">
              Run either fault-injection test above to verify Hamming(7,4) repair and CRC-8 detection.
            </div>
          )}
        </div>
      </div>

      {/* Live Loopback Spectrum */}
      <div className="border-b border-[#23262E] bg-[#0A0B0D] p-4">
        <SpectrumVisualizer
          band={band}
          telemetry={telemetry}
          active={busActive}
          title={`Loopback Virtual Acoustic Bus (${noiseColor.toUpperCase()} NOISE ${Math.round(noiseLevel * 100)}% · STATE: ${telemetry?.state ?? 'OFFLINE'} · SNR: ${(telemetry?.snrDb ?? 0).toFixed(1)} dB)`}
        />
      </div>

      {/* Decoded Loopback Results */}
      <div className="flex-1 bg-[#111215] p-4 sm:p-5">
        <div className="mb-3 flex items-center justify-between">
          <h3 className="text-xs font-semibold uppercase tracking-wider text-[#F3F4F6]">
            Loopback Decoded Packets ({loopbackHistory.length})
          </h3>
          {loopbackHistory.length > 0 && (
            <button
              type="button"
              onClick={() => setLoopbackHistory([])}
              className="font-mono text-xs text-[#7C8290] hover:text-[#EF4444]"
            >
              Clear Log
            </button>
          )}
        </div>
        {loopbackHistory.length === 0 ? (
          <div className="hw-recessed rounded-[6px] p-6 text-center font-mono text-xs text-[#7C8290]">
            Click &ldquo;Transmit Through Noisy Bus&rdquo; to modulate your payload through Web Audio + simulated room noise and watch the real DSP receiver decode it live.
          </div>
        ) : (
          <div className="space-y-3">
            {loopbackHistory.map((rec) => (
              <SmartPayloadCard
                key={rec.id}
                record={rec}
                onUnlockPacket={(id, text) =>
                  setLoopbackHistory((prev) =>
                    prev.map((r) => (r.id === id ? { ...r, decryptedText: text } : r))
                  )
                }
              />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
