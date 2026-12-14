import { useEffect, useMemo, useRef, useState } from 'react';
import {
  CheckCircle2,
  ChevronDown,
  Lock,
  Radio,
  Repeat,
  Send,
  ShieldAlert,
  Square,
  Volume2,
} from 'lucide-react';
import {
  CARRIER_BANDS,
  PROTOCOL_CONSTANTS,
  SYMBOL_SPEEDS,
  type CarrierBandId,
  type PayloadKind,
  type SymbolSpeedId,
} from '../audio/config';
import {
  encodeFrame,
  formatBinary,
  type EncodedFrame,
} from '../audio/protocol';
import {
  transmitWithAckHandshake,
  type HandshakeStatusEvent,
} from '../audio/handshake';
import {
  estimateTransmissionDurationMs,
  transmitFrame,
  type TransmitProgress,
} from '../audio/transmitter';
import { CRYPTO_OVERHEAD_BYTES, encryptPayload } from '../utils/crypto';
import {
  buildWifiString,
  parseWifiString,
  SENDER_PRESETS,
  type SenderPreset,
} from '../utils/payloadParser';

interface TransmitConsoleProps {
  band: CarrierBandId;
  speed: SymbolSpeedId;
  onTransmitStateChange: (active: boolean) => void;
}

const PAYLOAD_TYPES: readonly { id: PayloadKind; label: string }[] = [
  { id: 'text', label: 'Text' },
  { id: 'url', label: 'URL' },
  { id: 'wifi', label: 'Wi-Fi' },
  { id: 'code', label: 'Code' },
];

type FrameFieldCategory = 'preamble' | 'flags' | 'length' | 'data' | 'fec' | 'crc';

interface InspectedByte {
  offset: number;
  value: number;
  field: string;
  category: FrameFieldCategory;
}

function getByteMetadata(
  offset: number,
  value: number,
  frame: EncodedFrame
): InspectedByte {
  const payloadEnd = 3 + frame.lengthByte;
  const fecEnd = payloadEnd + frame.fecParityBytes.length;

  if (offset === 0) {
    return { offset, value, field: 'SYNC PREAMBLE', category: 'preamble' };
  }
  if (offset === 1) {
    return { offset, value, field: 'CONTROL FLAGS', category: 'flags' };
  }
  if (offset === 2) {
    return { offset, value, field: 'PAYLOAD LENGTH', category: 'length' };
  }
  if (offset < payloadEnd) {
    return {
      offset,
      value,
      field: `PAYLOAD DATA [${offset - 3}]`,
      category: 'data',
    };
  }
  if (offset < fecEnd) {
    return {
      offset,
      value,
      field: `HAMMING(7,4) FEC [${offset - payloadEnd}]`,
      category: 'fec',
    };
  }
  return { offset, value, field: 'CRC-8 CHECKSUM', category: 'crc' };
}

const UNDERLINE_BY_CATEGORY: Record<FrameFieldCategory, string> = {
  preamble: 'border-b-2 border-[#FF5500]',
  flags: 'border-b-2 border-[#7C8290]',
  length: 'border-b-2 border-[#525866]',
  data: 'border-b border-[#363B47]',
  fec: 'border-b border-dashed border-[#4B5563]',
  crc: 'border-b-2 border-[#10B981]',
};

