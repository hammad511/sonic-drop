# SonicDrop v2.0.0 — Offline Acoustic Air-Gap Data Transfer & Protocol Analyzer

**SonicDrop** is a zero-network, browser-native acoustic modem and Software-Defined Radio (SDR) protocol analyzer that transmits encrypted text, URLs, Wi-Fi credentials, code snippets, and contact cards between devices purely through sound waves using built-in speakers and microphones via the **Web Audio API** and **Web Crypto API**.

Zero internet. Zero Bluetooth. Zero pairing. Zero backend servers.

---

## Problem Statement

Transferring short secrets, Wi-Fi passwords, OTP recovery keys, links, or emergency broadcasts between nearby devices often fails when:
- Devices are air-gapped, offline, or on isolated guest/corporate VLANs.
- Cross-platform wireless sharing (AirDrop vs. Nearby Share) is incompatible or disabled.
- QR codes cannot be scanned across a room, in poor lighting, or simultaneously by an entire audience.
- Pre-sharing a PIN or password over a room is impractical or insecure against eavesdroppers.

## Solution & Key Features

SonicDrop turns any modern laptop, tablet, or smartphone browser into a precision **Binary Frequency-Shift Keying (BFSK)** acoustic transceiver, live spectrum analyzer, and zero-secret E2EE communicator:

- **v2.0.0 Zero-Secret 1-to-1 E2EE Session (`X25519 + HKDF-SHA256 + 4-Emoji SAS`)**
  - **Ephemeral X25519 Key Agreement:** Generates RAM-only ephemeral keypairs (`crypto.subtle`) and exchanges compact 32-byte raw public keys over sound (`ECDH_INIT` / `ECDH_REPLY`) with zero pre-shared passwords.
  - **HKDF-SHA256 Key Derivation:** Derives a session-bound 256-bit `AES-GCM` key (`info: "SonicDrop-v2-X25519-AES256GCM"`, `salt: sessionId`) and immediately zeroizes intermediate shared secret bytes.
  - **4-Emoji Short Authentication String (SAS):** Canonical `SHA-256(initiatorPubKey32 || responderPubKey32)` maps to 4 unambiguous emojis with text labels (e.g., `🦊 Fox · 🚀 Rocket · ⚓ Anchor · 🌵 Cactus`) so both users can visually or verbally confirm zero MITM key substitution.
  - **Authenticated Encryption & Replay Guard:** Every `ECDH_DATA` frame uses a fresh 12-byte random IV, monotonic 32-bit `messageCounter`, and 9-byte AAD (`sessionId || messageCounter || packetFlags`). Replayed acoustic captures (`counter <= lastReceivedCounter`) are strictly rejected.
  - **RAM-Only Zeroization:** `End Session & Wipe Keys` calls `destroySession()` to overwrite buffers and clear all key references from memory.
- **Public & AES-256 PIN Broadcast Mode (1-to-Many)**
  - Broadcast unencrypted or PBKDF2-SHA256 + AES-GCM-256 PIN-protected payloads to an entire room simultaneously with optional repeat-broadcast looping.
- **Multi-Band Acoustic Carrier Modes**
  - **Ultrasonic Stealth (`17.6 kHz / 18.6 kHz`)**: Above human hearing and immune to room chatter/speech.
  - **Near-Ultrasonic Balanced (`14.5 kHz / 15.5 kHz`)**: High reliability across older laptop/mobile speakers and mics.
  - **Audible Robust (`1.8 kHz / 2.4 kHz`)**: Guaranteed fallback for any speaker/microphone pair or high-noise environments.
- **Resilient Framing, Compression & Error Correction**
  - Lightweight dictionary + LZ77 compression (applied strictly when `compressedBytes.length < rawBytes.length`).
  - **Extended Hamming(7,4) + SECDED Forward Error Correction (FEC)** automatically repairs single-bit flips across `STANDARD`, `ECDH_INIT`, `ECDH_REPLY`, and `ECDH_DATA` frames.
  - **CRC-8/SMBUS (`0x07`)** verification rejects unrecoverable multi-bit corruption.
- **Hardware Studio SDR Interface & Noise Lab**
  - Matte dark studio aesthetic (`#0A0B0D` / `#111215`, Signal Orange `#FF5500` carrier markers), 56px single-row command bar, and Saleae/Wireshark-style 16-column interactive hex byte matrix.
  - Live **2048-point FFT Frequency Spectrum Analyzer**, **Scrolling Waterfall Spectrogram**, SNR meter, clock-drift recovery, two-way `19.2 -> 19.6 kHz` acoustic ACK chirp, and 3-second hardware calibration sweep.
  - Single-device **Noise Lab** with live white/pink noise injection, Hamming FEC fault bench, and an end-to-end **Alice ↔ Bob X25519 + 4-Emoji SAS + Replay Guard** simulator.

