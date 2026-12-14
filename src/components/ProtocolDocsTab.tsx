import { useState } from 'react';
import {
  BookOpen,
  Cpu,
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
    bitLayout: '[7..6: rsv][5..3: Kind][2: ACK][1: LZ][0: AES]',
    summary:
      'Bitfield signaling AES-GCM-256 encryption, LZ/dictionary compression, ACK handshake request, and smart payload kind.',
    details: [
      'Bit 0 (0x01): Payload is encrypted via PBKDF2 + AES-GCM-256.',
      'Bit 1 (0x02): Payload uses lightweight dictionary + LZ77 compression.',
      'Bit 2 (0x04): Receiver should emit a 19.2 -> 19.6 kHz acoustic ACK chirp on valid CRC-8.',
      'Bits 3–5 (0x38): Payload type hint (0=Text, 1=URL, 2=Wi-Fi, 3=Code, 4=Contact).',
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
      'Allows dynamic frame lengths from 4 bytes up to 514 bytes total (255B payload + 255B FEC + 4B overhead).',
      'Protected by the trailing CRC-8 checksum to catch length-byte bit errors immediately.',
    ],
  },
  {
    id: 'payload',
    name: 'Payload Bytes',
    size: 'N Bytes',
    bitLayout: '[Compressed UTF-8] or [8B Salt + 12B IV + Ciphertext + 16B Tag]',
    summary:
      'Carries either LZ-compressed UTF-8 text or zero-knowledge AES-GCM-256 ciphertext.',
    details: [
      'Dictionary compression shrinks common prefixes like https://github.com/ and WIFI:S:...;T:WPA;P: by up to 40%.',
      'Compression is automatically skipped if it does not strictly reduce byte length or when AES encryption is active.',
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
      'p1 = d1 ⊕ d2 ⊕ d4 · p2 = d1 ⊕ d3 ⊕ d4 · p3 = d2 ⊕ d3 ⊕ d4 · p0 = overall even parity.',
      'Computes 3-bit syndrome S = (s3 s2 s1)₂ to pinpoint and flip back any single corrupted data or parity bit.',
      'Can repair up to 2 corrupted bits per payload byte (1 in high nibble + 1 in low nibble) with zero retransmission.',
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
      'Prevents corrupted characters or malformed URLs from ever appearing as verified payloads.',
    ],
  },
];

export function ProtocolDocsTab() {
  const [selectedId, setSelectedId] = useState<string>('preamble');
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
                Interactive Acoustic FSK Packet Frame Specification
              </h2>
              <p className="font-mono text-[11px] text-[#7C8290]">
                Click any frame field below to inspect its bit layout, math, and error-resilience role
              </p>
            </div>
          </div>
          <span className="rounded-[4px] border border-[#23262E] bg-[#17191E] px-2.5 py-1 font-mono text-[10px] text-[#7C8290]">
            OPEN SPECIFICATION · MIT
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
                  {b.freq0} Hz / {b.freq1} Hz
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
                <strong className="text-[#F3F4F6]">Zero-Knowledge Vault:</strong> Optional PIN encryption derives a 256-bit key via PBKDF2-SHA256 (100,000 iterations) + AES-GCM-256 with random 8B salt and 12B IV entirely offline inside <code className="font-mono text-[#F3F4F6]">crypto.subtle</code>.
              </span>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
