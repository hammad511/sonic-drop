import { useEffect, useRef, useState } from 'react';
import {
  Activity,
  Download,
  Mic,
  MicOff,
  Radio,
  ShieldCheck,
  Trash2,
} from 'lucide-react';
import type { EcdhController } from '../App';
import {
  CARRIER_BANDS,
  type CarrierBandId,
  type SymbolSpeedId,
} from '../audio/config';
import { emitAckChirp } from '../audio/handshake';
import {
  formatHex,
  parseEcdhDataPayload,
  parseEcdhHandshakePayload,
} from '../audio/protocol';
import {
  AcousticReceiver,
  type ReceivedPacketEvent,
  type ReceiverState,
  type ReceiverTelemetry,
} from '../audio/receiver';
import {
  bytesToHexCompact,
  EcdhSessionError,
} from '../crypto/ecdhSession';
import {
  exportHistoryToCsv,
  exportHistoryToJson,
  triggerFileDownload,
  type PacketHistoryRecord,
} from '../utils/payloadParser';
import { EcdhHandshakePanel } from './EcdhHandshakePanel';
import { SmartPayloadCard } from './SmartPayloadCard';
import { SpectrumVisualizer } from './SpectrumVisualizer';

interface ReceiveConsoleProps {
  band: CarrierBandId;
  speed: SymbolSpeedId;
  onSampleRateDetected: (rate: number) => void;
  onReceiveStateChange: (active: boolean) => void;
  ecdh: EcdhController;
}

const STATE_PIPELINE: readonly { id: ReceiverState; label: string }[] = [
  { id: 'IDLE', label: 'IDLE' },
  { id: 'PREAMBLE_LOCK', label: 'PREAMBLE LOCK' },
  { id: 'DECODING', label: 'DECODING' },
  { id: 'VERIFIED', label: 'FEC/CRC VERIFIED' },
];

