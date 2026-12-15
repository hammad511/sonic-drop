import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  FlaskConical,
  KeyRound,
  Lock,
  Play,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  Square,
  Trash2,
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
import {
  buildEcdhDataFlagsByte,
  decodeFrame,
  encodeEcdhDataFrame,
  encodeEcdhInitFrame,
  encodeEcdhReplyFrame,
  encodeFrame,
  formatHex,
  parseEcdhDataPayload,
  parseEcdhHandshakePayload,
} from '../audio/protocol';
import type {
  ReceivedPacketEvent,
  ReceiverTelemetry,
} from '../audio/receiver';
import type { TransmitProgress } from '../audio/transmitter';
import {
  EcdhSession,
  verifySasMatch,
  type SasVerification,
} from '../crypto/ecdhSession';
import type { PacketHistoryRecord } from '../utils/payloadParser';
import { SmartPayloadCard } from './SmartPayloadCard';
import { SpectrumVisualizer } from './SpectrumVisualizer';

interface LoopbackLabProps {
  band: CarrierBandId;
  speed: SymbolSpeedId;
  onSampleRateDetected: (rate: number) => void;
}

interface EcdhSimState {
  mitmSimulated: boolean;
  sessionIdHex: string;
  aliceSas: SasVerification;
  bobSas: SasVerification;
  sasMatched: boolean;
  handshakeFecRepairedBits: number;
  lastCapturedFrameBytes: Uint8Array | null;
  lastCounter: number;
  decryptedMessage: string | null;
  replayTestStatus: { blocked: boolean; detail: string } | null;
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
  const telemetryRef = useRef<ReceiverTelemetry | null>(null);
  const lastUiTelemetryAt = useRef<number>(0);
  const [txProgress, setTxProgress] = useState<TransmitProgress | null>(null);
  const [loopbackHistory, setLoopbackHistory] = useState<PacketHistoryRecord[]>(
    []
  );
  const [stressResult, setStressResult] = useState<{
    mode: 'single-bit-scattered' | 'double-bit-burst';
    result: SyntheticStressTestResult;
  } | null>(null);

  // X25519 + SAS + Replay Simulator state (RAM-only)
  const aliceRef = useRef<EcdhSession | null>(null);
  const bobRef = useRef<EcdhSession | null>(null);
  const [simulateMitm, setSimulateMitm] = useState(false);
  const [ecdhSim, setEcdhSim] = useState<EcdhSimState | null>(null);
  const [ecdhSimBusy, setEcdhSimBusy] = useState(false);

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
      aliceRef.current?.destroySession();
      bobRef.current?.destroySession();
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
      packetType: result.flags.packetType,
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
      telemetryRef.current = null;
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