export function TransmitConsole({
  band,
  speed,
  onTransmitStateChange,
}: TransmitConsoleProps) {
  const [payloadKind, setPayloadKind] = useState<PayloadKind>('url');
  const [textInput, setTextInput] = useState(
    'https://github.com/sonicdrop/sonicdrop-airgap'
  );

  // Structured Wi-Fi helper state
  const [wifiSsid, setWifiSsid] = useState('StudioLab_5G');
  const [wifiPass, setWifiPass] = useState('AirGap-9421!');
  const [wifiSec, setWifiSec] = useState<'WPA' | 'WPA2' | 'WEP' | 'nopass'>('WPA');

  // Security & transmission options
  const [enableEncryption, setEnableEncryption] = useState(false);
  const [pin, setPin] = useState('');
  const [requireAck, setRequireAck] = useState(false);
  const [repeatLoop, setRepeatLoop] = useState(false);
  const [volume, setVolume] = useState(0.75);
  const [sampleMenuOpen, setSampleMenuOpen] = useState(false);
  const [hoveredOffset, setHoveredOffset] = useState<number | null>(null);

  // Live transmission state
  const [isTransmitting, setIsTransmitting] = useState(false);
  const [progress, setProgress] = useState<TransmitProgress | null>(null);
  const [handshakeStatus, setHandshakeStatus] = useState<HandshakeStatusEvent | null>(
    null
  );
  const [txError, setTxError] = useState<string | null>(null);
  const [previewFrame, setPreviewFrame] = useState<EncodedFrame | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const sampleMenuRef = useRef<HTMLDivElement | null>(null);

  const activePayloadString = useMemo(() => {
    if (payloadKind === 'wifi') {
      return buildWifiString(wifiSsid, wifiPass, wifiSec);
    }
    return textInput;
  }, [payloadKind, textInput, wifiSsid, wifiPass, wifiSec]);

  useEffect(() => {
    const handleOutside = (e: MouseEvent) => {
      if (
        sampleMenuRef.current &&
        !sampleMenuRef.current.contains(e.target as Node)
      ) {
        setSampleMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', handleOutside);
    return () => document.removeEventListener('mousedown', handleOutside);
  }, []);

  // Build live frame preview before transmission
  useEffect(() => {
    let cancelled = false;
    const rawBytes = new TextEncoder().encode(activePayloadString);

    const buildPreview = async () => {
      try {
        setPreviewError(null);
        if (rawBytes.length === 0) {
          setPreviewFrame(null);
          return;
        }

        let payloadForFrame: Uint8Array = rawBytes;
        if (enableEncryption) {
          if (!pin.trim()) {
            const estLen = rawBytes.length + CRYPTO_OVERHEAD_BYTES;
            if (estLen > PROTOCOL_CONSTANTS.MAX_PAYLOAD_BYTES) {
              setPreviewFrame(null);
              setPreviewError(
                `Encrypted payload (${estLen} B) exceeds 255-byte frame limit.`
              );
              return;
            }
            const placeholder = new Uint8Array(estLen);
            const frame = encodeFrame(placeholder, {
              encrypted: true,
              ackRequest: requireAck && !repeatLoop,
              enableCompression: false,
              payloadKind,
            });
            if (!cancelled) setPreviewFrame(frame);
            return;
          }
          payloadForFrame = await encryptPayload(rawBytes, pin);
        }

        const frame = encodeFrame(payloadForFrame, {
          encrypted: enableEncryption,
          ackRequest: requireAck && !repeatLoop,
          enableCompression: !enableEncryption,
          payloadKind,
        });
        if (!cancelled) {
          setPreviewFrame(frame);
        }
      } catch (err) {
        if (!cancelled) {
          setPreviewFrame(null);
          setPreviewError(err instanceof Error ? err.message : 'Frame encoding error.');
        }
      }
    };

    const timer = window.setTimeout(() => {
      void buildPreview();
    }, 100);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [activePayloadString, enableEncryption, pin, requireAck, repeatLoop, payloadKind]);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  const applyPreset = (preset: SenderPreset) => {
    setPayloadKind(preset.kind);
    if (preset.kind === 'wifi') {
      const parsed = parseWifiString(preset.content);
      if (parsed) {
        setWifiSsid(parsed.ssid);
        setWifiPass(parsed.password);
        setWifiSec(
          parsed.security === 'WPA2' ||
            parsed.security === 'WEP' ||
            parsed.security === 'nopass'
            ? parsed.security
            : 'WPA'
        );
      }
    } else {
      setTextInput(preset.content);
    }

    setEnableEncryption(Boolean(preset.enableEncryption));
    setPin(preset.defaultPin ?? '');
    setRequireAck(Boolean(preset.requireAck));
    if (preset.requireAck) setRepeatLoop(false);
    setSampleMenuOpen(false);
    setTxError(null);
    setHandshakeStatus(null);
  };

  const handleToggleAck = () => {
    setRequireAck((prev) => {
      const next = !prev;
      if (next) setRepeatLoop(false);
      return next;
    });
  };

  const handleToggleRepeat = () => {
    setRepeatLoop((prev) => {
      const next = !prev;
      if (next) setRequireAck(false);
      return next;
    });
  };

  const handleTransmit = async () => {
    setTxError(null);
    setHandshakeStatus(null);

    if (!activePayloadString.trim()) {
      setTxError('Enter a payload before transmitting.');
      return;
    }
    if (enableEncryption && !pin.trim()) {
      setTxError('Enter a PIN or passphrase to encrypt this payload.');
      return;
    }

    const controller = new AbortController();
    abortRef.current = controller;
    setIsTransmitting(true);
    onTransmitStateChange(true);
    setProgress(null);

    try {
      const rawBytes = new TextEncoder().encode(activePayloadString);
      const wireInput = enableEncryption
        ? await encryptPayload(rawBytes, pin)
        : rawBytes;

      const frame = encodeFrame(wireInput, {
        encrypted: enableEncryption,
        ackRequest: requireAck && !repeatLoop,
        enableCompression: !enableEncryption,
        payloadKind,
      });

      setPreviewFrame(frame);

      if (requireAck && !repeatLoop) {
        await transmitWithAckHandshake(
          frame,
          {
            band,
            speed,
            volume,
            signal: controller.signal,
            onProgress: (p) => setProgress(p),
          },
          (status) => setHandshakeStatus(status)
        );
      } else {
        await transmitFrame(frame, {
          band,
          speed,
          volume,
          repeatLoop,
          repeatPauseMs: 1800,
          signal: controller.signal,
          onProgress: (p) => setProgress(p),
        });
      }
    } catch (err) {
      if (!(err instanceof DOMException && err.name === 'AbortError')) {
        setTxError(err instanceof Error ? err.message : 'Transmission failed.');
      }
    } finally {
      setIsTransmitting(false);
      onTransmitStateChange(false);
      abortRef.current = null;
    }
  };

  const handleAbort = () => {
    abortRef.current?.abort();
  };

  const bandCfg = CARRIER_BANDS[band];
  const speedCfg = SYMBOL_SPEEDS[speed];
  const estDurationSec = previewFrame
    ? (estimateTransmissionDurationMs(previewFrame.bits.length, speed) / 1000).toFixed(1)
    : '0.0';

  const hoveredByte = useMemo(() => {
    if (!previewFrame || hoveredOffset === null) return null;
    if (hoveredOffset < 0 || hoveredOffset >= previewFrame.bytes.length) return null;
    return getByteMetadata(
      hoveredOffset,
      previewFrame.bytes[hoveredOffset],
      previewFrame
    );
  }, [previewFrame, hoveredOffset]);

  // Chunk bytes into 16-column rows for Saleae / Wireshark-style matrix
  const byteRows = useMemo(() => {
    if (!previewFrame) return [];
    const rows: { baseOffset: number; bytes: number[] }[] = [];
    for (let i = 0; i < previewFrame.bytes.length; i += 16) {
      rows.push({
        baseOffset: i,
        bytes: Array.from(previewFrame.bytes.slice(i, i + 16)),
      });
    }
    return rows;
  }, [previewFrame]);

  const totalBytes = previewFrame?.bytes.length ?? 0;

  return (
    <div className="grid flex-1 grid-cols-1 border-b border-[#23262E] lg:grid-cols-12">
      {/* LEFT PANE: Tactile Transmit Console */}
      <div className="flex flex-col justify-between border-b border-[#23262E] bg-[#111215] p-4 sm:p-5 lg:col-span-6 lg:border-r lg:border-b-0">
        <div className="space-y-4">
          {/* Merged Single Segmented Bar + Insert Sample Dropdown */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div
              className="flex items-center rounded-[6px] border border-[#23262E] bg-[#0A0B0D] p-0.5"
              role="tablist"
              aria-label="Payload format"
            >
              {PAYLOAD_TYPES.map(({ id, label }) => {
                const active = payloadKind === id;
                return (
                  <button
                    key={id}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    onClick={() => setPayloadKind(id)}
                    className={`rounded-[4px] px-3 py-1 text-xs font-medium transition-colors ${
                      active
                        ? 'bg-[#17191E] text-[#F3F4F6] ring-1 ring-[#363B47]'
                        : 'text-[#7C8290] hover:text-[#F3F4F6]'
                    }`}
                  >
                    {label}
                  </button>
                );
              })}
            </div>

            <div className="relative" ref={sampleMenuRef}>
              <button
                type="button"
                onClick={() => setSampleMenuOpen((o) => !o)}
                className="inline-flex items-center gap-1.5 rounded-[5px] border border-[#23262E] bg-[#17191E] px-2.5 py-1.5 text-xs font-medium text-[#F3F4F6] transition-colors hover:border-[#363B47]"
              >
                <span>Insert Sample</span>
                <ChevronDown className="h-3.5 w-3.5 text-[#7C8290]" />
              </button>

              {sampleMenuOpen && (
                <div className="absolute right-0 z-20 mt-1 w-60 rounded-[6px] border border-[#23262E] bg-[#17191E] py-1 shadow-xl">
                  {SENDER_PRESETS.map((preset) => (
                    <button
                      key={preset.id}
                      type="button"
                      onClick={() => applyPreset(preset)}
                      className="flex w-full items-center justify-between px-3 py-2 text-left text-xs text-[#F3F4F6] transition-colors hover:bg-[#23262E]"
                    >
                      <span>{preset.label}</span>
                      <span className="font-mono text-[10px] text-[#7C8290]">
                        {preset.badge}
                      </span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>

          {/* Recessed Terminal Payload Editor */}
          {payloadKind === 'wifi' ? (
            <div className="hw-recessed space-y-3 rounded-[6px] p-3.5">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <label className="mb-1 block font-mono text-[10px] uppercase tracking-wider text-[#7C8290]">
                    Network SSID
                  </label>
                  <input
                    type="text"
                    value={wifiSsid}
                    onChange={(e) => setWifiSsid(e.target.value)}
                    placeholder="Network Name"
                    className="w-full rounded-[4px] border border-[#23262E] bg-[#111215] px-2.5 py-1.5 font-mono text-xs text-[#F3F4F6] focus:border-[#FF5500] focus:outline-none"
                  />
                </div>
                <div>
                  <label className="mb-1 block font-mono text-[10px] uppercase tracking-wider text-[#7C8290]">
                    Security
                  </label>
                  <select
                    value={wifiSec}
                    onChange={(e) =>
                      setWifiSec(e.target.value as 'WPA' | 'WPA2' | 'WEP' | 'nopass')
                    }
                    className="w-full rounded-[4px] border border-[#23262E] bg-[#111215] px-2.5 py-1.5 font-mono text-xs text-[#F3F4F6] focus:border-[#FF5500] focus:outline-none"
                  >
                    <option value="WPA">WPA / WPA2</option>
                    <option value="WPA2">WPA2</option>
                    <option value="WEP">WEP</option>
                    <option value="nopass">Open (nopass)</option>
                  </select>
                </div>
              </div>
              <div>
                <label className="mb-1 block font-mono text-[10px] uppercase tracking-wider text-[#7C8290]">
                  Passphrase
                </label>
                <input
                  type="text"
                  value={wifiPass}
                  onChange={(e) => setWifiPass(e.target.value)}
                  placeholder="Passphrase"
                  className="w-full rounded-[4px] border border-[#23262E] bg-[#111215] px-2.5 py-1.5 font-mono text-xs text-[#F3F4F6] focus:border-[#FF5500] focus:outline-none"
                />
              </div>
              <div className="border-t border-[#23262E] pt-2 font-mono text-[11px] text-[#7C8290]">
                WIRE: <span className="text-[#F3F4F6]">{activePayloadString}</span>
              </div>
            </div>
          ) : (
            <div className="hw-recessed rounded-[6px] p-3">
              <textarea
                rows={5}
                value={textInput}
                onChange={(e) => setTextInput(e.target.value)}
                placeholder={
                  payloadKind === 'url'
                    ? 'https://example.com/resource'
                    : payloadKind === 'code'
                      ? 'const snr = (s, n) => +(s - n).toFixed(1);'
                      : 'Enter text, OTP token, or vCard payload...'
                }
                className="w-full resize-none bg-transparent font-mono text-xs leading-relaxed text-[#F3F4F6] placeholder-[#525866] focus:outline-none"
              />
            </div>
          )}

          {/* Crisp Telemetry & Encoding Strip (Fixed Negative Compression Display) */}
          <div className="flex flex-wrap items-center justify-between gap-2 border-y border-[#23262E] py-2 font-mono text-[11px] text-[#7C8290]">
            <div className="flex flex-wrap items-center gap-3">
              <span>
                Payload:{' '}
                <strong className={previewError ? 'text-[#EF4444]' : 'text-[#F3F4F6]'}>
                  {previewFrame?.lengthByte ?? 0} / {PROTOCOL_CONSTANTS.MAX_PAYLOAD_BYTES} B
                </strong>
              </span>
              <span>
                Encoding:{' '}
                {previewFrame && previewFrame.compressionSavedBytes > 0 ? (
                  <strong className="text-[#F3F4F6]">
                    LZ ({previewFrame.compressionSavedBytes} B saved)
                  </strong>
                ) : (
                  <strong className="text-[#F3F4F6]">Raw (Uncompressed)</strong>
                )}
              </span>
            </div>
            <span>
              Wire:{' '}
              <strong className="text-[#F3F4F6]">
                {totalBytes} B ({previewFrame?.bits.length ?? 0} bits)
              </strong>
            </span>
          </div>

          {/* Inline Hardware Toggles */}
          <div className="space-y-2.5">
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
              <button
                type="button"
                onClick={() => setEnableEncryption((e) => !e)}
                className={`flex items-center justify-between rounded-[6px] border px-3 py-2 text-xs font-medium transition-colors ${
                  enableEncryption
                    ? 'border-[#FF5500] bg-[#FF5500]/10 text-[#F3F4F6]'
                    : 'border-[#23262E] bg-[#17191E] text-[#7C8290] hover:text-[#F3F4F6]'
                }`}
              >
                <span className="flex items-center gap-1.5">
                  <Lock className="h-3.5 w-3.5" />
                  AES-256 PIN Lock
                </span>
                <span className="font-mono text-[10px]">
                  {enableEncryption ? 'ON' : 'OFF'}
                </span>
              </button>

              <button
                type="button"
                onClick={handleToggleAck}
                className={`flex items-center justify-between rounded-[6px] border px-3 py-2 text-xs font-medium transition-colors ${
                  requireAck
                    ? 'border-[#FF5500] bg-[#FF5500]/10 text-[#F3F4F6]'
                    : 'border-[#23262E] bg-[#17191E] text-[#7C8290] hover:text-[#F3F4F6]'
                }`}
              >
                <span className="flex items-center gap-1.5">
                  <Radio className="h-3.5 w-3.5" />
                  Require ACK
                </span>
                <span className="font-mono text-[10px]">
                  {requireAck ? 'ON' : 'OFF'}
                </span>
              </button>

              <button
                type="button"
                onClick={handleToggleRepeat}
                className={`flex items-center justify-between rounded-[6px] border px-3 py-2 text-xs font-medium transition-colors ${
                  repeatLoop
                    ? 'border-[#FF5500] bg-[#FF5500]/10 text-[#F3F4F6]'
                    : 'border-[#23262E] bg-[#17191E] text-[#7C8290] hover:text-[#F3F4F6]'
                }`}
              >
                <span className="flex items-center gap-1.5">
                  <Repeat className="h-3.5 w-3.5" />
                  Loop Broadcast
                </span>
                <span className="font-mono text-[10px]">
                  {repeatLoop ? 'ON' : 'OFF'}
                </span>
              </button>
            </div>

            {/* Expandable AES-256 PIN Input */}
            {enableEncryption && (
              <div className="hw-recessed flex items-center gap-2 rounded-[6px] px-3 py-2">
                <Lock className="h-3.5 w-3.5 shrink-0 text-[#FF5500]" />
                <input
                  type="password"
                  value={pin}
                  onChange={(e) => setPin(e.target.value)}
                  placeholder="Enter shared AES-GCM-256 PIN or passphrase..."
                  className="w-full bg-transparent font-mono text-xs text-[#F3F4F6] placeholder-[#525866] focus:outline-none"
                />
                <span className="shrink-0 font-mono text-[10px] text-[#7C8290]">
                  +36 B
                </span>
              </div>
            )}
          </div>
        </div>

        {/* Bottom Hardware Output & Primary Signal Orange Trigger */}
        <div className="mt-5 space-y-3 border-t border-[#23262E] pt-4">
          <div className="flex items-center justify-between gap-4 font-mono text-[11px] text-[#7C8290]">
            <div className="flex items-center gap-2.5">
              <Volume2 className="h-3.5 w-3.5 text-[#7C8290]" />
              <span>OUTPUT GAIN</span>
              <input
                type="range"
                min={0.15}
                max={1}
                step={0.05}
                value={volume}
                onChange={(e) => setVolume(Number(e.target.value))}
                className="hw-slider w-28 sm:w-36"
                aria-label="Acoustic transmitter output volume"
              />
              <span className="text-[#F3F4F6]">{Math.round(volume * 100)}%</span>
            </div>
            <span>
              {bandCfg.shortName} · {speedCfg.bps} bps
            </span>
          </div>

          {isTransmitting ? (
            <button
              type="button"
              onClick={handleAbort}
              className="relative flex w-full items-center justify-between overflow-hidden rounded-[6px] border border-[#EF4444] bg-[#EF4444]/15 px-4 py-3 font-mono text-xs font-bold tracking-wider text-[#F3F4F6] transition-colors hover:bg-[#EF4444]/25"
            >
              <div
                className="absolute inset-y-0 left-0 bg-[#EF4444]/25 transition-all duration-75"
                style={{ width: `${Math.round((progress?.progress ?? 0) * 100)}%` }}
              />
              <span className="relative z-10 flex items-center gap-2">
                <Square className="h-3.5 w-3.5 fill-current text-[#EF4444]" />
                ABORT TRANSMISSION (CYCLE #{progress?.broadcastCycle ?? 1})
              </span>
              <span className="relative z-10 text-[#F3F4F6]">
                {progress
                  ? `${progress.bitIndex + 1}/${progress.totalBits} BITS · ${(progress.currentFreqHz / 1000).toFixed(1)} kHz`
                  : 'STARTING...'}
              </span>
            </button>
          ) : (
            <button
              type="button"
              onClick={handleTransmit}
              disabled={!previewFrame || Boolean(previewError)}
              className="flex w-full items-center justify-between rounded-[6px] bg-[#FF5500] px-4 py-3 font-mono text-xs font-bold tracking-wider text-[#0A0B0D] transition-colors hover:bg-[#FF6A1A] disabled:cursor-not-allowed disabled:opacity-40"
            >
              <span className="flex items-center gap-2">
                <Send className="h-3.5 w-3.5" />
                BROADCAST ACOUSTIC PACKET
              </span>
              <span>~{estDurationSec}s</span>
            </button>
          )}

          {(txError || previewError) && (
            <div className="flex items-center gap-2 rounded-[6px] border border-[#EF4444]/50 bg-[#EF4444]/10 px-3 py-2 font-mono text-xs text-[#EF4444]">
              <ShieldAlert className="h-4 w-4 shrink-0" />
              {txError ?? previewError}
            </div>
          )}

          {handshakeStatus && (
            <div
              className={`flex items-center justify-between gap-2 rounded-[6px] border px-3 py-2 font-mono text-xs ${
                handshakeStatus.state === 'ACK_CONFIRMED'
                  ? 'border-[#10B981]/50 bg-[#10B981]/10 text-[#10B981]'
                  : handshakeStatus.state === 'ACK_TIMEOUT'
                    ? 'border-[#EF4444]/50 bg-[#EF4444]/10 text-[#EF4444]'
                    : 'border-[#23262E] bg-[#17191E] text-[#F3F4F6]'
              }`}
            >
              <span className="flex items-center gap-2">
                {handshakeStatus.state === 'ACK_CONFIRMED' ? (
                  <CheckCircle2 className="h-3.5 w-3.5" />
                ) : (
                  <Radio className="h-3.5 w-3.5 animate-pulse text-[#FF5500]" />
                )}
                {handshakeStatus.message}
              </span>
              <span className="text-[10px] text-[#7C8290]">
                {handshakeStatus.attempt}/{handshakeStatus.maxAttempts}
              </span>
            </div>
          )}
        </div>
      </div>

      {/* RIGHT PANE: Saleae Logic / Wireshark-style Packet Frame Inspector */}
      <div className="flex flex-col justify-between bg-[#0A0B0D] p-4 sm:p-5 lg:col-span-6">
        <div className="space-y-4">
          <div className="flex items-center justify-between border-b border-[#23262E] pb-3">
            <div>
              <h2 className="text-xs font-semibold uppercase tracking-wider text-[#F3F4F6]">
                Packet Frame Analyzer
              </h2>
              <p className="mt-0.5 font-mono text-[11px] text-[#7C8290]">
                Hover any byte to inspect offset, field role, hex, and 8-bit binary
              </p>
            </div>
            <span className="font-mono text-[11px] text-[#7C8290]">
              {totalBytes} BYTES TOTAL
            </span>
          </div>

          {previewFrame ? (
            <>
              {/* Proportional Structural Byte-Map Bar */}
              <div className="space-y-1.5">
                <div className="flex h-6 w-full overflow-hidden rounded-[4px] border border-[#23262E] bg-[#111215] font-mono text-[10px] font-medium">
                  <div
                    className="flex items-center justify-center border-r border-[#0A0B0D] bg-[#FF5500] px-1.5 text-[#0A0B0D]"
                    style={{ width: `${Math.max(8, (1 / totalBytes) * 100)}%` }}
                    title="Sync Preamble (1B)"
                  >
                    PRE
                  </div>
                  <div
                    className="flex items-center justify-center border-r border-[#0A0B0D] bg-[#23262E] px-1 text-[#F3F4F6]"
                    style={{ width: `${Math.max(7, (1 / totalBytes) * 100)}%` }}
                    title="Control Flags (1B)"
                  >
                    FLG
                  </div>
                  <div
                    className="flex items-center justify-center border-r border-[#0A0B0D] bg-[#1C1F26] px-1 text-[#7C8290]"
                    style={{ width: `${Math.max(7, (1 / totalBytes) * 100)}%` }}
                    title="Payload Length (1B)"
                  >
                    LEN
                  </div>
                  <div
                    className="flex items-center justify-center border-r border-[#0A0B0D] bg-[#17191E] px-2 text-[#F3F4F6]"
                    style={{
                      width: `${Math.max(15, (previewFrame.lengthByte / totalBytes) * 100)}%`,
                    }}
                    title={`Payload Data (${previewFrame.lengthByte}B)`}
                  >
                    DATA · {previewFrame.lengthByte}B
                  </div>
                  <div
                    className="flex items-center justify-center border-r border-[#0A0B0D] bg-[#121419] px-2 text-[#7C8290]"
                    style={{
                      width: `${Math.max(
                        15,
                        (previewFrame.fecParityBytes.length / totalBytes) * 100
                      )}%`,
                    }}
                    title={`Hamming(7,4) FEC (${previewFrame.fecParityBytes.length}B)`}
                  >
                    FEC · {previewFrame.fecParityBytes.length}B
                  </div>
                  <div
                    className="flex items-center justify-center bg-[#10B981]/20 px-1.5 text-[#10B981]"
                    style={{ width: `${Math.max(8, (1 / totalBytes) * 100)}%` }}
                    title="CRC-8 Checksum (1B)"
                  >
                    CRC
                  </div>
                </div>
              </div>

              {/* 3 Crisp Recessed Metric Cells */}
              <div className="grid grid-cols-3 gap-2 font-mono">
                <div className="hw-recessed rounded-[5px] px-3 py-2">
                  <div className="text-[10px] text-[#7C8290]">SYNC PREAMBLE</div>
                  <div className="mt-0.5 text-sm font-semibold text-[#FF5500]">
                    0x{previewFrame.preamble.toString(16).toUpperCase()}
                  </div>
                </div>
                <div className="hw-recessed rounded-[5px] px-3 py-2">
                  <div className="text-[10px] text-[#7C8290]">FLAGS</div>
                  <div className="mt-0.5 text-sm font-semibold text-[#F3F4F6]">
                    0x{previewFrame.flagsByte.toString(16).toUpperCase().padStart(2, '0')}
                  </div>
                </div>
                <div className="hw-recessed rounded-[5px] px-3 py-2">
                  <div className="text-[10px] text-[#7C8290]">CRC-8</div>
                  <div className="mt-0.5 text-sm font-semibold text-[#10B981]">
                    0x{previewFrame.crc8.toString(16).toUpperCase().padStart(2, '0')}
                  </div>
                </div>
              </div>

              {/* Contiguous 16-Column Wireshark / Saleae Byte Matrix */}
              <div className="hw-recessed overflow-x-auto rounded-[6px] p-3 font-mono text-xs">
                {/* Column Header */}
                <div className="mb-1.5 flex items-center border-b border-[#23262E] pb-1.5 text-[10px] text-[#525866]">
                  <span className="w-12 shrink-0">OFFSET</span>
                  <div className="grid flex-1 grid-cols-16 gap-x-1 text-center">
                    {Array.from({ length: 16 }).map((_, col) => (
                      <span key={col}>
                        {col.toString(16).toUpperCase().padStart(2, '0')}
                      </span>
                    ))}
                  </div>
                </div>

                {/* Data Rows */}
                <div className="max-h-[290px] space-y-1 overflow-y-auto">
                  {byteRows.map((row) => (
                    <div key={row.baseOffset} className="flex items-center">
                      <span className="w-12 shrink-0 text-[10px] text-[#525866]">
                        0x{row.baseOffset.toString(16).toUpperCase().padStart(4, '0')}
                      </span>
                      <div className="grid flex-1 grid-cols-16 gap-x-1 text-center">
                        {row.bytes.map((byteVal, colIdx) => {
                          const absOffset = row.baseOffset + colIdx;
                          const meta = getByteMetadata(absOffset, byteVal, previewFrame);
                          const isHovered = hoveredOffset === absOffset;
                          const activeByteIdx = progress
                            ? Math.floor(progress.bitIndex / 8)
                            : -1;
                          const isTxCurrent = isTransmitting && absOffset === activeByteIdx;

                          return (
                            <button
                              key={absOffset}
                              type="button"
                              onMouseEnter={() => setHoveredOffset(absOffset)}
                              onFocus={() => setHoveredOffset(absOffset)}
                              onMouseLeave={() => setHoveredOffset(null)}
                              className={`cursor-crosshair py-0.5 text-[11px] transition-colors ${UNDERLINE_BY_CATEGORY[meta.category]} ${
                                isTxCurrent
                                  ? 'bg-[#FF5500] font-bold text-[#0A0B0D]'
                                  : isHovered
                                    ? 'bg-[#23262E] font-semibold text-[#F3F4F6]'
                                    : meta.category === 'preamble'
                                      ? 'text-[#FF5500]'
                                      : meta.category === 'crc'
                                        ? 'text-[#10B981]'
                                        : meta.category === 'fec'
                                          ? 'text-[#7C8290]'
                                          : 'text-[#F3F4F6]'
                              }`}
                            >
                              {byteVal.toString(16).toUpperCase().padStart(2, '0')}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            </>
          ) : (
            <div className="hw-recessed flex h-64 items-center justify-center rounded-[6px] p-6 text-center font-mono text-xs text-[#7C8290]">
              Enter payload data on the left to inspect its 16-column FSK byte matrix.
            </div>
          )}
        </div>

        {/* Bottom Byte Inspector Readout Bar */}
        <div className="hw-elevated mt-4 flex flex-wrap items-center justify-between gap-2 rounded-[5px] px-3 py-2 font-mono text-[11px]">
          {hoveredByte ? (
            <>
              <span className="text-[#F3F4F6]">
                <strong className="text-[#FF5500]">
                  OFFSET 0x{hoveredByte.offset.toString(16).toUpperCase().padStart(2, '0')}
                </strong>{' '}
                · {hoveredByte.field}
              </span>
              <span className="text-[#7C8290]">
                HEX:{' '}
                <strong className="text-[#F3F4F6]">
                  0x{hoveredByte.value.toString(16).toUpperCase().padStart(2, '0')}
                </strong>{' '}
                · BIN:{' '}
                <strong className="text-[#F3F4F6]">
                  {formatBinary(hoveredByte.value)}
                </strong>
              </span>
            </>
          ) : (
            <>
              <span className="text-[#7C8290]">
                INSPECTOR IDLE — Hover any byte in matrix
              </span>
              <span className="text-[#7C8290]">
                F0: {bandCfg.freq0} Hz · F1: {bandCfg.freq1} Hz · 4ms Envelope
              </span>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
