import { useState } from 'react';
import {
  BookOpen,
  Cpu,
  KeyRound,
  Lock,
  Radio,
  ShieldCheck,
  Waves,
} from 'lucide-react';
import { CARRIER_BANDS } from '../audio/config';

interface FrameSegmentSpec {
  id: string;
  name: string;
  size: string;
  bitLayout: string;
  summary: string;
  details: string[];
}

const FRAME_SEGMENTS: readonly FrameSegmentSpec[] = [
  {
    id: 'preamble',
    name: 'Sync Preamble',
    size: '1 Byte (8 bits)',
    bitLayout: '10101011 (0xAB)',
    summary:
      'Alternating 101010 clock-training edges terminated by a double-1 frame delimiter (11).',
    details: [
      'Trains the receiver edge-detector to lock onto the transmitter symbol phase center.',
      'Prevents random ambient room noise from falsely triggering payload decoding.',
      'Transitions from IDLE -> PREAMBLE_LOCK -> DECODING only on exact 8-bit 0xAB lock.',
    ],
  },
  {
    id: 'flags',
    name: 'Control Flags',
    size: '1 Byte (8 bits)',
    bitLayout: '[7..6: PktType][5..3: Kind][2: ACK][1: LZ][0: AES]',
    summary:
      'Bitfield encoding v2.0.0 packet type (STANDARD / ECDH_INIT / ECDH_REPLY / ECDH_DATA), encryption, LZ compression, ACK request, and payload kind.',
    details: [
      'Bits 7–6 (0xC0): Packet Type — 00=STANDARD, 01=ECDH_INIT, 10=ECDH_REPLY, 11=ECDH_DATA.',
      'Bits 5–3 (0x38): Payload type hint (0=Text, 1=URL, 2=Wi-Fi, 3=Code, 4=Contact).',
      'Bit 2 (0x04): Receiver emits a 19.2 -> 19.6 kHz acoustic ACK chirp on valid CRC-8.',
      'Bit 1 (0x02): Payload uses lightweight dictionary + LZ77 compression (standard frames only).',
      'Bit 0 (0x01): Payload is encrypted (AES-256-GCM via PIN or X25519 ECDH session key).',
    ],
  },
  {
    id: 'length',
    name: 'Payload Length',
    size: '1 Byte (8 bits)',
    bitLayout: 'uint8 (0 .. 255 bytes)',
    summary:
      'Declares the exact wire payload byte count N so the receiver knows precisely when FEC and CRC-8 arrive.',
    details: [
      'ECDH_INIT and ECDH_REPLY frames always carry exactly 36 bytes (32B X25519 pubkey + 4B sessionId).',
      'ECDH_DATA frames carry 4B counter + 12B IV + AES-256-GCM ciphertext + 16B auth tag (32B overhead).',
      'Protected by the trailing CRC-8 checksum to catch length-byte bit errors immediately.',
    ],
  },
  {
    id: 'payload',
    name: 'Payload Bytes',
    size: 'N Bytes',
    bitLayout: 'STANDARD | [32B PubKey + 4B SID] | [4B Ctr + 12B IV + CT+Tag]',
    summary:
      'Carries standard UTF-8/PIN data, ephemeral X25519 handshake keys, or replay-protected AES-256-GCM session messages.',
    details: [
      'ECDH_INIT (0x40) / ECDH_REPLY (0x80): 32-byte raw X25519 public key followed by 4-byte random sessionId.',
      'ECDH_DATA (0xC0): 4-byte big-endian messageCounter + 12-byte random IV + AES-256-GCM ciphertext & 16-byte tag.',
      'AES-GCM AAD binds sessionId (4B) || messageCounter (4B) || FLG byte (1B) against header tampering or cross-session replay.',
    ],
  },
  {
    id: 'fec',
    name: 'Hamming(7,4) FEC',
    size: 'N Bytes (2N Nibbles)',
    bitLayout: 'Hi Nibble: [p0 p3 p2 p1] · Lo Nibble: [p0 p3 p2 p1]',
    summary:
      'Systematic extended Hamming(7,4) + SECDED parity nibbles enabling automatic single-bit error correction per 4-bit nibble.',
    details: [
      'Protects all STANDARD, ECDH_INIT, ECDH_REPLY, and ECDH_DATA frames identically.',
      'p1 = d1 ⊕ d2 ⊕ d4 · p2 = d1 ⊕ d3 ⊕ d4 · p3 = d2 ⊕ d3 ⊕ d4 · p0 = overall even parity.',
      'Repairs up to 2 corrupted bits per payload byte (1 in high nibble + 1 in low nibble) with zero retransmission.',
    ],
  },
  {
    id: 'crc8',
    name: 'CRC-8 Checksum',
    size: '1 Byte (8 bits)',
    bitLayout: 'CRC-8/SMBUS · Poly 0x07 (x⁸ + x² + x + 1)',
    summary:
      'Final integrity gate verified AFTER Hamming FEC repair over [Flags, Length, RepairedPayload].',
    details: [
      'Detects burst errors, header flips, or double-bit nibble collisions that exceed Hamming(7,4) recovery capacity.',
      'Prevents corrupted public keys or malformed frames from entering X25519 derivation or display.',
    ],
  },
];

