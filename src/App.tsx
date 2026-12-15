import { useCallback, useEffect, useRef, useState } from 'react';
import type { CarrierBandId, SymbolSpeedId } from './audio/config';
import {
  encodeEcdhInitFrame,
  encodeEcdhReplyFrame,
  parseEcdhHandshakePayload,
} from './audio/protocol';
import { AcousticReceiver, type ReceiverState } from './audio/receiver';
import {
  transmitFrameOnce,
  type TransmitProgress,
} from './audio/transmitter';
import { CalibrationModal } from './components/CalibrationModal';
import {
  HeaderTelemetryBar,
  type WorkspaceTab,
} from './components/HeaderTelemetryBar';
import { LoopbackLab } from './components/LoopbackLab';
import { ProtocolDocsTab } from './components/ProtocolDocsTab';
import { ReceiveConsole } from './components/ReceiveConsole';
import { TransmitConsole, type SessionMode } from './components/TransmitConsole';
import {
  EcdhSession,
  type EcdhSessionSnapshot,
} from './crypto/ecdhSession';

export interface ReplyListenerTelemetry {
  state: ReceiverState;
  snrDb: number;
  decodedBitCount: number;
  expectedTotalBits: number;
}

export interface EcdhController {
  sessionRef: React.RefObject<EcdhSession | null>;
  snapshot: EcdhSessionSnapshot | null;
  statusMessage: string | null;
  busy: boolean;
  listeningForReply: boolean;
  txProgress: TransmitProgress | null;
  replyTelemetry: ReplyListenerTelemetry | null;
  isAutoReplying: boolean;
  syncSnapshot: () => void;
  startHandshake: () => Promise<void>;
  rebroadcastHandshake: () => Promise<void>;
  abortHandshakeTx: () => void;
  confirmSas: () => void;
  abortMitm: () => void;
  destroySession: () => void;
  handleIncomingInit: (pubKey32: Uint8Array, sessionId4: Uint8Array) => Promise<void>;
  handleIncomingReply: (pubKey32: Uint8Array, sessionId4: Uint8Array) => Promise<boolean>;
}

