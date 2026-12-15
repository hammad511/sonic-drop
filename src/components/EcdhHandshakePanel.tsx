import {
  AlertTriangle,
  CheckCircle2,
  KeyRound,
  Lock,
  Radio,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Square,
  Trash2,
} from 'lucide-react';
import type { ReplyListenerTelemetry } from '../App';
import type { TransmitProgress } from '../audio/transmitter';
import type { EcdhSessionSnapshot } from '../crypto/ecdhSession';

interface EcdhHandshakePanelProps {
  snapshot: EcdhSessionSnapshot | null;
  statusMessage: string | null;
  busy: boolean;
  listeningForReply: boolean;
  txProgress: TransmitProgress | null;
  replyTelemetry: ReplyListenerTelemetry | null;
  onStartHandshake: () => void;
  onRebroadcastHandshake: () => void;
  onAbortHandshakeTx: () => void;
  onConfirmSas: () => void;
  onAbortMitm: () => void;
  onDestroySession: () => void;
  compact?: boolean;
}

export function EcdhHandshakePanel({
  snapshot,
  statusMessage,
  busy,
  listeningForReply,
  txProgress,
  replyTelemetry,
  onStartHandshake,
  onRebroadcastHandshake,
  onAbortHandshakeTx,
  onConfirmSas,
  onAbortMitm,
  onDestroySession,
  compact = false,
}: EcdhHandshakePanelProps) {
  const status = snapshot?.status ?? 'IDLE';

  const currentStep =
    status === 'VERIFIED'
      ? 3
      : status === 'SAS_PENDING'
        ? 2
        : 1;

  return (
    <div className="hw-recessed space-y-3 rounded-[6px] p-3.5">
      {/* Header & Stepper Indicator */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#23262E] pb-2.5">
        <div className="flex items-center gap-2">
          <KeyRound className="h-3.5 w-3.5 text-[#FF5500]" />
          <span className="font-mono text-[11px] font-semibold uppercase tracking-wider text-[#F3F4F6]">
            1-to-1 E2EE Session (X25519 + HKDF-SHA256)
          </span>
        </div>

        <div className="flex items-center gap-1 font-mono text-[10px]">
          {[
            { step: 1, label: '1. KEY' },
            { step: 2, label: '2. SAS' },
            { step: 3, label: '3. E2EE' },
          ].map((item) => {
            const isActive = currentStep === item.step && status !== 'ABORTED_MITM';
            const isDone = currentStep > item.step && status !== 'ABORTED_MITM';
            return (
              <span
                key={item.step}
                className={`rounded-[3px] border px-1.5 py-0.5 ${
                  isDone
                    ? 'border-[#10B981]/50 bg-[#10B981]/10 text-[#10B981]'
                    : isActive
                      ? 'border-[#FF5500] bg-[#FF5500]/15 text-[#FF5500]'
                      : 'border-[#23262E] bg-[#111215] text-[#7C8290]'
                }`}
              >
                {item.label}
              </span>
            );
          })}
        </div>
      </div>

      {/* Live Key-Exchange Broadcast Progress Bar */}
      {txProgress && (
        <div className="space-y-1.5 rounded-[5px] border border-[#FF5500]/50 bg-[#FF5500]/10 p-2.5 font-mono text-[11px]">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-semibold text-[#FF5500]">
              TRANSMITTING HANDSHAKE KEY · {Math.round(txProgress.progress * 100)}%
            </span>
            <div className="flex items-center gap-2">
              <span className="text-[#F3F4F6]">
                {txProgress.bitIndex + 1}/{txProgress.totalBits} BITS ·{' '}
                {(txProgress.currentFreqHz / 1000).toFixed(1)} kHz
              </span>
              <button
                type="button"
                onClick={onAbortHandshakeTx}
                className="inline-flex items-center gap-1 rounded-[3px] border border-[#EF4444]/60 bg-[#EF4444]/15 px-2 py-0.5 text-[10px] font-semibold text-[#EF4444] hover:bg-[#EF4444]/25"
              >
                <Square className="h-2.5 w-2.5 fill-current" />
                Abort
              </button>
            </div>
          </div>
          <div className="h-2 overflow-hidden rounded-[2px] bg-[#08090B]">
            <div
              className="h-full bg-[#FF5500] transition-all duration-100"
              style={{ width: `${Math.round(txProgress.progress * 100)}%` }}
            />
          </div>
        </div>
      )}

      {/* MITM ABORT ALERT */}
      {status === 'ABORTED_MITM' && (
        <div className="space-y-2.5 rounded-[5px] border border-[#EF4444]/60 bg-[#EF4444]/10 p-3">
          <div className="flex items-start gap-2">
            <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-[#EF4444]" />
            <div className="space-y-1">
              <div className="font-mono text-xs font-bold text-[#EF4444]">
                MITM ALERT — SAS MISMATCH ABORTED
              </div>
              <p className="text-xs text-[#F3F4F6]">
                All ephemeral X25519 keys and derived secrets have been zeroized from memory. Do not transmit sensitive data until a fresh handshake matches on both screens.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onStartHandshake}
            disabled={busy}
            className="inline-flex items-center gap-1.5 rounded-[4px] border border-[#23262E] bg-[#17191E] px-3 py-1.5 font-mono text-xs font-semibold text-[#F3F4F6] hover:border-[#363B47]"
          >
            <RefreshCw className="h-3.5 w-3.5 text-[#FF5500]" />
            Start Fresh Handshake
          </button>
        </div>
      )}

      {/* STEP 1 — KEY EXCHANGE */}
      {(status === 'IDLE' || status === 'DESTROYED' || status === 'AWAITING_PEER') && (
        <div className="space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <div className="font-mono text-[10px] font-semibold uppercase tracking-wider text-[#FF5500]">
                STEP 1 — KEY EXCHANGE
              </div>
              <p className="mt-0.5 text-xs text-[#7C8290]">
                {status === 'AWAITING_PEER'
                  ? 'Ephemeral 32B X25519 key generated. Keep Responder on Receive tab (same band & baud rate) — it auto-replies with ECDH_REPLY.'
                  : 'First start Receiver on Device B, then click Start Secure Handshake here to broadcast ECDH_INIT (32B pubkey + 4B session ID).'}
              </p>
            </div>
          </div>

          {snapshot && status === 'AWAITING_PEER' && (
            <div className="grid grid-cols-1 gap-2 rounded-[4px] border border-[#23262E] bg-[#111215] p-2.5 font-mono text-[10px] sm:grid-cols-2">
              <div>
                <span className="text-[#7C8290]">SESSION ID: </span>
                <span className="text-[#F3F4F6]">0x{snapshot.sessionIdHex}</span>
              </div>
              <div className="truncate">
                <span className="text-[#7C8290]">OWN PUB: </span>
                <span className="text-[#F3F4F6]">
                  {snapshot.ownPublicKeyHex.slice(0, 16)}…
                </span>
              </div>
            </div>
          )}

          {/* Live Reply Listener Telemetry Strip */}
          {listeningForReply && replyTelemetry && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-[4px] border border-[#23262E] bg-[#111215] px-2.5 py-1.5 font-mono text-[10px]">
              <span className="inline-flex items-center gap-1.5 text-[#FF5500]">
                <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-[#FF5500]" />
                REPLY RX: {replyTelemetry.state}
              </span>
              <span className="text-[#F3F4F6]">
                SNR {replyTelemetry.snrDb.toFixed(1)} dB
                {replyTelemetry.expectedTotalBits > 0
                  ? ` · ${replyTelemetry.decodedBitCount}/${replyTelemetry.expectedTotalBits} bits`
                  : ''}
              </span>
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2">
            {status === 'AWAITING_PEER' ? (
              <>
                <button
                  type="button"
                  onClick={onRebroadcastHandshake}
                  disabled={busy}
                  className="inline-flex items-center gap-1.5 rounded-[5px] bg-[#FF5500] px-3 py-1.5 font-mono text-xs font-bold text-[#0A0B0D] transition-colors hover:bg-[#FF6A1A] disabled:opacity-50"
                >
                  <Radio className="h-3.5 w-3.5" />
                  {busy ? 'Broadcasting...' : 'Re-Broadcast ECDH_INIT'}
                </button>
                <button
                  type="button"
                  onClick={onDestroySession}
                  className="inline-flex items-center gap-1.5 rounded-[5px] border border-[#23262E] bg-[#17191E] px-3 py-1.5 font-mono text-xs text-[#7C8290] hover:text-[#EF4444]"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  Cancel
                </button>
              </>
            ) : (
              !compact && (
                <button
                  type="button"
                  onClick={onStartHandshake}
                  disabled={busy}
                  className="inline-flex items-center gap-2 rounded-[5px] bg-[#FF5500] px-3.5 py-2 font-mono text-xs font-bold text-[#0A0B0D] transition-colors hover:bg-[#FF6A1A] disabled:opacity-50"
                >
                  <KeyRound className="h-3.5 w-3.5" />
                  {busy ? 'Broadcasting ECDH_INIT...' : 'Start Secure Handshake'}
                </button>
              )
            )}
          </div>
        </div>
      )}

      {/* STEP 2 — 4-EMOJI SAS VERIFICATION */}
      {status === 'SAS_PENDING' && snapshot?.sas && (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <div className="font-mono text-[10px] font-semibold uppercase tracking-wider text-[#FF5500]">
                STEP 2 — SAS VERIFICATION ({snapshot.role.toUpperCase()})
              </div>
              <p className="mt-0.5 text-xs text-[#7C8290]">
                Compare all 4 emojis visually or aloud with your peer. Identical emojis prove zero MITM tampering.
              </p>
            </div>
            <span className="font-mono text-[10px] text-[#7C8290]">
              SID 0x{snapshot.sessionIdHex} · SHA256 0x{snapshot.sas.digestHex}
            </span>
          </div>

          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            {snapshot.sas.emojis.map((entry, idx) => (
              <div
                key={`${entry.label}-${idx}`}
                className="flex flex-col items-center justify-center rounded-[5px] border border-[#23262E] bg-[#111215] px-2 py-2.5"
              >
                <span className="text-2xl leading-none" role="img" aria-label={entry.label}>
                  {entry.emoji}
                </span>
                <span className="mt-1.5 font-mono text-[11px] font-semibold text-[#F3F4F6]">
                  {entry.label}
                </span>
              </div>
            ))}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={onConfirmSas}
              className="inline-flex items-center gap-1.5 rounded-[5px] bg-[#10B981] px-3.5 py-2 font-mono text-xs font-bold text-[#0A0B0D] transition-colors hover:bg-[#0EA472]"
            >
              <CheckCircle2 className="h-3.5 w-3.5" />
              Confirm Match
            </button>
            <button
              type="button"
              onClick={onAbortMitm}
              className="inline-flex items-center gap-1.5 rounded-[5px] border border-[#EF4444]/60 bg-[#EF4444]/15 px-3 py-2 font-mono text-xs font-semibold text-[#EF4444] transition-colors hover:bg-[#EF4444]/25"
            >
              <AlertTriangle className="h-3.5 w-3.5" />
              Mismatch / Abort (MITM Alert)
            </button>
            {snapshot.role === 'responder' && (
              <button
                type="button"
                onClick={onRebroadcastHandshake}
                disabled={busy}
                className="inline-flex items-center gap-1.5 rounded-[5px] border border-[#23262E] bg-[#17191E] px-2.5 py-2 font-mono text-[11px] text-[#7C8290] hover:text-[#F3F4F6]"
              >
                <Radio className="h-3 w-3" />
                {busy ? 'Sending...' : 'Re-Send Reply'}
              </button>
            )}
          </div>
        </div>
      )}

      {/* STEP 3 — VERIFIED ENCRYPTED CHANNEL */}
      {status === 'VERIFIED' && snapshot && (
        <div className="space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5 font-mono text-[10px]">
              <span className="inline-flex items-center gap-1 rounded-[4px] border border-[#10B981]/50 bg-[#10B981]/15 px-2 py-0.5 font-bold text-[#10B981]">
                <ShieldCheck className="h-3 w-3" />
                X25519 + AES-256-GCM ACTIVE
              </span>
              <span className="rounded-[4px] border border-[#23262E] bg-[#111215] px-2 py-0.5 text-[#F3F4F6]">
                MSG #{snapshot.sendCounter + 1}
              </span>
              <span className="rounded-[4px] border border-[#23262E] bg-[#111215] px-2 py-0.5 text-[#F3F4F6]">
                REPLAY GUARD ON
              </span>
              <span className="rounded-[4px] border border-[#23262E] bg-[#111215] px-2 py-0.5 text-[#7C8290]">
                SID 0x{snapshot.sessionIdHex}
              </span>
            </div>

            <button
              type="button"
              onClick={onDestroySession}
              className="inline-flex items-center gap-1.5 rounded-[4px] border border-[#EF4444]/50 bg-[#EF4444]/10 px-2.5 py-1 font-mono text-[11px] font-semibold text-[#EF4444] transition-colors hover:bg-[#EF4444]/20"
            >
              <Trash2 className="h-3 w-3" />
              End Session &amp; Wipe Keys
            </button>
          </div>

          {snapshot.sas && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-[4px] border border-[#23262E] bg-[#111215] px-3 py-1.5 font-mono text-[11px]">
              <span className="inline-flex items-center gap-1.5 text-[#7C8290]">
                <Lock className="h-3 w-3 text-[#10B981]" />
                VERIFIED SAS:
              </span>
              <span className="text-[#F3F4F6]">{snapshot.sas.formatted}</span>
              <span className="text-[10px] text-[#7C8290]">
                TX: {snapshot.sendCounter} · RX: {snapshot.lastReceivedCounter}
              </span>
            </div>
          )}
        </div>
      )}

      {statusMessage && (
        <div className="border-t border-[#23262E] pt-2 font-mono text-[10px] text-[#7C8290]">
          {statusMessage}
        </div>
      )}
    </div>
  );
}
