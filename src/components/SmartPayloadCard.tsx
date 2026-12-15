import { useState } from 'react';
import {
  AlertTriangle,
  Check,
  Code2,
  Copy,
  ExternalLink,
  Eye,
  EyeOff,
  FileText,
  KeyRound,
  Lock,
  ShieldAlert,
  ShieldCheck,
  Unlock,
  UserSquare2,
  Wifi,
} from 'lucide-react';
import { CARRIER_BANDS } from '../audio/config';
import { decryptPayload } from '../utils/crypto';
import {
  parseSmartPayload,
  triggerFileDownload,
  type PacketHistoryRecord,
} from '../utils/payloadParser';

interface SmartPayloadCardProps {
  record: PacketHistoryRecord;
  onUnlockPacket: (id: string, decryptedText: string) => void;
}

export function SmartPayloadCard({
  record,
  onUnlockPacket,
}: SmartPayloadCardProps) {
  const [pinInput, setPinInput] = useState('');
  const [decryptError, setDecryptError] = useState<string | null>(null);
  const [decrypting, setDecrypting] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [showWifiPass, setShowWifiPass] = useState(false);

  const handleCopy = async (text: string, key: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey(null), 1600);
    } catch {
      // Clipboard fallback ignored
    }
  };

  const handleDecrypt = async (e: React.FormEvent) => {
    e.preventDefault();
    setDecryptError(null);
    setDecrypting(true);
    try {
      const plainBytes = await decryptPayload(record.rawPayloadBytes, pinInput);
      const text = new TextDecoder().decode(plainBytes);
      onUnlockPacket(record.id, text);
      setPinInput('');
    } catch (err) {
      setDecryptError(
        err instanceof Error ? err.message : 'Incorrect PIN or passphrase.'
      );
    } finally {
      setDecrypting(false);
    }
  };

  const isLocked = record.valid && record.encrypted && record.decryptedText === null;
  const parsed =
    record.valid && record.decryptedText !== null
      ? parseSmartPayload(record.decryptedText, record.payloadKind)
      : null;

  const timeStr = new Date(record.timestamp).toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });

  return (
    <article
      className={`rounded-[6px] border p-4 ${
        !record.valid
          ? 'border-[#EF4444]/40 bg-[#EF4444]/5'
          : 'border-[#23262E] bg-[#17191E]'
      }`}
    >
      {/* Telemetry Header Strip */}
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2 border-b border-[#23262E] pb-2.5">
        <div className="flex flex-wrap items-center gap-2 font-mono text-[10px] text-[#7C8290]">
          <span className="text-[#F3F4F6]">{timeStr}</span>
          <span>·</span>
          <span>{CARRIER_BANDS[record.band].shortName}</span>
          <span>·</span>
          <span>SNR {record.snrDb.toFixed(1)} dB</span>
          <span>·</span>
          <span>{record.latencyMs} ms</span>
          {record.compressed && (
            <>
              <span>·</span>
              <span className="text-[#F3F4F6]">LZ</span>
            </>
          )}
          {record.encrypted && (
            <>
              <span>·</span>
              <span className="inline-flex items-center gap-1 text-[#FF5500]">
                {isLocked ? (
                  <Lock className="h-2.5 w-2.5" />
                ) : (
                  <Unlock className="h-2.5 w-2.5" />
                )}
                {record.packetType === 'ecdh_data'
                  ? `X25519 E2EE${record.ecdhCounter ? ` #${record.ecdhCounter}` : ''}`
                  : 'AES-256'}
              </span>
            </>
          )}
          {(record.packetType === 'ecdh_init' ||
            record.packetType === 'ecdh_reply') && (
            <>
              <span>·</span>
              <span className="text-[#FF5500]">
                {record.packetType.toUpperCase()}
              </span>
            </>
          )}
          {record.ackSent && (
            <>
              <span>·</span>
              <span className="text-[#F3F4F6]">ACK SENT</span>
            </>
          )}
        </div>

        <div className="flex items-center gap-1.5 font-mono text-[10px]">
          {record.valid ? (
            <>
              {record.repairedBits > 0 && (
                <span className="rounded-[4px] border border-[#FF5500]/40 bg-[#FF5500]/10 px-1.5 py-0.5 font-semibold text-[#FF5500]">
                  FEC REPAIRED {record.repairedBits} BIT{record.repairedBits > 1 ? 'S' : ''}
                </span>
              )}
              <span className="inline-flex items-center gap-1 rounded-[4px] border border-[#10B981]/40 bg-[#10B981]/10 px-1.5 py-0.5 font-semibold text-[#10B981]">
                <ShieldCheck className="h-3 w-3" />
                CRC-8 OK
              </span>
            </>
          ) : (
            <span className="inline-flex items-center gap-1 rounded-[4px] border border-[#EF4444]/40 bg-[#EF4444]/10 px-1.5 py-0.5 font-semibold text-[#EF4444]">
              <ShieldAlert className="h-3 w-3" />
              {record.replayBlocked
                ? 'REPLAY BLOCKED'
                : record.crcValid
                  ? 'AUTH REJECTED'
                  : 'CRC-8 CORRUPTED'}
            </span>
          )}
        </div>
      </div>

      {/* Corrupted Frame State */}
      {!record.valid && (
        <div className="space-y-2">
          <p className="text-xs font-medium text-[#EF4444]">
            {record.error ?? 'Unrecoverable acoustic interference detected.'}
          </p>
          {!record.replayBlocked && !record.crcValid && (
            <p className="font-mono text-[10px] text-[#7C8290]">
              HARQ Soft-Combining active — re-transmit once to merge signal energy and auto-recover, or switch to <strong className="text-[#F3F4F6]">6 bps</strong> in noisy rooms.
            </p>
          )}
          <p className="font-mono text-[11px] break-all text-[#7C8290]">
            RAW FRAME: {record.rawFrameHex}
          </p>
        </div>
      )}

      {/* Locked AES-GCM-256 Vault Card */}
      {isLocked && (
        <form onSubmit={handleDecrypt} className="space-y-2.5">
          <div className="flex items-center gap-2 text-[#FF5500]">
            <KeyRound className="h-4 w-4 shrink-0" />
            <span className="text-xs font-semibold">
              Encrypted Acoustic Payload (AES-GCM-256)
            </span>
          </div>
          <p className="text-xs text-[#7C8290]">
            Enter the sender&apos;s PIN or passphrase to decrypt this air-gapped packet locally.
          </p>
          <div className="flex flex-col gap-2 sm:flex-row">
            <input
              type="password"
              value={pinInput}
              onChange={(e) => setPinInput(e.target.value)}
              placeholder="Enter PIN / Passphrase..."
              className="flex-1 rounded-[4px] border border-[#23262E] bg-[#08090B] px-3 py-1.5 font-mono text-xs text-[#F3F4F6] placeholder-[#525866] focus:border-[#FF5500] focus:outline-none"
            />
            <button
              type="submit"
              disabled={decrypting || !pinInput.trim()}
              className="inline-flex items-center justify-center gap-1.5 rounded-[4px] bg-[#FF5500] px-4 py-1.5 font-mono text-xs font-semibold text-[#0A0B0D] transition-colors hover:bg-[#FF6A1A] disabled:opacity-50"
            >
              <Unlock className="h-3.5 w-3.5" />
              {decrypting ? 'Decrypting...' : 'Unlock Vault'}
            </button>
          </div>
          {decryptError && (
            <p className="font-mono text-[11px] text-[#EF4444]">{decryptError}</p>
          )}
        </form>
      )}

      {/* Smart Rendered Payloads */}
      {parsed?.kind === 'wifi' && (
        <div className="space-y-3">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Wifi className="h-4 w-4 text-[#FF5500]" />
              <div>
                <div className="text-xs font-semibold text-[#F3F4F6]">
                  Wi-Fi Network Configuration
                </div>
                <div className="font-mono text-[11px] text-[#7C8290]">
                  {parsed.security} {parsed.hidden ? '· Hidden SSID' : ''}
                </div>
              </div>
            </div>
            <button
              type="button"
              onClick={() => handleCopy(parsed.password, 'wifi-pass')}
              className="inline-flex items-center gap-1.5 rounded-[4px] border border-[#23262E] bg-[#111215] px-2.5 py-1 font-mono text-xs font-medium text-[#F3F4F6] transition-colors hover:border-[#363B47]"
            >
              {copiedKey === 'wifi-pass' ? (
                <>
                  <Check className="h-3.5 w-3.5 text-[#10B981]" /> Copied
                </>
              ) : (
                <>
                  <Copy className="h-3.5 w-3.5 text-[#7C8290]" /> Copy Password
                </>
              )}
            </button>
          </div>

          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <div className="hw-recessed rounded-[4px] px-3 py-2">
              <div className="font-mono text-[10px] uppercase text-[#7C8290]">
                Network SSID
              </div>
              <div className="mt-0.5 font-mono text-sm font-semibold text-[#F3F4F6]">
                {parsed.ssid}
              </div>
            </div>
            <div className="hw-recessed flex items-center justify-between rounded-[4px] px-3 py-2">
              <div>
                <div className="font-mono text-[10px] uppercase text-[#7C8290]">
                  Password
                </div>
                <div className="mt-0.5 font-mono text-sm text-[#F3F4F6]">
                  {showWifiPass ? parsed.password || '(Open)' : '••••••••••••'}
                </div>
              </div>
              <button
                type="button"
                onClick={() => setShowWifiPass((s) => !s)}
                className="rounded-[4px] p-1 text-[#7C8290] hover:bg-[#17191E] hover:text-[#F3F4F6]"
                aria-label="Toggle Wi-Fi password visibility"
              >
                {showWifiPass ? (
                  <EyeOff className="h-4 w-4" />
                ) : (
                  <Eye className="h-4 w-4" />
                )}
              </button>
            </div>
          </div>
        </div>
      )}

      {parsed?.kind === 'url' && (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <ExternalLink className="h-4 w-4 text-[#FF5500]" />
              <div>
                <div className="flex items-center gap-2">
                  <span className="text-xs font-semibold text-[#F3F4F6]">
                    {parsed.hostname}
                  </span>
                  <span className="rounded-[3px] border border-[#23262E] bg-[#111215] px-1.5 py-0.5 font-mono text-[10px] text-[#7C8290]">
                    {parsed.protocol}
                  </span>
                </div>
                <div className="font-mono text-[11px] break-all text-[#7C8290]">
                  {parsed.url}
                </div>
              </div>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => handleCopy(parsed.url, 'url')}
                className="inline-flex items-center gap-1 rounded-[4px] border border-[#23262E] bg-[#111215] px-2.5 py-1 font-mono text-xs text-[#F3F4F6] hover:border-[#363B47]"
              >
                {copiedKey === 'url' ? (
                  <Check className="h-3.5 w-3.5 text-[#10B981]" />
                ) : (
                  <Copy className="h-3.5 w-3.5 text-[#7C8290]" />
                )}
                Copy
              </button>
              <a
                href={parsed.url}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 rounded-[4px] bg-[#FF5500] px-3 py-1 font-mono text-xs font-semibold text-[#0A0B0D] transition-colors hover:bg-[#FF6A1A]"
              >
                Open Link
                <ExternalLink className="h-3.5 w-3.5" />
              </a>
            </div>
          </div>

          {parsed.warnings.length > 0 && (
            <div className="flex items-start gap-2 rounded-[4px] border border-[#FF5500]/40 bg-[#FF5500]/10 p-2.5 text-xs text-[#F3F4F6]">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-[#FF5500]" />
              <div className="space-y-0.5">
                {parsed.warnings.map((w) => (
                  <p key={w}>{w}</p>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {parsed?.kind === 'code' && (
        <div className="space-y-2.5">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <Code2 className="h-4 w-4 text-[#FF5500]" />
              <span className="text-xs font-semibold text-[#F3F4F6]">
                Code Snippet
              </span>
              <span className="font-mono text-[10px] text-[#7C8290]">
                {parsed.languageHint} · {parsed.lineCount}L
              </span>
            </div>
            <button
              type="button"
              onClick={() => handleCopy(parsed.code, 'code')}
              className="inline-flex items-center gap-1 rounded-[4px] border border-[#23262E] bg-[#111215] px-2.5 py-1 font-mono text-xs text-[#F3F4F6] hover:border-[#363B47]"
            >
              {copiedKey === 'code' ? (
                <>
                  <Check className="h-3.5 w-3.5 text-[#10B981]" /> Copied
                </>
              ) : (
                <>
                  <Copy className="h-3.5 w-3.5 text-[#7C8290]" /> Copy Code
                </>
              )}
            </button>
          </div>
          <pre className="hw-recessed overflow-x-auto rounded-[4px] p-3 font-mono text-xs leading-relaxed text-[#F3F4F6]">
            <code>{parsed.code}</code>
          </pre>
        </div>
      )}

      {parsed?.kind === 'contact' && (
        <div className="space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <UserSquare2 className="h-4 w-4 text-[#FF5500]" />
              <div>
                <div className="text-sm font-semibold text-[#F3F4F6]">
                  {parsed.fullName}
                </div>
                {parsed.organization && (
                  <div className="text-xs text-[#7C8290]">{parsed.organization}</div>
                )}
              </div>
            </div>
            <button
              type="button"
              onClick={() =>
                triggerFileDownload(
                  parsed.raw,
                  `${parsed.fullName.replace(/\s+/g, '_')}.vcf`,
                  'text/vcard'
                )
              }
              className="rounded-[4px] border border-[#23262E] bg-[#111215] px-3 py-1 font-mono text-xs font-medium text-[#F3F4F6] hover:border-[#363B47]"
            >
              Save .VCF
            </button>
          </div>
          <div className="flex flex-wrap gap-3 font-mono text-xs text-[#7C8290]">
            {parsed.phone && <span>TEL: {parsed.phone}</span>}
            {parsed.email && <span>EMAIL: {parsed.email}</span>}
          </div>
        </div>
      )}

      {parsed?.kind === 'text' && (
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0 flex-1 space-y-1.5">
            <div className="flex items-center gap-2">
              <FileText className="h-4 w-4 text-[#7C8290]" />
              <span className="text-xs font-semibold text-[#F3F4F6]">
                {parsed.isOtpOrSecret ? 'Secret / OTP Payload' : 'Plain Text Message'}
              </span>
            </div>
            <p
              className={`break-words whitespace-pre-wrap text-sm ${
                parsed.isOtpOrSecret
                  ? 'hw-recessed rounded-[4px] px-3 py-2 font-mono font-semibold text-[#F3F4F6]'
                  : 'text-[#F3F4F6]'
              }`}
            >
              {parsed.text}
            </p>
          </div>
          <button
            type="button"
            onClick={() => handleCopy(parsed.text, 'text')}
            className="inline-flex shrink-0 items-center gap-1 rounded-[4px] border border-[#23262E] bg-[#111215] px-2.5 py-1 font-mono text-xs text-[#F3F4F6] hover:border-[#363B47]"
          >
            {copiedKey === 'text' ? (
              <Check className="h-3.5 w-3.5 text-[#10B981]" />
            ) : (
              <Copy className="h-3.5 w-3.5 text-[#7C8290]" />
            )}
            Copy
          </button>
        </div>
      )}
    </article>
  );
}
