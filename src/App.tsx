import { useCallback, useEffect, useRef, useState } from 'react';
import type { CarrierBandId, SymbolSpeedId } from './audio/config';
import {
  encodeEcdhInitFrame,
  encodeEcdhReplyFrame,
  parseEcdhHandshakePayload,
} from './audio/protocol';
import { AcousticReceiver } from './audio/receiver';
import { transmitFrameOnce } from './audio/transmitter';
import { CalibrationModal } from './components/CalibrationModal';
import {
  HeaderTelemetryBar,
  type WorkspaceTab,
} from './components/HeaderTelemetryBar';
import { LoopbackLab } from './components/LoopbackLab';
import { ProtocolDocsTab } from './components/ProtocolDocsTab';
import { ReceiveConsole } from './components/ReceiveConsole';
import { TransmitConsole } from './components/TransmitConsole';
import {
  EcdhSession,
  type EcdhSessionSnapshot,
} from './crypto/ecdhSession';

export interface EcdhController {
  sessionRef: React.RefObject<EcdhSession | null>;
  snapshot: EcdhSessionSnapshot | null;
  statusMessage: string | null;
  busy: boolean;
  listeningForReply: boolean;
  syncSnapshot: () => void;
  startHandshake: () => Promise<void>;
  rebroadcastHandshake: () => Promise<void>;
  confirmSas: () => void;
  abortMitm: () => void;
  destroySession: () => void;
  handleIncomingInit: (pubKey32: Uint8Array, sessionId4: Uint8Array) => Promise<void>;
  handleIncomingReply: (pubKey32: Uint8Array, sessionId4: Uint8Array) => Promise<boolean>;
}