  // X25519 + 4-Emoji SAS Handshake Simulator (Alice -> Acoustic Framing/FEC -> Bob -> Alice)
  const handleRunX25519HandshakeSim = async () => {
    setEcdhSimBusy(true);
    aliceRef.current?.destroySession();
    bobRef.current?.destroySession();

    try {
      const alice = await EcdhSession.createInitiator();
      const initFrame = encodeEcdhInitFrame(
        alice.getOwnPublicKeyRaw(),
        alice.getSessionId()
      );

      // Inject 1 acoustic echo bit-flip into ECDH_INIT to verify Hamming(7,4) repairs handshake frames
      const noisyInitBytes = new Uint8Array(initFrame.bytes);
      noisyInitBytes[5] ^= 0b0010_0000;
      const decodedInit = decodeFrame(noisyInitBytes);
      if (!decodedInit.valid) {
        throw new Error(decodedInit.error ?? 'ECDH_INIT decode failed');
      }
      const parsedInit = parseEcdhHandshakePayload(decodedInit.payloadBytes);
      if (!parsedInit) throw new Error('Invalid ECDH_INIT payload');

      let bobIncomingPub = parsedInit.publicKey;
      let eveForAlice: EcdhSession | null = null;
      if (simulateMitm) {
        // Eve substitutes her own ephemeral X25519 key mid-air
        eveForAlice = await EcdhSession.createInitiator();
        bobIncomingPub = eveForAlice.getOwnPublicKeyRaw();
      }

      const bob = await EcdhSession.createResponder(
        bobIncomingPub,
        parsedInit.sessionId
      );

      const replyPubForAlice =
        simulateMitm && eveForAlice
          ? eveForAlice.getOwnPublicKeyRaw()
          : bob.getOwnPublicKeyRaw();
      const replyFrame = encodeEcdhReplyFrame(
        replyPubForAlice,
        bob.getSessionId()
      );

      // Inject 1 acoustic echo bit-flip into ECDH_REPLY as well
      const noisyReplyBytes = new Uint8Array(replyFrame.bytes);
      noisyReplyBytes[10] ^= 0b0000_0100;
      const decodedReply = decodeFrame(noisyReplyBytes);
      if (!decodedReply.valid) {
        throw new Error(decodedReply.error ?? 'ECDH_REPLY decode failed');
      }
      const parsedReply = parseEcdhHandshakePayload(decodedReply.payloadBytes);
      if (!parsedReply) throw new Error('Invalid ECDH_REPLY payload');

      const aliceSas = await alice.completeHandshake(
        parsedReply.publicKey,
        parsedReply.sessionId
      );
      const bobSas = bob.getSas()!;
      const matched = verifySasMatch(aliceSas, bobSas);

      if (matched) {
        alice.confirmSasMatch();
        bob.confirmSasMatch();
        aliceRef.current = alice;
        bobRef.current = bob;
      } else {
        alice.abortMitm();
        bob.abortMitm();
        aliceRef.current = null;
        bobRef.current = null;
      }
      eveForAlice?.destroySession();

      setEcdhSim({
        mitmSimulated: simulateMitm,
        sessionIdHex: alice.getSnapshot().sessionIdHex || parsedInit.sessionId.reduce((a, b) => a + b.toString(16).toUpperCase().padStart(2, '0'), ''),
        aliceSas,
        bobSas,
        sasMatched: matched,
        handshakeFecRepairedBits:
          decodedInit.repairedBits + decodedReply.repairedBits,
        lastCapturedFrameBytes: null,
        lastCounter: 0,
        decryptedMessage: null,
        replayTestStatus: null,
      });
    } catch (err) {
      console.error(err);
    } finally {
      setEcdhSimBusy(false);
    }
  };

  const handleSendE2eeSimMessage = async () => {
    const alice = aliceRef.current;
    const bob = bobRef.current;
    if (!alice || !bob || !ecdhSim) return;

    const flagsByte = buildEcdhDataFlagsByte({ payloadKind: 'text' });
    const plainBytes = new TextEncoder().encode(testPayload);
    const sealed = await alice.encryptMessage(plainBytes, flagsByte);
    const dataFrame = encodeEcdhDataFrame(
      sealed.messageCounter,
      sealed.iv,
      sealed.ciphertext,
      { payloadKind: 'text' }
    );

    // Optionally stream live over the virtual noisy Web Audio bus if powered on
    if (busActive && labRef.current) {
      void labRef.current.transmitThroughBus(dataFrame, band, speed).catch(() => undefined);
    }

    // Decode via full Hamming(7,4) + CRC-8 pipeline with 1 injected acoustic flip
    const noisyData = new Uint8Array(dataFrame.bytes);
    noisyData[8] ^= 0b0001_0000;
    const decoded = decodeFrame(noisyData);
    if (!decoded.valid) return;

    const parsedData = parseEcdhDataPayload(decoded.payloadBytes);
    if (!parsedData) return;

    const decryptedBytes = await bob.decryptMessage(
      parsedData.messageCounter,
      parsedData.iv,
      parsedData.ciphertext,
      decoded.flagsByte
    );
    const decryptedText = new TextDecoder().decode(decryptedBytes);

    setEcdhSim((prev) =>
      prev
        ? {
            ...prev,
            lastCapturedFrameBytes: new Uint8Array(dataFrame.bytes),
            lastCounter: parsedData.messageCounter,
            decryptedMessage: decryptedText,
            replayTestStatus: null,
          }
        : null
    );
  };

  const handleTestReplayAttack = async () => {
    const bob = bobRef.current;
    if (!bob || !ecdhSim?.lastCapturedFrameBytes) return;

    const decoded = decodeFrame(ecdhSim.lastCapturedFrameBytes);
    const parsedData = parseEcdhDataPayload(decoded.payloadBytes);
    if (!parsedData) return;

    try {
      await bob.decryptMessage(
        parsedData.messageCounter,
        parsedData.iv,
        parsedData.ciphertext,
        decoded.flagsByte
      );
      setEcdhSim((prev) =>
        prev
          ? {
              ...prev,
              replayTestStatus: {
                blocked: false,
                detail: 'UNEXPECTED: Replay was accepted.',
              },
            }
          : null
      );
    } catch (err) {
      setEcdhSim((prev) =>
        prev
          ? {
              ...prev,
              replayTestStatus: {
                blocked: true,
                detail:
                  err instanceof Error
                    ? err.message
                    : 'Replay attack blocked by monotonic counter.',
              },
            }
          : null
      );
    }
  };

