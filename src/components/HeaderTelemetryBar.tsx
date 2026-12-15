import { Sliders, Waves } from 'lucide-react';
import {
  CARRIER_BANDS,
  SYMBOL_SPEEDS,
  type CarrierBandId,
  type SymbolSpeedId,
} from '../audio/config';

export type WorkspaceTab = 'transmit' | 'receive' | 'loopback' | 'docs';

interface HeaderTelemetryBarProps {
  activeTab: WorkspaceTab;
  onTabChange: (tab: WorkspaceTab) => void;
  band: CarrierBandId;
  onBandChange: (band: CarrierBandId) => void;
  speed: SymbolSpeedId;
  onSpeedChange: (speed: SymbolSpeedId) => void;
  sampleRate: number;
  isTransmitting: boolean;
  isReceiving: boolean;
  onOpenCalibration: () => void;
}

const TABS: readonly { id: WorkspaceTab; label: string }[] = [
  { id: 'transmit', label: 'Transmit' },
  { id: 'receive', label: 'Receive' },
  { id: 'loopback', label: 'Noise Lab' },
  { id: 'docs', label: 'Protocol' },
];

const BAND_LABELS: Record<CarrierBandId, string> = {
  'fast-16fsk': 'Fast 16-FSK (4×)',
  audible: '2.1kHz Audible',
  'near-ultrasonic': '15kHz Balanced',
  ultrasonic: '18kHz Stealth',
};

export function HeaderTelemetryBar({
  activeTab,
  onTabChange,
  band,
  onBandChange,
  speed,
  onSpeedChange,
  sampleRate,
  isTransmitting,
  isReceiving,
  onOpenCalibration,
}: HeaderTelemetryBarProps) {
  const sampleRateKhz = (sampleRate / 1000).toFixed(1);

  return (
    <header className="sticky top-0 z-30 border-b border-[#23262E] bg-[#0A0B0D]">
      <div className="mx-auto flex min-h-14 max-w-[1600px] flex-wrap items-center justify-between gap-2 px-3 py-2 lg:h-14 lg:flex-nowrap lg:px-4 lg:py-0">
        {/* Left: Wordmark + Workspace Tabs */}
        <div className="flex flex-wrap items-center gap-3 lg:gap-4">
          <div className="flex items-center gap-2">
            <div className="flex h-7 w-7 items-center justify-center rounded-[4px] border border-[#23262E] bg-[#17191E]">
              <Waves className="h-4 w-4 text-[#FF5500]" />
            </div>
            <div className="flex items-baseline gap-1.5">
              <span className="text-sm font-bold tracking-tight text-[#F3F4F6]">
                SONICDROP
              </span>
              <span className="font-mono text-[10px] font-medium text-[#7C8290]">
                v2.0.0
              </span>
            </div>
          </div>

          <div className="hidden h-5 w-px bg-[#23262E] sm:block" />

          <nav
            className="flex items-center rounded-[6px] border border-[#23262E] bg-[#111215] p-0.5"
            aria-label="SonicDrop workspace modes"
          >
            {TABS.map(({ id, label }) => {
              const active = activeTab === id;
              return (
                <button
                  key={id}
                  type="button"
                  onClick={() => onTabChange(id)}
                  className={`rounded-[4px] px-2.5 py-1 text-xs font-medium transition-colors ${
                    active
                      ? 'bg-[#17191E] text-[#F3F4F6] ring-1 ring-[#363B47]'
                      : 'text-[#7C8290] hover:text-[#F3F4F6]'
                  }`}
                >
                  {label}
                </button>
              );
            })}
          </nav>
        </div>

        {/* Right: Hardware Controls & Status */}
        <div className="flex flex-wrap items-center gap-2">
          {/* Carrier Band Selector */}
          <label className="sr-only" htmlFor="carrier-band-select">
            Carrier Band
          </label>
          <select
            id="carrier-band-select"
            value={band}
            onChange={(e) => onBandChange(e.target.value as CarrierBandId)}
            className="h-7 rounded-[5px] border border-[#23262E] bg-[#17191E] px-2 font-mono text-[11px] font-medium text-[#F3F4F6] focus:border-[#FF5500] focus:outline-none"
            aria-label="Carrier frequency band"
          >
            {(
              ['fast-16fsk', 'audible', 'near-ultrasonic', 'ultrasonic'] as const
            ).map((id) => (
              <option key={id} value={id}>
                {BAND_LABELS[id]}
              </option>
            ))}
          </select>

          {/* Baud Rate Segmented Pill */}
          <div
            className="flex h-7 items-center rounded-[5px] border border-[#23262E] bg-[#111215] p-0.5"
            role="radiogroup"
            aria-label="Symbol baud rate"
          >
            {(['robust', 'standard', 'turbo'] as const).map((speedId) => {
              const active = speed === speedId;
              const effectiveBps =
                SYMBOL_SPEEDS[speedId].bps * CARRIER_BANDS[band].bitsPerSymbol;
              return (
                <button
                  key={speedId}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  onClick={() => onSpeedChange(speedId)}
                  className={`rounded-[3px] px-2 py-0.5 font-mono text-[11px] font-medium transition-colors ${
                    active
                      ? 'bg-[#FF5500] text-[#0A0B0D] font-semibold'
                      : 'text-[#7C8290] hover:text-[#F3F4F6]'
                  }`}
                >
                  {effectiveBps} bps
                </button>
              );
            })}
          </div>

          {/* Calibrate Button */}
          <button
            type="button"
            onClick={onOpenCalibration}
            className="inline-flex h-7 items-center gap-1.5 rounded-[5px] border border-[#23262E] bg-[#17191E] px-2.5 font-mono text-[11px] font-medium text-[#F3F4F6] transition-colors hover:border-[#363B47] hover:bg-[#1E2028]"
          >
            <Sliders className="h-3 w-3 text-[#FF5500]" />
            <span>Calibrate</span>
          </button>

          {/* Subtle Hardware Status */}
          <div className="hidden items-center gap-2 border-l border-[#23262E] pl-2.5 font-mono text-[11px] text-[#7C8290] xl:flex">
            <span
              className={`h-1.5 w-1.5 rounded-full ${
                isTransmitting
                  ? 'animate-pulse bg-[#FF5500]'
                  : isReceiving
                    ? 'animate-pulse bg-[#EF4444]'
                    : 'bg-[#10B981]'
              }`}
            />
            <span>
              {sampleRateKhz} kHz •{' '}
              {isTransmitting
                ? 'TX ACTIVE'
                : isReceiving
                  ? 'RX LISTENING'
                  : 'AIR-GAP READY'}
            </span>
          </div>
        </div>
      </div>
    </header>
  );
}
