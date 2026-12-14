# SonicDrop — Offline Acoustic Air-Gap Data Transfer & Protocol Analyzer

**SonicDrop** is a zero-network, browser-native acoustic modem and Software-Defined Radio (SDR) protocol analyzer that transmits encrypted text, URLs, Wi-Fi credentials, code snippets, and contact cards between devices purely through sound waves using built-in speakers and microphones via the **Web Audio API** and **Web Crypto API**.

Zero internet. Zero Bluetooth. Zero pairing. Zero backend servers.

---

## Problem Statement

Transferring short secrets, Wi-Fi passwords, OTP recovery keys, links, or emergency broadcasts between nearby devices often fails when:
- Devices are air-gapped, offline, or on isolated guest/corporate VLANs.
- Cross-platform wireless sharing (AirDrop vs. Nearby Share) is incompatible or disabled.
- QR codes cannot be scanned across a room, in poor lighting, or simultaneously by an entire audience.
- Cloud pasteboards expose sensitive credentials to third-party servers.

## Solution & Key Features

SonicDrop turns any modern laptop, tablet, or smartphone browser into a precision **Binary Frequency-Shift Keying (BFSK)** acoustic transceiver and live spectrum analyzer:

- **Multi-Band Acoustic Carrier Modes**
  - **Ultrasonic Stealth (`17.6 kHz / 18.6 kHz`)**: Above human hearing and immune to room chatter/speech.
  - **Near-Ultrasonic Balanced (`14.5 kHz / 15.5 kHz`)**: High reliability across older laptop/mobile speakers and mics.
  - **Audible Robust (`1.8 kHz / 2.4 kHz`)**: Guaranteed fallback for any speaker/microphone pair or high-noise environments.
- **Resilient Framing, Compression & Error Correction**
  - Lightweight dictionary + LZ77 compression for URLs, Wi-Fi configs, JSON, and code snippets.
  - **Extended Hamming(7,4) + SECDED Forward Error Correction (FEC)** automatically repairs single-bit flips caused by room echoes and multipath interference.
  - **CRC-8/SMBUS (`0x07`)** verification rejects unrecoverable multi-bit corruption.
- **Click-Free Continuous-Phase FSK Transmitter**
  - Sine-wave `OscillatorNode` with 4 ms smooth amplitude attack/release envelopes and carrier transitions to eliminate speaker clicks.
  - Configurable symbol rates (**Standard 11 bps** vs. **Turbo 18 bps**) and **Repeat Room Broadcast** loop mode.
- **Real-Time SDR Receiver & Live Visualizers**
  - Explicitly disables browser voice processing (`echoCancellation: false`, `noiseSuppression: false`, `autoGainControl: false`).
  - Live **2048-point FFT Frequency Spectrum Analyzer** with Bit-0 / Bit-1 target markers and peak-hold trace.
  - Real-time **Scrolling Waterfall Spectrogram** heat map, **SNR dB meter**, and 4-stage demodulator state machine (`IDLE → PREAMBLE LOCK → DECODING → FEC/CRC VERIFIED`) with edge-tracked clock-drift recovery.
- **Two-Way Acoustic ACK Handshake**
  - Optional delivery confirmation: receiver emits a dual-tone `19.2 kHz → 19.6 kHz` acoustic ACK chirp upon valid CRC-8; sender confirms delivery or auto-retries up to 2 times.
- **3-Second Hardware Frequency Calibration Sweep**
  - Automated `1.5 kHz → 19.5 kHz` self-test that profiles speaker/microphone frequency response and recommends the optimal carrier band.
- **Zero-Knowledge Acoustic Vault (`AES-GCM-256`)**
  - Optional PIN/passphrase encryption using browser-native `crypto.subtle` (`PBKDF2-SHA256` 100,000 iterations + `AES-GCM-256`).
- **Smart Payload Cards & Single-Device Loopback Lab**
  - Auto-renders interactive cards for Wi-Fi configs, URLs (with safety checks), code snippets, vCards, and OTP secrets, with JSON/CSV export.
  - Built-in **Acoustic Loopback Lab** routes live Web Audio FSK signals + white/pink noise injection directly into the DSP receiver for single-device testing.

---

## Tech Stack

