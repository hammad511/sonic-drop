import { useEffect, useState } from 'react';
import type { CarrierBandId, SymbolSpeedId } from './audio/config';
import { CalibrationModal } from './components/CalibrationModal';
import {
  HeaderTelemetryBar,
  type WorkspaceTab,
} from './components/HeaderTelemetryBar';
import { LoopbackLab } from './components/LoopbackLab';
import { ProtocolDocsTab } from './components/ProtocolDocsTab';
import { ReceiveConsole } from './components/ReceiveConsole';
import { TransmitConsole } from './components/TransmitConsole';

export function App() {
  const [activeTab, setActiveTab] = useState<WorkspaceTab>('transmit');
  const [band, setBand] = useState<CarrierBandId>('ultrasonic');
  const [speed, setSpeed] = useState<SymbolSpeedId>('standard');
  const [sampleRate, setSampleRate] = useState<number>(48000);
  const [isTransmitting, setIsTransmitting] = useState(false);
  const [isReceiving, setIsReceiving] = useState(false);
  const [calibrationOpen, setCalibrationOpen] = useState(false);

  // Detect default hardware AudioContext sample rate safely on mount
  useEffect(() => {
    try {
      const AudioCtx = window.AudioContext;
      if (!AudioCtx) return;
      const probe = new AudioCtx();
      if (probe.sampleRate) {
        setSampleRate(probe.sampleRate);
      }
      void probe.close().catch(() => undefined);
    } catch {
      // Keep 48000 default if autoplay policy defers creation
    }
  }, []);

  return (
    <div className="flex min-h-screen flex-col bg-[#0A0B0D] text-[#F3F4F6]">
      <HeaderTelemetryBar
        activeTab={activeTab}
        onTabChange={setActiveTab}
        band={band}
        onBandChange={setBand}
        speed={speed}
        onSpeedChange={setSpeed}
        sampleRate={sampleRate}
        isTransmitting={isTransmitting}
        isReceiving={isReceiving}
        onOpenCalibration={() => setCalibrationOpen(true)}
      />

      <main className="mx-auto flex w-full max-w-[1600px] flex-1 flex-col">
        {activeTab === 'transmit' && (
          <TransmitConsole
            band={band}
            speed={speed}
            onTransmitStateChange={setIsTransmitting}
          />
        )}
        {activeTab === 'receive' && (
          <ReceiveConsole
            band={band}
            speed={speed}
            onSampleRateDetected={setSampleRate}
            onReceiveStateChange={setIsReceiving}
          />
        )}
        {activeTab === 'loopback' && (
          <LoopbackLab
            band={band}
            speed={speed}
            onSampleRateDetected={setSampleRate}
          />
        )}
        {activeTab === 'docs' && <ProtocolDocsTab />}
      </main>

      <footer className="border-t border-[#23262E] bg-[#0A0B0D] px-4 py-2.5">
        <div className="mx-auto flex max-w-[1600px] flex-col items-center justify-between gap-1 font-mono text-[11px] text-[#7C8290] sm:flex-row">
          <span>SONICDROP · ACOUSTIC AIR-GAP MODEM &amp; PROTOCOL ANALYZER</span>
          <span>OFFLINE WEB AUDIO + WEB CRYPTO · MIT LICENSE</span>
        </div>
      </footer>

      <CalibrationModal
        open={calibrationOpen}
        onClose={() => setCalibrationOpen(false)}
        currentBand={band}
        onApplyBand={(recommended) => setBand(recommended)}
      />
    </div>
  );
}

export default App;