export function ProtocolDocsTab() {
  const [selectedId, setSelectedId] = useState<string>('flags');
  const activeSegment =
    FRAME_SEGMENTS.find((s) => s.id === selectedId) ?? FRAME_SEGMENTS[0];

  return (
    <div className="flex flex-1 flex-col border-b border-[#23262E]">
      {/* Interactive Packet Frame Explorer */}
      <div className="border-b border-[#23262E] bg-[#111215] p-4 sm:p-5">
        <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2.5">
            <BookOpen className="h-4 w-4 text-[#FF5500]" />
            <div>
              <h2 className="text-xs font-semibold uppercase tracking-wider text-[#F3F4F6]">
                Interactive Acoustic FSK Packet Frame Specification (v2.0.0)
              </h2>
              <p className="font-mono text-[11px] text-[#7C8290]">
                Click any frame field below to inspect its bit layout, X25519 framing, and error-resilience role
              </p>
            </div>
          </div>
          <span className="rounded-[4px] border border-[#23262E] bg-[#17191E] px-2.5 py-1 font-mono text-[10px] text-[#FF5500]">
            SPEC v2.0.0 · MIT
          </span>
        </div>

        <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6">
          {FRAME_SEGMENTS.map((seg) => {
            const selected = seg.id === selectedId;
            return (
              <button
                key={seg.id}
                type="button"
                onClick={() => setSelectedId(seg.id)}
                className={`rounded-[5px] border p-3 text-left transition-colors ${
                  selected
                    ? 'border-[#FF5500] bg-[#17191E]'
                    : 'border-[#23262E] bg-[#0A0B0D] hover:border-[#363B47]'
                }`}
              >
                <span
                  className={`inline-block rounded-[3px] px-1.5 py-0.5 font-mono text-[10px] font-semibold ${
                    selected
                      ? 'bg-[#FF5500] text-[#0A0B0D]'
                      : 'bg-[#17191E] text-[#7C8290]'
                  }`}
                >
                  {seg.size}
                </span>
                <div className="mt-2 text-xs font-semibold text-[#F3F4F6]">
                  {seg.name}
                </div>
                <div className="mt-0.5 truncate font-mono text-[10px] text-[#7C8290]">
                  {seg.bitLayout}
                </div>
              </button>
            );
          })}
        </div>

        <div className="hw-recessed mt-4 rounded-[6px] p-4">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#23262E] pb-3">
            <div>
              <span className="rounded-[3px] bg-[#FF5500] px-2 py-0.5 font-mono text-[11px] font-bold text-[#0A0B0D]">
                {activeSegment.name.toUpperCase()}
              </span>
              <span className="ml-2 font-mono text-xs text-[#7C8290]">
                {activeSegment.size}
              </span>
            </div>
            <code className="rounded-[4px] border border-[#23262E] bg-[#111215] px-2.5 py-1 font-mono text-xs text-[#F3F4F6]">
              {activeSegment.bitLayout}
            </code>
          </div>
          <p className="mt-3 text-sm text-[#F3F4F6]">{activeSegment.summary}</p>
          <ul className="mt-3 space-y-1.5 text-xs text-[#7C8290]">
            {activeSegment.details.map((line) => (
              <li key={line} className="flex items-start gap-2">
                <span className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-[#FF5500]" />
                <span>{line}</span>
              </li>
            ))}
          </ul>
        </div>
      </div>

      {/* v2.0.0 Zero-Secret X25519 ECDH + 4-Emoji SAS Specification */}
      <div className="border-b border-[#23262E] bg-[#0A0B0D] p-4 sm:p-5">
        <div className="mb-3 flex items-center gap-2">
          <KeyRound className="h-4 w-4 text-[#FF5500]" />
          <h3 className="text-xs font-semibold uppercase tracking-wider text-[#F3F4F6]">
            v2.0.0 Zero-Secret 1-to-1 E2EE Protocol (X25519 + HKDF-SHA256 + 4-Emoji SAS)
          </h3>
        </div>

        <div className="grid grid-cols-1 gap-3 lg:grid-cols-3">
          <div className="hw-recessed space-y-2 rounded-[5px] p-3.5 font-mono text-[11px]">
            <div className="font-semibold text-[#FF5500]">
              1. EPHEMERAL X25519 HANDSHAKE
            </div>
            <p className="font-sans text-xs text-[#7C8290]">
              Both peers generate RAM-only X25519 keypairs (32B raw public keys, never persisted to storage) and exchange <code className="text-[#F3F4F6]">ECDH_INIT</code> / <code className="text-[#F3F4F6]">ECDH_REPLY</code> frames over sound.
            </p>
            <div className="rounded-[4px] border border-[#23262E] bg-[#111215] p-2 text-[10px] text-[#F3F4F6]">
              K_aes = HKDF-SHA256(X25519(priv, peerPub), salt=sessionId, info=&quot;SonicDrop-v2-X25519-AES256GCM&quot;)
            </div>
          </div>

          <div className="hw-recessed space-y-2 rounded-[5px] p-3.5 font-mono text-[11px]">
            <div className="font-semibold text-[#FF5500]">
              2. 4-EMOJI SAS ANTI-MITM CHECK
            </div>
            <p className="font-sans text-xs text-[#7C8290]">
              Both devices compute the canonical digest <code className="text-[#F3F4F6]">SHA-256(initiatorPub32 || responderPub32)</code> and map the first 4 bytes into 64 distinct emojis (24 bits of out-of-band verification).
            </p>
            <div className="rounded-[4px] border border-[#23262E] bg-[#111215] p-2 text-[10px] text-[#F3F4F6]">
              SAS[0..3] = TABLE[digest[i] &amp; 0x3F] · e.g. 🦊 Fox · 🚀 Rocket · ⚓ Anchor · 🌵 Cactus
            </div>
          </div>

          <div className="hw-recessed space-y-2 rounded-[5px] p-3.5 font-mono text-[11px]">
            <div className="font-semibold text-[#10B981]">
              3. AES-256-GCM + REPLAY GUARD
            </div>
            <p className="font-sans text-xs text-[#7C8290]">
              Each <code className="text-[#F3F4F6]">ECDH_DATA</code> frame uses a fresh 12B IV, monotonic 32-bit counter, and 9-byte AAD. Replayed frames (<code className="text-[#F3F4F6]">counter &lt;= lastCounter</code>) are strictly rejected.
            </p>
            <div className="rounded-[4px] border border-[#23262E] bg-[#111215] p-2 text-[10px] text-[#F3F4F6]">
              AAD = sessionId(4B) || counterBE(4B) || FLG(1B) · destroySession() zeroes RAM
            </div>
          </div>
        </div>
      </div>

      {/* DSP & Security Architecture Grid */}
      <div className="grid flex-1 grid-cols-1 md:grid-cols-2">
        <div className="space-y-3 border-b border-[#23262E] bg-[#0A0B0D] p-4 sm:p-5 md:border-r md:border-b-0">
          <div className="flex items-center gap-2">
            <Waves className="h-4 w-4 text-[#FF5500]" />
            <h3 className="text-xs font-semibold uppercase tracking-wider text-[#F3F4F6]">
              Binary FSK Modulation &amp; FFT Bin Math
            </h3>
          </div>
          <p className="text-xs leading-relaxed text-[#7C8290]">
            SonicDrop encodes bits using Continuous-Phase Binary Frequency-Shift Keying (CP-BFSK) with a 4 ms linear/cosine attack-release envelope to eliminate acoustic speaker clicks and spectral splatter.
          </p>
          <div className="hw-recessed space-y-1.5 rounded-[5px] p-3.5 font-mono text-xs text-[#F3F4F6]">
            <div>s(t) = A(t) · sin(2π · f_bit · t)</div>
            <div>Δf_bin = F_s / N_fft = 48,000 / 2048 ≈ 23.44 Hz/bin</div>
            <div>SNR(dB) = max(P(f0), P(f1)) − median(P_adjacent_noise)</div>
          </div>
          <div className="space-y-1.5 pt-1">
            {Object.values(CARRIER_BANDS).map((b) => (
              <div
                key={b.id}
                className="flex items-center justify-between rounded-[4px] border border-[#23262E] bg-[#111215] px-3 py-2 font-mono text-[11px]"
              >
                <span className="text-[#F3F4F6]">{b.name}</span>
                <span className="text-[#FF5500]">
                  {b.modulation === '16fsk'
                    ? `${b.freq0}–${b.freq1} Hz (16-FSK · 4 bits/sym)`
                    : `${b.freq0} Hz / ${b.freq1} Hz`}
                </span>
              </div>
            ))}
          </div>
        </div>

        <div className="space-y-3 bg-[#111215] p-4 sm:p-5">
          <div className="flex items-center gap-2">
            <Cpu className="h-4 w-4 text-[#FF5500]" />
            <h3 className="text-xs font-semibold uppercase tracking-wider text-[#F3F4F6]">
              Clock-Drift Recovery &amp; Two-Way Acoustic ACK
            </h3>
          </div>
          <p className="text-xs leading-relaxed text-[#7C8290]">
            Browser microphones are captured with <code className="text-[#F3F4F6]">echoCancellation: false</code>, <code className="text-[#F3F4F6]">noiseSuppression: false</code>, and <code className="text-[#F3F4F6]">autoGainControl: false</code> so OS voice filters do not notch out 14–19 kHz carriers.
          </p>
          <div className="hw-recessed space-y-2.5 rounded-[5px] p-3.5 text-xs text-[#7C8290]">
            <div className="flex items-start gap-2">
              <Radio className="mt-0.5 h-4 w-4 shrink-0 text-[#FF5500]" />
              <span>
                <strong className="text-[#F3F4F6]">Early/Late Edge Tracking:</strong> Each detected 0↔1 transition nudges the symbol sampling phase toward <code className="font-mono text-[#F3F4F6]">t_edge + 0.5·T_bit</code> (45% proportional loop gain) to absorb crystal clock drift.
              </span>
            </div>
            <div className="flex items-start gap-2">
              <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-[#10B981]" />
              <span>
                <strong className="text-[#F3F4F6]">Acoustic ACK Handshake:</strong> When ACK is requested, the receiver emits a dual-tone <code className="font-mono text-[#F3F4F6]">19.2 kHz → 19.6 kHz</code> (280 ms) chirp upon valid CRC-8; the sender confirms delivery or auto-retries up to 2 times.
              </span>
            </div>
            <div className="flex items-start gap-2">
              <Lock className="mt-0.5 h-4 w-4 shrink-0 text-[#FF5500]" />
              <span>
                <strong className="text-[#F3F4F6]">Broadcast PIN Vault (v1.0):</strong> Remains intact for 1-to-many room sharing via PBKDF2-SHA256 (100,000 iterations) + AES-GCM-256 inside <code className="font-mono text-[#F3F4F6]">crypto.subtle</code>.
              </span>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