| Layer | Technology |
| :--- | :--- |
| Frontend Framework | React 19, TypeScript 5.8 (Strict Mode, zero `any`) |
| Build & Bundler | Vite 6 |
| Styling & Icons | Tailwind CSS v4, Lucide React |
| DSP & Acoustic Engine | Native Web Audio API (`OscillatorNode`, `GainNode`, `AnalyserNode`, `AudioBufferSourceNode`) |
| Cryptography | Native Web Crypto API (`PBKDF2-SHA256`, `AES-GCM-256`) |
| Testing | Vitest 3 |

---

## System Architecture

```mermaid
flowchart LR
    subgraph TX["Transmitter Pipeline (Browser A)"]
        A[User Payload\nText / URL / Wi-Fi / Code] --> B{AES-GCM-256\nPIN Lock?}
        B -- Yes --> C[PBKDF2 + AES-GCM\n8B Salt + 12B IV + Tag]
        B -- No --> D[LZ / Dictionary\nCompressor]
        C --> E[Frame Builder\n0xAB + Flags + Len + Hamming FEC + CRC-8]
        D --> E
        E --> F[CP-BFSK Oscillator\n4ms Click-Free Envelope]
    end

    F == "Acoustic Air-Gap\n(1.8–18.6 kHz Sound Waves)" ==> G

    subgraph RX["Receiver Pipeline (Browser B)"]
        G[Mic Capture\nEC=OFF NS=OFF AGC=OFF] --> H[2048-pt FFT Analyser\nSNR & Waterfall Canvas]
        H --> I[Bit Synchronizer\nDebounce + Drift Recovery]
        I --> J[Hamming 7,4 Repair\n+ CRC-8 Verification]
        J --> K{ACK Requested?}
        K -- Yes --> L[Emit 19.2 -> 19.6 kHz\nAcoustic ACK Chirp]
        J --> M[Smart Payload Cards\nWi-Fi / URL / Code / Vault]
    end

    L -. "Two-Way ACK" .-> F
```

---

## Packet Frame Specification

Every SonicDrop transmission uses the following deterministic byte-aligned acoustic frame:

```text
+------------------+---------------+----------------+-------------------+----------------------------+------------------+
| Sync Preamble    | Control Flags | Payload Length | Payload Bytes     | Hamming(7,4) FEC Parities  | CRC-8 Checksum   |
| 1 Byte (0xAB)    | 1 Byte        | 1 Byte (N)     | N Bytes (0..255)  | N Bytes (2N parity nibbles)| 1 Byte (Poly 0x07)|
+------------------+---------------+----------------+-------------------+----------------------------+------------------+
```

| Field | Size | Details |
| :--- | :--- | :--- |
| **Sync Preamble** | 8 bits (`10101011` / `0xAB`) | Alternating clock-training edges ending in `11` delimiter. |
| **Control Flags** | 8 bits | Bit 0: `Encrypted`, Bit 1: `Compressed`, Bit 2: `ACK Request`, Bits 3–5: `Payload Kind`. |
| **Payload Length** | 8 bits (`uint8`) | Wire payload byte count `N` (0–255 bytes). |
| **Payload Bytes** | `N` bytes | Compressed UTF-8 or `[8B Salt][12B IV][AES-GCM Ciphertext + 16B Tag]`. |
| **Hamming(7,4) FEC** | `N` bytes | Extended Hamming(7,4)+SECDED parity nibble for every high/low payload nibble (`p1, p2, p3, p0`). Repairs any single-bit flip per 4-bit nibble. |
| **CRC-8 Checksum** | 8 bits | CRC-8/SMBUS (`0x07`) computed over `[Flags, Length, ...Payload]` to catch unrecoverable multi-bit corruption. |

---

## Setup & Run Instructions

### Prerequisites
- **Node.js** `>= 20.x` (tested on Node 24)
- **npm** `>= 10.x`
- A modern Chromium, Firefox, or Safari browser (microphone access requires `localhost` or `HTTPS`)

### Installation & Local Development

```bash
# 1. Clone the repository
git clone https://github.com/sonicdrop/sonicdrop.git
cd sonicdrop

# 2. Install dependencies
npm install

# 3. Launch the development server
npm run dev
```

