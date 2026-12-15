import { useEffect, useRef, useState } from 'react';
import {
  Activity,
  CheckCircle2,
  Play,
  Sliders,
  X,
} from 'lucide-react';
import {
  CARRIER_BANDS,
  type CarrierBandId,
} from '../audio/config';
import {
  runHardwareCalibration,
  type CalibrationReport,
} from '../audio/calibrator';

interface CalibrationModalProps {
  open: boolean;
  onClose: () => void;
  currentBand: CarrierBandId;
  onApplyBand: (band: CarrierBandId) => void;
}

export function CalibrationModal({
  open,
  onClose,
  currentBand,
  onApplyBand,
}: CalibrationModalProps) {
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState(0);
  const [activeHz, setActiveHz] = useState(1500);
  const [report, setReport] = useState<CalibrationReport | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    if (!open && abortRef.current) {
      abortRef.current.abort();
      abortRef.current = null;
      setRunning(false);
    }
  }, [open]);

  if (!open) return null;

  const handleStartSweep = async () => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setRunning(true);
    setProgress(0);
    setReport(null);

    try {
      const result = await runHardwareCalibration((p, hz) => {
        setProgress(p);
        setActiveHz(hz);
      }, controller.signal);
      setReport(result);
    } catch (err) {
      if (!(err instanceof DOMException && err.name === 'AbortError')) {
        console.error(err);
      }
    } finally {
      setRunning(false);
      abortRef.current = null;
    }
  };

  const handleApply = (band: CarrierBandId) => {
    onApplyBand(band);
    onClose();
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4"
      role="dialog"
      aria-modal="true"
      aria-label="Hardware Frequency Calibration Sweep"
    >
      <div className="hw-panel relative w-full max-w-2xl overflow-hidden rounded-[6px]">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-[#23262E] px-5 py-3.5">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-[4px] border border-[#23262E] bg-[#17191E]">
              <Sliders className="h-4 w-4 text-[#FF5500]" />
            </div>
            <div>
              <h2 className="text-sm font-semibold text-[#F3F4F6]">
                Hardware Frequency Calibration Sweep
              </h2>
              <p className="font-mono text-[11px] text-[#7C8290]">
                3-second automated 1.5 kHz → 19.5 kHz speaker/mic acoustic response test
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-[4px] p-1.5 text-[#7C8290] transition-colors hover:bg-[#17191E] hover:text-[#F3F4F6]"
            aria-label="Close calibration modal"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="space-y-4 p-5">
          {/* Sweep Trigger & Progress */}
          <div className="hw-recessed flex flex-col gap-3 rounded-[6px] p-4 sm:flex-row sm:items-center sm:justify-between">
            <div className="space-y-1">
              <div className="flex items-center gap-2 font-mono text-xs text-[#F3F4F6]">
                <Activity className="h-4 w-4 text-[#FF5500]" />
                {running ? (
                  <span>
                    Sweeping probe tone:{' '}
                    <strong className="text-[#FF5500]">
                      {(activeHz / 1000).toFixed(1)} kHz
                    </strong>
                  </span>
                ) : report ? (
                  <span>
                    Sweep complete at{' '}
                    <strong className="text-[#F3F4F6]">
                      {(report.sampleRate / 1000).toFixed(1)} kHz
                    </strong>{' '}
                    sample rate
                  </span>
                ) : (
                  <span>Ready to profile speaker &amp; microphone response</span>
                )}
              </div>
              <p className="text-xs text-[#7C8290]">
                Keep speaker volume around 60–80% so the microphone can capture ultrasonic roll-off accurately.
              </p>
            </div>

            <button
              type="button"
              onClick={handleStartSweep}
              disabled={running}
              className="inline-flex shrink-0 items-center justify-center gap-2 rounded-[5px] bg-[#FF5500] px-4 py-2 font-mono text-xs font-bold text-[#0A0B0D] transition-colors hover:bg-[#FF6A1A] disabled:opacity-50"
            >
              <Play className="h-3.5 w-3.5" />
              {running ? 'Sweeping...' : report ? 'Re-Run Sweep' : 'Run 3s Sweep'}
            </button>
          </div>

          {running && (
            <div className="space-y-1.5">
              <div className="flex justify-between font-mono text-[11px] text-[#7C8290]">
                <span>1.5 kHz</span>
                <span className="text-[#FF5500]">{Math.round(progress * 100)}%</span>
                <span>19.5 kHz</span>
              </div>
              <div className="h-2 overflow-hidden rounded-[2px] border border-[#23262E] bg-[#08090B]">
                <div
                  className="h-full bg-[#FF5500] transition-all duration-150"
                  style={{ width: `${Math.max(4, progress * 100)}%` }}
                />
              </div>
            </div>
          )}

          {/* Frequency Response Chart */}
          {report && (
            <div className="space-y-4">
              <div className="hw-recessed rounded-[6px] p-4">
                <div className="mb-3 flex items-center justify-between">
                  <span className="font-mono text-[11px] font-semibold uppercase tracking-wider text-[#7C8290]">
                    Measured Acoustic SNR Across Spectrum (dB)
                  </span>
                  {report.simulatedFallback && (
                    <span className="rounded-[4px] border border-[#FF5500]/40 bg-[#FF5500]/10 px-2 py-0.5 font-mono text-[10px] text-[#FF5500]">
                      Modeled Fallback (Mic Denied)
                    </span>
                  )}
                </div>

                <div className="grid h-40 grid-cols-11 items-end gap-1.5 pt-4">
                  {report.points.map((pt) => {
                    const heightPct = Math.min(100, Math.max(8, (pt.snrDb / 35) * 100));
                    const isUltrasonic = pt.freqHz >= 17000;
                    const barColor = isUltrasonic ? 'bg-[#FF5500]' : 'bg-[#7C8290]';

                    return (
                      <div
                        key={pt.freqHz}
                        className="flex h-full flex-col items-center justify-end gap-1"
                      >
                        <span className="font-mono text-[9px] text-[#7C8290]">
                          {pt.snrDb.toFixed(0)}
                        </span>
                        <div className="relative flex h-28 w-full items-end rounded-[2px] border border-[#23262E] bg-[#111215] p-0.5">
                          <div
                            className={`w-full rounded-[1px] transition-all duration-300 ${barColor}`}
                            style={{ height: `${heightPct}%`, opacity: 0.9 }}
                            title={`${pt.freqHz} Hz: ${pt.snrDb} dB SNR (${pt.signalDb} dBFS)`}
                          />
                        </div>
                        <span className="font-mono text-[9px] text-[#7C8290]">
                          {pt.label}
                        </span>
                      </div>
                    );
                  })}
                </div>
              </div>

              {/* Band Scorecard */}
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                {(
                  ['fast-16fsk', 'audible', 'near-ultrasonic', 'ultrasonic'] as const
                ).map((bandId) => {
                  const cfg = CARRIER_BANDS[bandId];
                  const score = report.bandScores[bandId];
                  const isRec = report.recommendedBand === bandId;
                  return (
                    <button
                      key={bandId}
                      type="button"
                      onClick={() => handleApply(bandId)}
                      className={`flex flex-col gap-1 rounded-[5px] border p-3 text-left transition-colors ${
                        isRec
                          ? 'border-[#FF5500] bg-[#FF5500]/10'
                          : 'border-[#23262E] bg-[#17191E] hover:border-[#363B47]'
                      }`}
                    >
                      <div className="flex items-center justify-between">
                        <span className="text-xs font-semibold text-[#F3F4F6]">
                          {cfg.name.split(' ')[0]}
                        </span>
                        {isRec && (
                          <span className="rounded-[3px] bg-[#FF5500] px-1.5 py-0.5 font-mono text-[9px] font-bold text-[#0A0B0D]">
                            OPTIMAL
                          </span>
                        )}
                      </div>
                      <span className="font-mono text-[11px] text-[#7C8290]">
                        {cfg.shortName}
                      </span>
                      <div className="mt-1 flex items-baseline justify-between">
                        <span className="font-mono text-base font-bold text-[#F3F4F6]">
                          {score.toFixed(1)}{' '}
                          <span className="text-[11px] font-normal text-[#7C8290]">
                            dB SNR
                          </span>
                        </span>
                        {currentBand === bandId && (
                          <span className="font-mono text-[10px] text-[#FF5500]">
                            Active
                          </span>
                        )}
                      </div>
                    </button>
                  );
                })}
              </div>

              {/* Recommendation Banner */}
              <div className="flex flex-col gap-3 rounded-[5px] border border-[#23262E] bg-[#17191E] p-3.5 sm:flex-row sm:items-center sm:justify-between">
                <div className="flex items-start gap-2.5">
                  <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-[#10B981]" />
                  <p className="text-xs leading-relaxed text-[#F3F4F6]">
                    {report.summary}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => handleApply(report.recommendedBand)}
                  className="shrink-0 rounded-[4px] bg-[#FF5500] px-3.5 py-1.5 font-mono text-xs font-bold text-[#0A0B0D] transition-colors hover:bg-[#FF6A1A]"
                >
                  Apply {CARRIER_BANDS[report.recommendedBand].name.split(' ')[0]}
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