export function ReceiveConsole({
  band,
  speed,
  onSampleRateDetected,
  onReceiveStateChange,
  ecdh,
}: ReceiveConsoleProps) {
  const [listening, setListening] = useState(false);
  const [autoAck, setAutoAck] = useState(true);
  const [snrThreshold, setSnrThreshold] = useState(8);
  const [micError, setMicError] = useState<string | null>(null);
  const [telemetry, setTelemetry] = useState<ReceiverTelemetry | null>(null);
  const telemetryRef = useRef<ReceiverTelemetry | null>(null);
  const lastUiTelemetryAt = useRef<number>(0);
  const [history, setHistory] = useState<PacketHistoryRecord[]>([]);

  const receiverRef = useRef<AcousticReceiver | null>(null);
  const autoAckRef = useRef(autoAck);
  autoAckRef.current = autoAck;
  const ecdhRef = useRef(ecdh);
  ecdhRef.current = ecdh;

  useEffect(() => {
    receiverRef.current?.updateConfig(band, speed);
  }, [band, speed]);

  useEffect(() => {
    receiverRef.current?.setSnrThreshold(snrThreshold);
  }, [snrThreshold]);

  useEffect(() => {
    return () => {
      receiverRef.current?.stop();
      receiverRef.current = null;
    };
  }, []);

  const handlePacket = (event: ReceivedPacketEvent) => {
    void processIncomingPacket(event);
  };

  const processIncomingPacket = async (event: ReceivedPacketEvent) => {
    // Ignore self-echo packets while Responder is actively broadcasting ECDH_REPLY
    if (ecdhRef.current.isAutoReplying) {
      return;
    }

    const { result } = event;
    const pktType = result.flags.packetType;
    const shouldAck =
      result.valid && result.flags.ackRequest && autoAckRef.current;

    if (shouldAck) {
      void emitAckChirp().catch(() => undefined);
    }

    // Handle X25519 ECDH_INIT automatically on Receive bus
    if (result.valid && pktType === 'ecdh_init') {
      const handshake = parseEcdhHandshakePayload(result.payloadBytes);
      if (handshake) {
        const sidHex = bytesToHexCompact(handshake.sessionId);
        void ecdhRef.current.handleIncomingInit(
          handshake.publicKey,
          handshake.sessionId
        );
        setHistory((prev) => [
          {
            id: event.id,
            timestamp: event.timestamp,
            band: event.band,
            speed: event.speed,
            snrDb: event.snrDb,
            latencyMs: event.latencyMs,
            valid: true,
            crcValid: true,
            repairedBits: result.repairedBits,
            encrypted: false,
            compressed: false,
            ackRequested: result.flags.ackRequest,
            ackSent: shouldAck,
            payloadKind: 'text',
            packetType: 'ecdh_init',
            ecdhSessionIdHex: sidHex,
            decryptedText: `ECDH_INIT received (SID 0x${sidHex}) — auto-replied with 32B X25519 public key. Verify 4-Emoji SAS above.`,
            rawPayloadBytes: result.payloadBytes,
            rawFrameHex: formatHex(result.rawWireBytes),
          },
          ...prev,
        ]);
        return;
      }
    }

    // Handle X25519 ECDH_REPLY automatically
    if (result.valid && pktType === 'ecdh_reply') {
      const handshake = parseEcdhHandshakePayload(result.payloadBytes);
      if (handshake) {
        const sidHex = bytesToHexCompact(handshake.sessionId);
        await ecdhRef.current.handleIncomingReply(
          handshake.publicKey,
          handshake.sessionId
        );
        setHistory((prev) => [
          {
            id: event.id,
            timestamp: event.timestamp,
            band: event.band,
            speed: event.speed,
            snrDb: event.snrDb,
            latencyMs: event.latencyMs,
            valid: true,
            crcValid: true,
            repairedBits: result.repairedBits,
            encrypted: false,
            compressed: false,
            ackRequested: result.flags.ackRequest,
            ackSent: shouldAck,
            payloadKind: 'text',
            packetType: 'ecdh_reply',
            ecdhSessionIdHex: sidHex,
            decryptedText: `ECDH_REPLY verified (SID 0x${sidHex}) — compare 4-Emoji SAS above to unlock channel.`,
            rawPayloadBytes: result.payloadBytes,
            rawFrameHex: formatHex(result.rawWireBytes),
          },
          ...prev,
        ]);
        return;
      }
    }

    // Handle X25519 ECDH_DATA with AES-256-GCM AAD + Replay Protection
    if (result.valid && pktType === 'ecdh_data') {
      const parsed = parseEcdhDataPayload(result.payloadBytes);
      const activeSession = ecdhRef.current.sessionRef.current;

      if (!parsed) {
        setHistory((prev) => [
          {
            id: event.id,
            timestamp: event.timestamp,
            band: event.band,
            speed: event.speed,
            snrDb: event.snrDb,
            latencyMs: event.latencyMs,
            valid: false,
            crcValid: true,
            repairedBits: result.repairedBits,
            encrypted: true,
            compressed: false,
            ackRequested: result.flags.ackRequest,
            ackSent: shouldAck,
            payloadKind: result.flags.payloadKind,
            packetType: 'ecdh_data',
            decryptedText: null,
            rawPayloadBytes: result.payloadBytes,
            rawFrameHex: formatHex(result.rawWireBytes),
            error: 'Malformed ECDH_DATA payload.',
          },
          ...prev,
        ]);
        return;
      }

      if (!activeSession || activeSession.getStatus() !== 'VERIFIED') {
        setHistory((prev) => [
          {
            id: event.id,
            timestamp: event.timestamp,
            band: event.band,
            speed: event.speed,
            snrDb: event.snrDb,
            latencyMs: event.latencyMs,
            valid: false,
            crcValid: true,
            repairedBits: result.repairedBits,
            encrypted: true,
            compressed: false,
            ackRequested: result.flags.ackRequest,
            ackSent: shouldAck,
            payloadKind: result.flags.payloadKind,
            packetType: 'ecdh_data',
            ecdhCounter: parsed.messageCounter,
            decryptedText: null,
            rawPayloadBytes: result.payloadBytes,
            rawFrameHex: formatHex(result.rawWireBytes),
            error: 'Received ECDH_DATA packet but no SAS-verified X25519 session is active.',
          },
          ...prev,
        ]);
        return;
      }

      try {
        const plaintextBytes = await activeSession.decryptMessage(
          parsed.messageCounter,
          parsed.iv,
          parsed.ciphertext,
          result.flagsByte
        );
        ecdhRef.current.syncSnapshot();
        const decryptedText = new TextDecoder().decode(plaintextBytes);
        const sidHex = activeSession.getSnapshot().sessionIdHex;

        setHistory((prev) => [
          {
            id: event.id,
            timestamp: event.timestamp,
            band: event.band,
            speed: event.speed,
            snrDb: event.snrDb,
            latencyMs: event.latencyMs,
            valid: true,
            crcValid: true,
            repairedBits: result.repairedBits,
            encrypted: true,
            compressed: false,
            ackRequested: result.flags.ackRequest,
            ackSent: shouldAck,
            payloadKind: result.flags.payloadKind,
            packetType: 'ecdh_data',
            ecdhCounter: parsed.messageCounter,
            ecdhSessionIdHex: sidHex,
            decryptedText,
            rawPayloadBytes: plaintextBytes,
            rawFrameHex: formatHex(result.rawWireBytes),
          },
          ...prev,
        ]);
      } catch (err) {
        const isReplay =
          err instanceof EcdhSessionError && err.code === 'REPLAY_DETECTED';
        setHistory((prev) => [
          {
            id: event.id,
            timestamp: event.timestamp,
            band: event.band,
            speed: event.speed,
            snrDb: event.snrDb,
            latencyMs: event.latencyMs,
            valid: false,
            crcValid: true,
            repairedBits: result.repairedBits,
            encrypted: true,
            compressed: false,
            ackRequested: result.flags.ackRequest,
            ackSent: shouldAck,
            payloadKind: result.flags.payloadKind,
            packetType: 'ecdh_data',
            ecdhCounter: parsed.messageCounter,
            replayBlocked: isReplay,
            decryptedText: null,
            rawPayloadBytes: result.payloadBytes,
            rawFrameHex: formatHex(result.rawWireBytes),
            error:
              err instanceof Error
                ? err.message
                : 'ECDH_DATA decryption or authentication failed.',
          },
          ...prev,
        ]);
      }
      return;
    }

    // Standard Broadcast / AES-256 PIN Packet
    const decryptedText =
      result.valid && !result.flags.encrypted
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
      ackSent: shouldAck,
      payloadKind: result.flags.payloadKind,
      packetType: pktType,
      decryptedText,
      rawPayloadBytes: result.payloadBytes,
      rawFrameHex: formatHex(result.rawWireBytes),
      error: result.error,
    };

    setHistory((prev) => [record, ...prev]);
  };

  const handleToggleListen = async () => {
    setMicError(null);

    if (listening) {
      receiverRef.current?.stop();
      receiverRef.current = null;
      telemetryRef.current = null;
      setListening(false);
      setTelemetry(null);
      onReceiveStateChange(false);
      return;
    }

    const receiver = new AcousticReceiver({
      band,
      speed,
      snrThresholdDb: snrThreshold,
      onTelemetry: (t) => {
        const prevState = telemetryRef.current?.state;
        telemetryRef.current = t;
        const now = performance.now();
        if (t.state !== prevState || now - lastUiTelemetryAt.current >= 150) {
          lastUiTelemetryAt.current = now;
          setTelemetry(t);
        }
      },
      onPacket: handlePacket,
      onError: (err) => setMicError(err.message),
    });

    try {
      const { sampleRate } = await receiver.startMicrophone();
      receiverRef.current = receiver;
      setListening(true);
      onSampleRateDetected(sampleRate);
      onReceiveStateChange(true);
    } catch (err) {
      setMicError(
        err instanceof Error
          ? err.message
          : 'Microphone permission denied or unavailable.'
      );
      receiver.stop();
      setListening(false);
      onReceiveStateChange(false);
    }
  };

  const handleUnlockPacket = (id: string, decryptedText: string) => {
    setHistory((prev) =>
      prev.map((item) =>
        item.id === id ? { ...item, decryptedText } : item
      )
    );
  };

  const activeState: ReceiverState = telemetry?.state ?? 'IDLE';
  const snrDb = telemetry?.snrDb ?? 0;
  const snrPercent = Math.min(100, Math.max(0, (snrDb / 35) * 100));
  const verifiedCount = history.filter((h) => h.valid).length;
  const repairedTotal = history.reduce((acc, h) => acc + h.repairedBits, 0);
  const showSessionBanner =
    ecdh.snapshot !== null &&
    ecdh.snapshot.status !== 'IDLE' &&
    ecdh.snapshot.status !== 'DESTROYED';

  return (
    <div className="flex flex-1 flex-col border-b border-[#23262E]">
      {/* Control Strip */}
      <div className="flex flex-col gap-3 border-b border-[#23262E] bg-[#111215] px-4 py-3 lg:flex-row lg:items-center lg:justify-between">
        <div className="flex flex-wrap items-center gap-3">
          <button
            type="button"
            onClick={handleToggleListen}
            className={`inline-flex items-center gap-2 rounded-[6px] px-4 py-2 font-mono text-xs font-bold tracking-wider transition-colors ${
              listening
                ? 'border border-[#EF4444] bg-[#EF4444]/15 text-[#EF4444] hover:bg-[#EF4444]/25'
                : 'bg-[#FF5500] text-[#0A0B0D] hover:bg-[#FF6A1A]'
            }`}
          >
            {listening ? (
              <>
                <MicOff className="h-3.5 w-3.5" />
                STOP LISTENING
              </>
            ) : (
              <>
                <Mic className="h-3.5 w-3.5" />
                START ACOUSTIC RECEIVER
              </>
            )}
          </button>

          <div className="flex flex-wrap items-center gap-1.5 font-mono text-[10px] text-[#7C8290]">
            <span className="rounded-[4px] border border-[#23262E] bg-[#08090B] px-2 py-1">
              EC: OFF
            </span>
            <span className="rounded-[4px] border border-[#23262E] bg-[#08090B] px-2 py-1">
              NS: OFF
            </span>
            <span className="rounded-[4px] border border-[#23262E] bg-[#08090B] px-2 py-1">
              AGC: OFF
            </span>
            <span className="rounded-[4px] border border-[#23262E] bg-[#08090B] px-2 py-1 text-[#F3F4F6]">
              ECDH AUTO-REPLY: ON
            </span>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-4">
          <label className="flex cursor-pointer items-center gap-2 font-mono text-xs text-[#F3F4F6]">
            <input
              type="checkbox"
              checked={autoAck}
              onChange={(e) => setAutoAck(e.target.checked)}
              className="h-3.5 w-3.5 accent-[#FF5500]"
            />
            Auto-Emit ACK Chirp
          </label>

          <div className="flex items-center gap-2 font-mono text-xs text-[#7C8290]">
            <span>SNR Gate:</span>
            <input
              type="range"
              min={4}
              max={20}
              step={1}
              value={snrThreshold}
              onChange={(e) => setSnrThreshold(Number(e.target.value))}
              className="hw-slider w-24"
              aria-label="SNR detection threshold in dB"
            />
            <span className="w-10 text-[#F3F4F6]">{snrThreshold} dB</span>
          </div>
        </div>
      </div>

      {/* Live X25519 Responder / SAS Verification Panel when Handshake Active */}
      {showSessionBanner && (
        <div className="border-b border-[#23262E] bg-[#111215] px-4 py-3">
          <EcdhHandshakePanel
            snapshot={ecdh.snapshot}
            statusMessage={ecdh.statusMessage}
            busy={ecdh.busy}
            listeningForReply={ecdh.listeningForReply}
            txProgress={ecdh.txProgress}
            replyTelemetry={ecdh.replyTelemetry}
            onStartHandshake={() => void ecdh.startHandshake()}
            onRebroadcastHandshake={() => void ecdh.rebroadcastHandshake()}
            onAbortHandshakeTx={ecdh.abortHandshakeTx}
            onConfirmSas={ecdh.confirmSas}
            onAbortMitm={ecdh.abortMitm}
            onDestroySession={ecdh.destroySession}
            compact
          />
        </div>
      )}

      {micError && (
        <div className="border-b border-[#EF4444]/40 bg-[#EF4444]/10 px-4 py-2.5 font-mono text-xs text-[#EF4444]">
          Microphone Error: {micError}. Check browser permissions or use the{' '}
          <strong>Noise Lab</strong> tab to test without a microphone.
        </div>
      )}

      {/* Main Split Grid: Spectrum + Telemetry */}
      <div className="grid grid-cols-1 border-b border-[#23262E] lg:grid-cols-12">
        <div className="border-b border-[#23262E] bg-[#0A0B0D] p-4 lg:col-span-8 lg:border-r lg:border-b-0">
          <SpectrumVisualizer band={band} telemetryRef={telemetryRef} active={listening} />
        </div>

        {/* Right Telemetry Stack */}
        <div className="flex flex-col justify-between bg-[#111215] p-4 lg:col-span-4">
          <div className="space-y-3 border-b border-[#23262E] pb-4">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Activity className="h-4 w-4 text-[#FF5500]" />
                <h3 className="text-xs font-semibold uppercase tracking-wider text-[#F3F4F6]">
                  Signal-to-Noise Ratio
                </h3>
              </div>
              <span
                className={`font-mono text-lg font-bold ${
                  snrDb >= snrThreshold ? 'text-[#FF5500]' : 'text-[#7C8290]'
                }`}
              >
                {snrDb.toFixed(1)}{' '}
                <span className="text-xs font-normal text-[#7C8290]">dB</span>
              </span>
            </div>

            <div className="space-y-1.5">
              <div className="h-2.5 overflow-hidden rounded-[3px] border border-[#23262E] bg-[#08090B]">
                <div
                  className="h-full bg-[#FF5500] transition-all duration-100"
                  style={{ width: `${snrPercent}%` }}
                />
              </div>
              <div className="flex justify-between font-mono text-[10px] text-[#7C8290]">
                <span>0 dB</span>
                <span>Gate {snrThreshold} dB</span>
                <span>35+ dB</span>
              </div>
            </div>

            <div className="grid grid-cols-3 gap-2 font-mono text-[11px]">
              <div className="hw-recessed rounded-[4px] p-2 text-center">
                <div className="text-[9px] text-[#7C8290]">
                  {CARRIER_BANDS[band].modulation === '16fsk' ? '2ND TONE' : 'BIT 0 (F0)'}
                </div>
                <div className="mt-0.5 font-semibold text-[#F3F4F6]">
                  {telemetry ? `${telemetry.bit0Db.toFixed(0)} dB` : '--'}
                </div>
              </div>
              <div className="hw-recessed rounded-[4px] p-2 text-center">
                <div className="text-[9px] text-[#7C8290]">
                  {CARRIER_BANDS[band].modulation === '16fsk' ? 'PEAK TONE' : 'BIT 1 (F1)'}
                </div>
                <div className="mt-0.5 font-semibold text-[#FF5500]">
                  {telemetry ? `${telemetry.bit1Db.toFixed(0)} dB` : '--'}
                </div>
              </div>
              <div className="hw-recessed rounded-[4px] p-2 text-center">
                <div className="text-[9px] text-[#7C8290]">NOISE FLR</div>
                <div className="mt-0.5 font-semibold text-[#7C8290]">
                  {telemetry ? `${telemetry.noiseFloorDb.toFixed(0)} dB` : '--'}
                </div>
              </div>
            </div>
          </div>

          <div className="space-y-3 pt-4">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Radio className="h-4 w-4 text-[#FF5500]" />
                <h3 className="text-xs font-semibold uppercase tracking-wider text-[#F3F4F6]">
                  Demodulator State
                </h3>
              </div>
              <span className="font-mono text-[11px] text-[#7C8290]">
                Drift:{' '}
                <strong className="text-[#F3F4F6]">
                  {telemetry
                    ? `${telemetry.clockDriftMs >= 0 ? '+' : ''}${telemetry.clockDriftMs.toFixed(1)} ms`
                    : '0.0 ms'}
                </strong>
              </span>
            </div>

            <div className="grid grid-cols-2 gap-1.5">
              {STATE_PIPELINE.map((step) => {
                const isErrorStage =
                  step.id === 'VERIFIED' && activeState === 'CRC_ERROR';
                const isVerifiedStage =
                  step.id === 'VERIFIED' && activeState === 'VERIFIED';
                const isCurrent = activeState === step.id || isErrorStage;
                return (
                  <div
                    key={step.id}
                    className={`rounded-[4px] border px-2.5 py-2 text-center font-mono text-[10px] font-semibold ${
                      isErrorStage
                        ? 'border-[#EF4444] bg-[#EF4444]/15 text-[#EF4444]'
                        : isVerifiedStage
                          ? 'border-[#10B981] bg-[#10B981]/15 text-[#10B981]'
                          : isCurrent
                            ? 'border-[#FF5500] bg-[#FF5500]/15 text-[#FF5500]'
                            : 'border-[#23262E] bg-[#08090B] text-[#7C8290]'
                    }`}
                  >
                    {isErrorStage ? 'CRC-8 ERROR' : step.label}
                  </div>
                );
              })}
            </div>

            <div className="hw-recessed rounded-[4px] p-2.5">
              <div className="mb-1 flex items-center justify-between font-mono text-[9px] text-[#7C8290]">
                <span>LIVE BIT STREAM (64 SYMBOLS)</span>
                <span>
                  {telemetry && telemetry.expectedTotalBits > 0
                    ? `${telemetry.decodedBitCount}/${telemetry.expectedTotalBits}`
                    : '0xAB SYNC'}
                </span>
              </div>
              <div className="flex min-h-[22px] flex-wrap items-center gap-0.5 font-mono text-[11px]">
                {telemetry && telemetry.recentBits.length > 0 ? (
                  telemetry.recentBits.map((bit, idx) => (
                    <span
                      key={idx}
                      className={`inline-flex h-4 w-3.5 items-center justify-center rounded-[2px] text-[10px] font-semibold ${
                        bit === 1
                          ? 'bg-[#FF5500]/20 text-[#FF5500]'
                          : 'bg-[#17191E] text-[#F3F4F6]'
                      }`}
                    >
                      {bit}
                    </span>
                  ))
                ) : (
                  <span className="text-[#525866]">
                    _ _ _ _ _ _ _ _ · awaiting carrier lock
                  </span>
                )}
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* Decoded Acoustic Packet Feed */}
      <div className="flex-1 bg-[#0A0B0D] p-4 sm:p-5">
        <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <ShieldCheck className="h-4 w-4 text-[#10B981]" />
            <div>
              <h3 className="text-xs font-semibold uppercase tracking-wider text-[#F3F4F6]">
                Decoded Acoustic Packet Feed
              </h3>
              <p className="font-mono text-[11px] text-[#7C8290]">
                {history.length} total · {verifiedCount} verified · {repairedTotal} bit(s) auto-repaired by Hamming FEC
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={history.length === 0}
              onClick={() =>
                triggerFileDownload(
                  exportHistoryToJson(history),
                  `sonicdrop-packets-${Date.now()}.json`,
                  'application/json'
                )
              }
              className="inline-flex items-center gap-1.5 rounded-[5px] border border-[#23262E] bg-[#17191E] px-2.5 py-1.5 font-mono text-xs text-[#F3F4F6] transition-colors hover:border-[#363B47] disabled:opacity-40"
            >
              <Download className="h-3.5 w-3.5 text-[#7C8290]" />
              Export JSON
            </button>
            <button
              type="button"
              disabled={history.length === 0}
              onClick={() =>
                triggerFileDownload(
                  exportHistoryToCsv(history),
                  `sonicdrop-packets-${Date.now()}.csv`,
                  'text/csv'
                )
              }
              className="inline-flex items-center gap-1.5 rounded-[5px] border border-[#23262E] bg-[#17191E] px-2.5 py-1.5 font-mono text-xs text-[#F3F4F6] transition-colors hover:border-[#363B47] disabled:opacity-40"
            >
              <Download className="h-3.5 w-3.5 text-[#7C8290]" />
              Export CSV
            </button>
            {history.length > 0 && (
              <button
                type="button"
                onClick={() => setHistory([])}
                className="inline-flex items-center gap-1 rounded-[5px] border border-[#23262E] bg-[#111215] px-2.5 py-1.5 font-mono text-xs text-[#7C8290] transition-colors hover:text-[#EF4444]"
              >
                <Trash2 className="h-3.5 w-3.5" />
                Clear
              </button>
            )}
          </div>
        </div>

        {history.length === 0 ? (
          <div className="hw-recessed rounded-[6px] p-8 text-center">
            <p className="font-mono text-xs text-[#7C8290]">
              No acoustic packets captured yet. Start the receiver above and transmit from another device — or test single-device X25519 + SAS handshakes in the{' '}
              <span className="text-[#F3F4F6]">Noise Lab</span>.
            </p>
          </div>
        ) : (
          <div className="space-y-3">
            {history.map((record) => (
              <SmartPayloadCard
                key={record.id}
                record={record}
                onUnlockPacket={handleUnlockPacket}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