export function App() {
  const [activeTab, setActiveTab] = useState<WorkspaceTab>('transmit');
  const [sessionMode, setSessionMode] = useState<SessionMode>('broadcast');
  const [band, setBand] = useState<CarrierBandId>('fast-16fsk');
  const [speed, setSpeed] = useState<SymbolSpeedId>('standard');
  const [sampleRate, setSampleRate] = useState<number>(48000);
  const [isTransmitting, setIsTransmitting] = useState(false);
  const [isReceiving, setIsReceiving] = useState(false);
  const [calibrationOpen, setCalibrationOpen] = useState(false);

  // Shared in-memory X25519 ECDH session state (strictly RAM-only)
  const sessionRef = useRef<EcdhSession | null>(null);
  const replyReceiverRef = useRef<AcousticReceiver | null>(null);
  const handshakeAbortRef = useRef<AbortController | null>(null);
  const lastReplyTelemetryAt = useRef<number>(0);

  const [sessionSnapshot, setSessionSnapshot] =
    useState<EcdhSessionSnapshot | null>(null);
  const [ecdhStatusMsg, setEcdhStatusMsg] = useState<string | null>(null);
  const [ecdhBusy, setEcdhBusy] = useState(false);
  const [isAutoReplying, setIsAutoReplying] = useState(false);
  const [listeningForReply, setListeningForReply] = useState(false);
  const [ecdhTxProgress, setEcdhTxProgress] = useState<TransmitProgress | null>(null);
  const [replyTelemetry, setReplyTelemetry] =
    useState<ReplyListenerTelemetry | null>(null);

  const bandRef = useRef(band);
  bandRef.current = band;
  const speedRef = useRef(speed);
  speedRef.current = speed;

  const stopReplyListener = useCallback(() => {
    replyReceiverRef.current?.stop();
    replyReceiverRef.current = null;
    setListeningForReply(false);
    setReplyTelemetry(null);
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

  // Stop background reply listener if user switches to Receive tab (avoid dual mic conflict)
  useEffect(() => {
    if (activeTab === 'receive') {
      stopReplyListener();
    }
  }, [activeTab, stopReplyListener]);

  // Zeroize in-memory ECDH keys cleanly on unmount
  useEffect(() => {
    return () => {
      handshakeAbortRef.current?.abort();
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
      snrThresholdDb: 7,
      onTelemetry: (t) => {
        const now = performance.now();
        if (now - lastReplyTelemetryAt.current >= 150 || t.state === 'DECODING') {
          lastReplyTelemetryAt.current = now;
          setReplyTelemetry({
            state: t.state,
            snrDb: t.snrDb,
            decodedBitCount: t.decodedBitCount,
            expectedTotalBits: t.expectedTotalBits,
          });
        }
      },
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
      receiver.stop();
      setListeningForReply(false);
      setEcdhStatusMsg(
        'Microphone unavailable for auto-reply listener — switch to Receive tab to capture ECDH_REPLY.'
      );
    }
  }, [handleIncomingReply, stopReplyListener]);

  const abortHandshakeTx = useCallback(() => {
    handshakeAbortRef.current?.abort();
    handshakeAbortRef.current = null;
    setEcdhTxProgress(null);
    setEcdhBusy(false);
    setIsTransmitting(false);
    setIsAutoReplying(false);
  }, []);

  const startHandshake = useCallback(async () => {
    handshakeAbortRef.current?.abort();
    stopReplyListener();
    sessionRef.current?.destroySession();
    setEcdhBusy(true);
    setEcdhTxProgress(null);
    setEcdhStatusMsg('Requesting microphone permission & generating ephemeral X25519 keypair...');

    const controller = new AbortController();
    handshakeAbortRef.current = controller;

    try {
      // Pre-warm mic permission right on user click so turnaround after ECDH_INIT is instant
      try {
        const permStream = await navigator.mediaDevices.getUserMedia({
          audio: {
            echoCancellation: false,
            noiseSuppression: false,
            autoGainControl: false,
          },
          video: false,
        });
        permStream.getTracks().forEach((t) => t.stop());
      } catch {
        // Non-fatal: continue broadcasting ECDH_INIT even if mic denied
      }

      const session = await EcdhSession.createInitiator();
      sessionRef.current = session;
      syncSnapshot();

      const initFrame = encodeEcdhInitFrame(
        session.getOwnPublicKeyRaw(),
        session.getSessionId()
      );

      setEcdhStatusMsg(
        `Broadcasting ECDH_INIT (SID 0x${session.getSnapshot().sessionIdHex}, 76 B)...`
      );
      setIsTransmitting(true);
      await transmitFrameOnce(initFrame, {
        band: bandRef.current,
        speed: speedRef.current,
        volume: 0.78,
        signal: controller.signal,
        onProgress: (p) => setEcdhTxProgress(p),
      });
      setIsTransmitting(false);
      setEcdhTxProgress(null);

      setEcdhStatusMsg(
        `ECDH_INIT broadcast complete (SID 0x${session.getSnapshot().sessionIdHex}). Listening for Responder ECDH_REPLY...`
      );
      await startReplyListener();
    } catch (err) {
      setIsTransmitting(false);
      setEcdhTxProgress(null);
      if (!(err instanceof DOMException && err.name === 'AbortError')) {
        setEcdhStatusMsg(
          err instanceof Error ? err.message : 'Failed to start X25519 handshake.'
        );
      } else {
        setEcdhStatusMsg('Handshake broadcast aborted.');
      }
    } finally {
      setEcdhBusy(false);
      handshakeAbortRef.current = null;
    }
  }, [startReplyListener, stopReplyListener, syncSnapshot]);

  const rebroadcastHandshake = useCallback(async () => {
    const current = sessionRef.current;
    if (!current) return;
    handshakeAbortRef.current?.abort();
    const controller = new AbortController();
    handshakeAbortRef.current = controller;

    setEcdhBusy(true);
    setEcdhTxProgress(null);
    try {
      const frame =
        current.role === 'initiator'
          ? encodeEcdhInitFrame(current.getOwnPublicKeyRaw(), current.getSessionId())
          : encodeEcdhReplyFrame(current.getOwnPublicKeyRaw(), current.getSessionId());

      if (current.role === 'initiator') {
        stopReplyListener();
      } else {
        setIsAutoReplying(true);
      }

      setIsTransmitting(true);
      await transmitFrameOnce(frame, {
        band: bandRef.current,
        speed: speedRef.current,
        volume: 0.78,
        signal: controller.signal,
        onProgress: (p) => setEcdhTxProgress(p),
      });
      setIsTransmitting(false);
      setIsAutoReplying(false);
      setEcdhTxProgress(null);

      if (current.role === 'initiator') {
        setEcdhStatusMsg('Re-broadcasted ECDH_INIT. Listening for ECDH_REPLY...');
        await startReplyListener();
      } else {
        setEcdhStatusMsg('Re-broadcasted ECDH_REPLY (32B X25519 pubkey).');
      }
    } catch (err) {
      setIsTransmitting(false);
      setIsAutoReplying(false);
      setEcdhTxProgress(null);
      if (!(err instanceof DOMException && err.name === 'AbortError')) {
        setEcdhStatusMsg(
          err instanceof Error ? err.message : 'Re-broadcast failed.'
        );
      }
    } finally {
      setEcdhBusy(false);
      handshakeAbortRef.current = null;
    }
  }, [startReplyListener, stopReplyListener]);

  const handleIncomingInit = useCallback(
    async (pubKey32: Uint8Array, sessionId4: Uint8Array) => {
      handshakeAbortRef.current?.abort();
      stopReplyListener();
      sessionRef.current?.destroySession();

      const controller = new AbortController();
      handshakeAbortRef.current = controller;
      setEcdhBusy(true);
      setIsAutoReplying(true);
      setEcdhTxProgress(null);

      try {
        const responder = await EcdhSession.createResponder(pubKey32, sessionId4);
        sessionRef.current = responder;
        syncSnapshot();

        const snap = responder.getSnapshot();
        setEcdhStatusMsg(
          `Received ECDH_INIT (SID 0x${snap.sessionIdHex}). Waiting 1.2s for Initiator mic turnaround, then broadcasting ECDH_REPLY...`
        );

        // 1.2s turnaround pause guarantees Initiator's mic is open and settled before ECDH_REPLY starts
        await new Promise((r) => window.setTimeout(r, 1200));
        if (controller.signal.aborted) return;

        const replyFrame = encodeEcdhReplyFrame(
          responder.getOwnPublicKeyRaw(),
          responder.getSessionId()
        );
        setIsTransmitting(true);
        await transmitFrameOnce(replyFrame, {
          band: bandRef.current,
          speed: speedRef.current,
          volume: 0.78,
          signal: controller.signal,
          onProgress: (p) => setEcdhTxProgress(p),
        });
        setIsTransmitting(false);
        setEcdhTxProgress(null);

        // Brief acoustic echo tail settle before unmuting Responder's receiver
        await new Promise((r) => window.setTimeout(r, 350));

        setEcdhStatusMsg(
          `ECDH_REPLY sent — verify 4-Emoji SAS (${snap.sas?.formatted ?? ''}) with Initiator.`
        );
      } catch (err) {
        setIsTransmitting(false);
        setEcdhTxProgress(null);
        if (!(err instanceof DOMException && err.name === 'AbortError')) {
          setEcdhStatusMsg(
            err instanceof Error ? err.message : 'Responder handshake failed.'
          );
        }
      } finally {
        setEcdhBusy(false);
        setIsAutoReplying(false);
        handshakeAbortRef.current = null;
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
    handshakeAbortRef.current?.abort();
    stopReplyListener();
    sessionRef.current?.abortMitm();
    syncSnapshot();
    setEcdhStatusMsg(
      'Session aborted due to SAS mismatch. All keys zeroized from memory.'
    );
  }, [stopReplyListener, syncSnapshot]);

  const destroySession = useCallback(() => {
    handshakeAbortRef.current?.abort();
    stopReplyListener();
    sessionRef.current?.destroySession();
    sessionRef.current = null;
    setSessionSnapshot(null);
    setEcdhTxProgress(null);
    setEcdhStatusMsg('Session ended — ephemeral X25519 keys wiped from memory.');
  }, [stopReplyListener]);

  const ecdhController: EcdhController = {
    sessionRef,
    snapshot: sessionSnapshot,
    statusMessage: ecdhStatusMsg,
    busy: ecdhBusy,
    listeningForReply,
    txProgress: ecdhTxProgress,
    replyTelemetry,
    isAutoReplying,
    syncSnapshot,
    startHandshake,
    rebroadcastHandshake,
    abortHandshakeTx,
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
            sessionMode={sessionMode}
            onSessionModeChange={setSessionMode}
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