Open the printed `http://localhost:5173` URL in your browser.

> **Tip for Single-Device Testing:** Open the **Acoustic Loopback Lab** tab to stream live Web Audio FSK frames with adjustable white/pink noise directly into the real FFT receiver — no second device or microphone required!

### Production Build

```bash
npm run build
npm run preview
```

---

## Testing Instructions

SonicDrop includes automated Vitest unit tests covering packet framing, dictionary/LZ compression, exhaustive Hamming(7,4) single-bit correction across all data and parity positions, CRC-8 corruption detection, smart payload parsing, and Web Crypto AES-GCM-256 encryption/decryption:

```bash
# Run the full test suite once
npm test

# Run tests in watch mode during development
npm run test:watch

# Strict TypeScript type checking
npm run typecheck
```

---

## Project Structure

```text
src/
├── audio/
│   ├── config.ts              # Carrier bands, symbol speeds, ACK & protocol constants
│   ├── protocol.ts            # Frame codec, LZ/dict compression, Hamming(7,4) FEC, CRC-8
│   ├── transmitter.ts         # Click-free CP-BFSK Web Audio transmitter + broadcast loop
│   ├── receiver.ts            # FFT AnalyserNode demodulator, SNR, debounce & drift recovery
│   ├── handshake.ts           # Dual-tone 19.2->19.6 kHz ACK chirp + auto-retry orchestrator
│   ├── calibrator.ts          # 3-second 1.5–19.5 kHz hardware frequency response sweep
│   ├── loopback.ts            # Virtual noisy Web Audio loopback bus + FEC fault bench
│   └── __tests__/
│       └── protocol.test.ts   # Vitest suite for codec, FEC, CRC-8, crypto, and parsers
├── utils/
│   ├── crypto.ts              # PBKDF2-SHA256 + AES-GCM-256 Zero-Knowledge Acoustic Vault
│   └── payloadParser.ts       # Smart Wi-Fi/URL/Code/vCard parsers, presets, JSON/CSV export
└── components/
    ├── HeaderTelemetryBar.tsx # Branding, band/speed selectors, sample-rate badge, calibration
    ├── CalibrationModal.tsx   # Interactive 3s frequency sweep visualization
    ├── SpectrumVisualizer.tsx # Dual HTML5 Canvas FFT spectrum + waterfall spectrogram
    ├── TransmitConsole.tsx    # Composer, presets, AES lock, ACK toggle, live hex/bit inspector
    ├── ReceiveConsole.tsx     # Mic receiver, state machine, SNR meter, history & export
    ├── SmartPayloadCard.tsx   # Interactive decoded Wi-Fi, URL, Code, vCard, and Vault cards
    ├── LoopbackLab.tsx        # Single-device noisy acoustic loopback & FEC stress lab
    └── ProtocolDocsTab.tsx    # Interactive FSK frame explorer & DSP math reference
```

---

## Team Contributions

- **DSP & Acoustic Modem Engine**: Multi-band CP-BFSK modulation, 4 ms click-free envelope shaping, 2048-point FFT SNR estimation, edge-tracked clock-drift recovery, two-way ACK chirp handshake, and hardware calibration sweep.
- **Protocol & Error-Control Coding**: Deterministic packet framing, dictionary + LZ77 payload compression, extended Hamming(7,4) FEC parity engine, and CRC-8/SMBUS verification.
- **Cryptography & Smart Payload Layer**: Browser-native PBKDF2 + AES-GCM-256 zero-knowledge encryption vault, Wi-Fi/URL/Code/vCard parsers, and JSON/CSV telemetry export.
- **Mission-Control UI & Visualizations**: Teenage Engineering / SDR-inspired interface, live Canvas FFT spectrum & waterfall spectrogram, single-device Loopback Lab, and interactive Protocol Docs.

---

## Contributing

Contributions are welcome! Please read [CONTRIBUTING.md](./CONTRIBUTING.md) before opening a pull request.

## License

Released under the [MIT License](./LICENSE).

## Acknowledgements

- Inspired by Software-Defined Radio (SDR) analyzers, Teenage Engineering industrial instrument design, and classic acoustic FSK data-over-sound modems.
- Powered entirely by open web standards: the W3C **Web Audio API** and **Web Crypto API**.