---

## Security Comparison: Broadcast / PIN vs. v2.0.0 X25519 E2EE

| Capability | Broadcast / PIN Mode (v1.0) | Zero-Secret 1-to-1 E2EE Mode (v2.0.0) |
| :--- | :--- | :--- |
| **Topology** | 1-to-Many (entire room simultaneously) | 1-to-1 dedicated authenticated session |
| **Pre-Shared Secret Required?** | Yes (shared PIN/passphrase if locked) | **No (Zero-Secret)** — ephemeral X25519 ECDH |
| **Key Exchange & KDF** | `PBKDF2-SHA256` (100,000 iterations) | `X25519` (32B raw pubkeys) + `HKDF-SHA256` |
| **Forward Secrecy** | No (compromised PIN decrypts recorded audio) | **Yes** — ephemeral RAM-only keys wiped on session end |
| **Anti-MITM Verification** | Out-of-band PIN secrecy | **4-Emoji SAS** (`SHA-256(initPub || respPub)`, 24-bit) |
| **Replay Protection** | None (stateless broadcast) | **Strict Monotonic Counter** (`counter > lastCounter`) + AAD |
| **Cipher & Integrity** | `AES-256-GCM` (+36 B overhead) | `AES-256-GCM` with `AAD = SID \|\| CTR \|\| FLG` (+32 B) |
| **Best Use Case** | Room Wi-Fi sharing, talks, emergency broadcasts | Sensitive OTPs, private keys, 1-to-1 air-gapped secrets |

---

## System Architecture (v2.0.0)

```mermaid
sequenceDiagram
    participant Alice as Alice (Initiator)
    participant Air as Acoustic Air-Gap (FSK + Hamming FEC + CRC-8)
    participant Bob as Bob (Responder)

    Note over Alice: Generate ephemeral X25519 keypair + 4B sessionId
    Alice->>Air: ECDH_INIT [FLG=0x40 | 32B initPub | 4B sessionId]
    Air->>Bob: Decode + Hamming(7,4) Repair + CRC-8 Verify

    Note over Bob: Generate ephemeral X25519 keypair<br/>Derive K_aes via HKDF-SHA256<br/>Compute 4-Emoji SAS = SHA256(initPub || respPub)
    Bob->>Air: ECDH_REPLY [FLG=0x80 | 32B respPub | 4B sessionId]
    Air->>Alice: Decode + Hamming(7,4) Repair + CRC-8 Verify

    Note over Alice: Derive identical K_aes via HKDF-SHA256<br/>Compute canonical 4-Emoji SAS
    Alice-->>Bob: Out-of-Band Visual/Verbal 4-Emoji SAS Match (🦊🚀⚓🌵)

    Note over Alice: Seal msg #1 with AES-256-GCM<br/>AAD = sessionId || counter(1) || FLG(0xC1)
    Alice->>Air: ECDH_DATA [FLG=0xC1 | 4B Ctr | 12B IV | CT+16B Tag]
    Air->>Bob: Verify CRC-8, Counter > lastCounter, and GCM AAD Tag
```

---

## Packet Frame Specification (v2.0.0)

```text
+------------------+---------------+----------------+-------------------+----------------------------+------------------+
| Sync Preamble    | Control Flags | Payload Length | Payload Bytes     | Hamming(7,4) FEC Parities  | CRC-8 Checksum   |
| 1 Byte (0xAB)    | 1 Byte (FLG)  | 1 Byte (N)     | N Bytes (0..255)  | N Bytes (2N parity nibbles)| 1 Byte (Poly 0x07)|
+------------------+---------------+----------------+-------------------+----------------------------+------------------+
```

### Control Flags (`FLG`) Bit Layout

| Bits | Mask | Field | Values |
| :--- | :--- | :--- | :--- |
| `7..6` | `0xC0` | **Packet Type** | `00` = `STANDARD`, `01` = `ECDH_INIT`, `10` = `ECDH_REPLY`, `11` = `ECDH_DATA` |
| `5..3` | `0x38` | **Payload Kind** | `0` = Text, `1` = URL, `2` = Wi-Fi, `3` = Code, `4` = Contact |
| `2` | `0x04` | **ACK Request** | `1` = Receiver emits `19.2 → 19.6 kHz` acoustic ACK chirp |
| `1` | `0x02` | **Compressed** | `1` = Dictionary + LZ77 compressed (`STANDARD` frames only) |
| `0` | `0x01` | **Encrypted** | `1` = AES-256-GCM ciphertext (`PIN` or `ECDH_DATA`) |