export function App() {
  const [activeTab, setActiveTab] = useState<WorkspaceTab>('transmit');
  const [band, setBand] = useState<CarrierBandId>('ultrasonic');
  const [speed, setSpeed] = useState<SymbolSpeedId>('standard');
  const [sampleRate, setSampleRate] = useState<number>(48000);
  const [isTransmitting, setIsTransmitting] = useState(false);
  const [isReceiving, setIsReceiving] = useState(false);
  const [calibrationOpen, setCalibrationOpen] = useState(false);

  // Shared in-memory X25519 ECDH session state (strictly RAM-only)
  const sessionRef = useRef<EcdhSession | null>(null);
  const replyReceiverRef = useRef<AcousticReceiver | null>(null);
  const [sessionSnapshot, setSessionSnapshot] =
    useState<EcdhSessionSnapshot | null>(null);
  const [ecdhStatusMsg, setEcdhStatusMsg] = useState<string | null>(null);
  const [ecdhBusy, setEcdhBusy] = useState(false);
  const [listeningForReply, setListeningForReply] = useState(false);

  const bandRef = useRef(band);
  bandRef.current = band;
  const speedRef = useRef(speed);
  speedRef.current = speed;

  const stopReplyListener = useCallback(() => {
    replyReceiverRef.current?.stop();
    replyReceiverRef.current = null;
    setListeningForReply(false);
  }, []);

  const syncSnapshot = useCallback(() => {
    setSessionSnapshot(sessionRef.current ? sessionRef.current.getSnapshot() : null);
  }, []);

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

  // Keep background reply listener tuned if band/speed changes
  useEffect(() => {
    replyReceiverRef.current?.updateConfig(band, speed);
  }, [band, speed]);

  // Zeroize in-memory ECDH keys cleanly on unmount
  useEffect(() => {
    return () => {
      replyReceiverRef.current?.stop();
      sessionRef.current?.destroySession();
    };
  }, []);

  const handleIncomingReply = useCallback(
    async (pubKey32: Uint8Array, sessionId4: Uint8Array): Promise<boolean> => {
      const current = sessionRef.current;
      if (!current || current.role !== 'initiator' || current.getStatus() !== 'AWAITING_PEER') {
        return false;
      }
      try {
        const sas = await current.completeHandshake(pubKey32, sessionId4);
        stopReplyListener();
        syncSnapshot();
        setEcdhStatusMsg(
          `ECDH_REPLY verified — compare 4-Emoji SAS (${sas.formatted}) with peer.`
        );
        return true;
      } catch (err) {
        setEcdhStatusMsg(
          err instanceof Error ? err.message : 'Failed to process ECDH_REPLY.'
        );
        return false;
      }
    },
    [stopReplyListener, syncSnapshot]
  );

  const startReplyListener = useCallback(async () => {
    stopReplyListener();
    const receiver = new AcousticReceiver({
      band: bandRef.current,
      speed: speedRef.current,
      snrThresholdDb: 8,
      onPacket: (event) => {
        if (!event.result.valid) return;
        if (event.result.flags.packetType === 'ecdh_reply') {
          const parsed = parseEcdhHandshakePayload(event.result.payloadBytes);
          if (parsed) {
            void handleIncomingReply(parsed.publicKey, parsed.sessionId);
          }
        }
      },
    });
    try {
      const { sampleRate: rate } = await receiver.startMicrophone();
      replyReceiverRef.current = receiver;
      setSampleRate(rate);
      setListeningForReply(true);
    } catch {
      // Mic might be unavailable or already used on Receive tab; stay non-fatal
      receiver.stop();
      setListeningForReply(false);
    }
  }, [handleIncomingReply, stopReplyListener]);

  const startHandshake = useCallback(async () => {
    stopReplyListener();
    sessionRef.current?.destroySession();
    setEcdhBusy(true);
    setEcdhStatusMsg('Generating ephemeral X25519 keypair & broadcasting ECDH_INIT...');

    try {
      const session = await EcdhSession.createInitiator();
      sessionRef.current = session;
      syncSnapshot();

      const initFrame = encodeEcdhInitFrame(
        session.getOwnPublicKeyRaw(),
        session.getSessionId()
      );

      setIsTransmitting(true);
      await transmitFrameOnce(initFrame, {
        band: bandRef.current,
        speed: speedRef.current,
        volume: 0.78,
      });
      setIsTransmitting(false);

      setEcdhStatusMsg(
        `ECDH_INIT broadcast complete (SID 0x${session.getSnapshot().sessionIdHex}). Awaiting Responder ECDH_REPLY...`
      );
      await startReplyListener();
    } catch (err) {
      setIsTransmitting(false);
      setEcdhStatusMsg(
        err instanceof Error ? err.message : 'Failed to start X25519 handshake.'
      );
    } finally {
      setEcdhBusy(false);
    }
  }, [startReplyListener, stopReplyListener, syncSnapshot]);

  const rebroadcastHandshake = useCallback(async () => {
    const current = sessionRef.current;
    if (!current) return;
    setEcdhBusy(true);
    try {
      const frame =
        current.role === 'initiator'
          ? encodeEcdhInitFrame(current.getOwnPublicKeyRaw(), current.getSessionId())
          : encodeEcdhReplyFrame(current.getOwnPublicKeyRaw(), current.getSessionId());

      if (current.role === 'initiator') {
        stopReplyListener();
      }
      setIsTransmitting(true);
      await transmitFrameOnce(frame, {
        band: bandRef.current,
        speed: speedRef.current,
        volume: 0.78,
      });
      setIsTransmitting(false);

      if (current.role === 'initiator') {
        setEcdhStatusMsg('Re-broadcasted ECDH_INIT. Listening for ECDH_REPLY...');
        await startReplyListener();
      } else {
        setEcdhStatusMsg('Re-broadcasted ECDH_REPLY (32B X25519 pubkey).');
      }
    } catch (err) {
      setIsTransmitting(false);
      setEcdhStatusMsg(
        err instanceof Error ? err.message : 'Re-broadcast failed.'
      );
    } finally {
      setEcdhBusy(false);
    }
  }, [startReplyListener, stopReplyListener]);

  const handleIncomingInit = useCallback(
    async (pubKey32: Uint8Array, sessionId4: Uint8Array) => {
      stopReplyListener();
      sessionRef.current?.destroySession();
      setEcdhBusy(true);
      try {
        const responder = await EcdhSession.createResponder(pubKey32, sessionId4);
        sessionRef.current = responder;
        syncSnapshot();

        const snap = responder.getSnapshot();
        setEcdhStatusMsg(
          `Received ECDH_INIT (SID 0x${snap.sessionIdHex}). Auto-broadcasting ECDH_REPLY...`
        );

        // Brief acoustic turnaround pause so Initiator switches to listen cleanly
        await new Promise((r) => window.setTimeout(r, 260));
        const replyFrame = encodeEcdhReplyFrame(
          responder.getOwnPublicKeyRaw(),
          responder.getSessionId()
        );
        setIsTransmitting(true);
        await transmitFrameOnce(replyFrame, {
          band: bandRef.current,
          speed: speedRef.current,
          volume: 0.78,
        });
        setIsTransmitting(false);

        setEcdhStatusMsg(
          `ECDH_REPLY sent — verify 4-Emoji SAS (${snap.sas?.formatted ?? ''}) with Initiator.`
        );
      } catch (err) {
        setIsTransmitting(false);
        setEcdhStatusMsg(
          err instanceof Error ? err.message : 'Responder handshake failed.'
        );
      } finally {
        setEcdhBusy(false);
      }
    },
    [stopReplyListener, syncSnapshot]
  );

  const confirmSas = useCallback(() => {
    const current = sessionRef.current;
    if (!current) return;
    current.confirmSasMatch();
    syncSnapshot();
    setEcdhStatusMsg(
      '4-Emoji SAS confirmed. Zero-Secret X25519 + AES-256-GCM channel active.'
    );
  }, [syncSnapshot]);

  const abortMitm = useCallback(() => {
    stopReplyListener();
    sessionRef.current?.abortMitm();
    syncSnapshot();
    setEcdhStatusMsg(
      'Session aborted due to SAS mismatch. All keys zeroized from memory.'
    );
  }, [stopReplyListener, syncSnapshot]);

  const destroySession = useCallback(() => {
    stopReplyListener();
    sessionRef.current?.destroySession();
    sessionRef.current = null;
    setSessionSnapshot(null);
    setEcdhStatusMsg('Session ended — ephemeral X25519 keys wiped from memory.');
  }, [stopReplyListener]);

  const ecdhController: EcdhController = {
    sessionRef,
    snapshot: sessionSnapshot,
    statusMessage: ecdhStatusMsg,
    busy: ecdhBusy,
    listeningForReply,
    syncSnapshot,
    startHandshake,
    rebroadcastHandshake,
    confirmSas,
    abortMitm,
    destroySession,
    handleIncomingInit,
    handleIncomingReply,
  };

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
        isReceiving={isReceiving || listeningForReply}
        onOpenCalibration={() => setCalibrationOpen(true)}
      />

      <main className="mx-auto flex w-full max-w-[1600px] flex-1 flex-col">
        {activeTab === 'transmit' && (
          <TransmitConsole
            band={band}
            speed={speed}
            onTransmitStateChange={setIsTransmitting}
            ecdh={ecdhController}
          />
        )}
        {activeTab === 'receive' && (
          <ReceiveConsole
            band={band}
            speed={speed}
            onSampleRateDetected={setSampleRate}
            onReceiveStateChange={setIsReceiving}
            ecdh={ecdhController}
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
          <span>SONICDROP v2.0.0 · ACOUSTIC AIR-GAP MODEM &amp; PROTOCOL ANALYZER</span>
          <span>X25519 ECDH + 4-EMOJI SAS + AES-256-GCM · MIT LICENSE</span>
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