  const handleWipeSimSessions = () => {
    aliceRef.current?.destroySession();
    bobRef.current?.destroySession();
    aliceRef.current = null;
    bobRef.current = null;
    setEcdhSim(null);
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

      {/* v2.0.0 X25519 + 4-Emoji SAS + Replay Guard End-to-End Loopback Simulator */}
      <div className="border-b border-[#23262E] bg-[#111215] p-4 sm:p-5">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#23262E] pb-3">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-[5px] border border-[#23262E] bg-[#17191E] text-[#FF5500]">
              <KeyRound className="h-4 w-4" />
            </div>
            <div>
              <h3 className="text-xs font-semibold uppercase tracking-wider text-[#F3F4F6]">
                Test X25519 + SAS Handshake &amp; Replay Guard (Alice ↔ Bob)
              </h3>
              <p className="font-mono text-[11px] text-[#7C8290]">
                Single-device end-to-end key exchange through Hamming FEC + CRC-8, 4-Emoji SAS check, AES-256-GCM sealing, and replay attack rejection
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <label className="inline-flex cursor-pointer items-center gap-2 rounded-[5px] border border-[#23262E] bg-[#17191E] px-3 py-1.5 font-mono text-[11px] text-[#F3F4F6]">
              <input
                type="checkbox"
                checked={simulateMitm}
                onChange={(e) => setSimulateMitm(e.target.checked)}
                className="h-3.5 w-3.5 accent-[#EF4444]"
              />
              Simulate MITM Key Swap
            </label>

            <button
              type="button"
              onClick={() => void handleRunX25519HandshakeSim()}
              disabled={ecdhSimBusy}
              className="inline-flex items-center gap-1.5 rounded-[5px] bg-[#FF5500] px-3.5 py-1.5 font-mono text-xs font-bold text-[#0A0B0D] transition-colors hover:bg-[#FF6A1A] disabled:opacity-50"
            >
              <KeyRound className="h-3.5 w-3.5" />
              {ecdhSimBusy ? 'Running...' : 'Test X25519 + SAS Handshake'}
            </button>

            {ecdhSim && (
              <button
                type="button"
                onClick={handleWipeSimSessions}
                className="inline-flex items-center gap-1 rounded-[5px] border border-[#23262E] bg-[#17191E] px-2.5 py-1.5 font-mono text-xs text-[#7C8290] hover:text-[#EF4444]"
              >
                <Trash2 className="h-3.5 w-3.5" />
                Wipe Keys
              </button>
            )}
          </div>
        </div>

        {ecdhSim ? (
          <div className="mt-4 space-y-3">
            {/* Alice vs Bob 4-Emoji SAS Comparison */}
            <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
              <div className="hw-recessed rounded-[5px] p-3">
                <div className="mb-2 flex items-center justify-between font-mono text-[10px]">
                  <span className="font-semibold text-[#F3F4F6]">
                    ALICE (INITIATOR) — 4-EMOJI SAS
                  </span>
                  <span className="text-[#7C8290]">
                    SHA256 0x{ecdhSim.aliceSas.digestHex}
                  </span>
                </div>
                <div className="grid grid-cols-4 gap-1.5">
                  {ecdhSim.aliceSas.emojis.map((e, i) => (
                    <div
                      key={i}
                      className="flex flex-col items-center rounded-[4px] border border-[#23262E] bg-[#111215] py-2"
                    >
                      <span className="text-xl">{e.emoji}</span>
                      <span className="mt-1 font-mono text-[10px] text-[#F3F4F6]">
                        {e.label}
                      </span>
                    </div>
                  ))}
                </div>
              </div>

              <div className="hw-recessed rounded-[5px] p-3">
                <div className="mb-2 flex items-center justify-between font-mono text-[10px]">
                  <span className="font-semibold text-[#F3F4F6]">
                    BOB (RESPONDER) — 4-EMOJI SAS
                  </span>
                  <span className="text-[#7C8290]">
                    SHA256 0x{ecdhSim.bobSas.digestHex}
                  </span>
                </div>
                <div className="grid grid-cols-4 gap-1.5">
                  {ecdhSim.bobSas.emojis.map((e, i) => (
                    <div
                      key={i}
                      className="flex flex-col items-center rounded-[4px] border border-[#23262E] bg-[#111215] py-2"
                    >
                      <span className="text-xl">{e.emoji}</span>
                      <span className="mt-1 font-mono text-[10px] text-[#F3F4F6]">
                        {e.label}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            </div>

            {/* Verdict + E2EE Send / Replay Attack Controls */}
            <div
              className={`flex flex-wrap items-center justify-between gap-3 rounded-[5px] border px-3.5 py-2.5 font-mono text-xs ${
                ecdhSim.sasMatched
                  ? 'border-[#10B981]/50 bg-[#10B981]/10'
                  : 'border-[#EF4444]/50 bg-[#EF4444]/10'
              }`}
            >
              <div className="flex items-center gap-2">
                {ecdhSim.sasMatched ? (
                  <>
                    <CheckCircle2 className="h-4 w-4 text-[#10B981]" />
                    <span className="font-semibold text-[#10B981]">
                      SAS MATCH VERIFIED · SID 0x{ecdhSim.sessionIdHex} · FEC REPAIRED{' '}
                      {ecdhSim.handshakeFecRepairedBits} HANDSHAKE BITS
                    </span>
                  </>
                ) : (
                  <>
                    <AlertTriangle className="h-4 w-4 text-[#EF4444]" />
                    <span className="font-semibold text-[#EF4444]">
                      MITM DETECTED — 4-EMOJI SAS MISMATCH! KEYS AUTOMATICALLY ZEROIZED.
                    </span>
                  </>
                )}
              </div>

              {ecdhSim.sasMatched && (
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => void handleSendE2eeSimMessage()}
                    className="inline-flex items-center gap-1.5 rounded-[4px] bg-[#10B981] px-3 py-1.5 font-mono text-[11px] font-bold text-[#0A0B0D] hover:bg-[#0EA472]"
                  >
                    <Lock className="h-3 w-3" />
                    Send E2EE Message (MSG #{ecdhSim.lastCounter + 1})
                  </button>
                  <button
                    type="button"
                    disabled={!ecdhSim.lastCapturedFrameBytes}
                    onClick={() => void handleTestReplayAttack()}
                    className="inline-flex items-center gap-1.5 rounded-[4px] border border-[#EF4444]/60 bg-[#EF4444]/15 px-3 py-1.5 font-mono text-[11px] font-semibold text-[#EF4444] hover:bg-[#EF4444]/25 disabled:opacity-40"
                  >
                    <RotateCcw className="h-3 w-3" />
                    Test Replay Attack
                  </button>
                </div>
              )}
            </div>

            {ecdhSim.decryptedMessage && (
              <div className="hw-recessed rounded-[5px] p-3 font-mono text-xs">
                <div className="text-[10px] text-[#10B981]">
                  BOB DECRYPTED ECDH_DATA (MSG #{ecdhSim.lastCounter} · AES-256-GCM AAD VERIFIED):
                </div>
                <div className="mt-1 break-all text-[#F3F4F6]">
                  {ecdhSim.decryptedMessage}
                </div>
              </div>
            )}

            {ecdhSim.replayTestStatus && (
              <div
                className={`rounded-[5px] border px-3 py-2 font-mono text-xs ${
                  ecdhSim.replayTestStatus.blocked
                    ? 'border-[#10B981]/50 bg-[#10B981]/10 text-[#10B981]'
                    : 'border-[#EF4444]/50 bg-[#EF4444]/10 text-[#EF4444]'
                }`}
              >
                <strong>
                  {ecdhSim.replayTestStatus.blocked
                    ? 'PASS — REPLAY GUARD BLOCKED REPLAYED FRAME: '
                    : 'FAIL: '}
                </strong>
                {ecdhSim.replayTestStatus.detail}
              </div>
            )}
          </div>
        ) : (
          <div className="hw-recessed mt-3 rounded-[5px] p-3 font-mono text-[11px] text-[#7C8290]">
            Click &ldquo;Test X25519 + SAS Handshake&rdquo; to execute an ephemeral Alice ↔ Bob X25519 ECDH exchange over Hamming FEC + CRC-8 framing, verify matching 4-Emoji SAS (or toggle MITM Key Swap to force a mismatch), seal an AES-256-GCM packet, and test replay rejection.
          </div>
        )}
      </div>

      {/* Live Loopback Spectrum */}
      <div className="border-b border-[#23262E] bg-[#0A0B0D] p-4">
        <SpectrumVisualizer
          band={band}
          telemetryRef={telemetryRef}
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