---

## Tech Stack

| Layer | Technology |
| :--- | :--- |
| Frontend Framework | React 19, TypeScript 5.8 (Strict Mode, zero `any`) |
| Build & Bundler | Vite 6 |
| Styling & Icons | Tailwind CSS v4, Lucide React |
| DSP & Acoustic Engine | Native Web Audio API (`OscillatorNode`, `GainNode`, `AnalyserNode`, `AudioBufferSourceNode`) |
| Cryptography | Native Web Crypto API (`X25519`, `HKDF-SHA256`, `PBKDF2-SHA256`, `AES-256-GCM`) |
| Testing | Vitest 3 |

---

## Setup & Run Instructions

### Prerequisites
- **Node.js** `>= 20.x` (tested on Node 24)
- **npm** `>= 10.x`
- Modern Chromium, Firefox, or Safari browser with native Web Crypto `X25519` support (`localhost` or `HTTPS`)

```bash
# 1. Clone the repository
git clone https://github.com/hammad511/sonic-drop.git
cd sonic-drop

# 2. Install dependencies
npm install

# 3. Launch the development server
npm run dev
```

### Testing & Production Build

```bash
# Run all protocol, FEC, CRC-8, PIN Vault, and X25519 ECDH/SAS unit tests
npm test

# Strict TypeScript check + production bundle
npm run build
```

---

## Project Structure

```text
src/
├── crypto/
│   ├── ecdhSession.ts         # Ephemeral X25519 ECDH, HKDF-SHA256, 4-Emoji SAS, Replay Guard
│   └── __tests__/
│       └── ecdhSession.test.ts# Vitest suite for X25519, SAS, MITM, Replay, and ECDH framing
├── audio/
│   ├── config.ts              # Carrier bands, symbol speeds, ACK & FLG bitmask constants
│   ├── protocol.ts            # Frame codec, LZ compression, Hamming(7,4) FEC, CRC-8, ECDH codecs
│   ├── transmitter.ts         # Click-free CP-BFSK Web Audio transmitter + broadcast loop
│   ├── receiver.ts            # FFT AnalyserNode demodulator, SNR, debounce & drift recovery
│   ├── handshake.ts           # Dual-tone 19.2->19.6 kHz ACK chirp + auto-retry orchestrator
│   ├── calibrator.ts          # 3-second 1.5–19.5 kHz hardware frequency response sweep
│   ├── loopback.ts            # Virtual noisy Web Audio loopback bus + FEC fault bench
│   └── __tests__/
│       └── protocol.test.ts   # Vitest suite for codec, FEC, CRC-8, PIN crypto, and parsers
├── utils/
│   ├── crypto.ts              # PBKDF2-SHA256 + AES-GCM-256 PIN Broadcast Vault
│   └── payloadParser.ts       # Smart Wi-Fi/URL/Code/vCard parsers, presets, JSON/CSV export
└── components/
    ├── HeaderTelemetryBar.tsx # 56px single-row command bar & global hardware controls
    ├── EcdhHandshakePanel.tsx # 3-step X25519 + 4-Emoji SAS interactive verification UI
    ├── TransmitConsole.tsx    # Broadcast / E2EE console + 16-column Saleae byte analyzer
    ├── ReceiveConsole.tsx     # Mic receiver, auto ECDH_REPLY, state machine & packet feed
    ├── SpectrumVisualizer.tsx # Dual HTML5 Canvas FFT spectrum + waterfall spectrogram
    ├── SmartPayloadCard.tsx   # Interactive Wi-Fi, URL, Code, vCard, PIN Vault, and E2EE cards
    ├── LoopbackLab.tsx        # Noise Lab + FEC bench + Alice↔Bob X25519/SAS/Replay simulator
    ├── CalibrationModal.tsx   # 3-second hardware calibration sweep modal
    └── ProtocolDocsTab.tsx    # Interactive v2.0.0 FSK & X25519 protocol specification
```

---

## License & Changelog

- See [CHANGELOG.md](./CHANGELOG.md) for full release history.
- Contributions welcome — see [CONTRIBUTING.md](./CONTRIBUTING.md).
- Released under the [MIT License](./LICENSE).
