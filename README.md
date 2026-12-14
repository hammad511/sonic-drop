# SonicDrop

[![License: MIT](https://img.shields.io/badge/License-MIT-10B981.svg)](./LICENSE)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.8-3178C6.svg)](https://www.typescriptlang.org/)
[![React](https://img.shields.io/badge/React-19-61DAFB.svg)](https://react.dev/)
[![Web Audio + Web Crypto](https://img.shields.io/badge/APIs-Web%20Audio%20%2B%20Web%20Crypto-FF5500.svg)](https://developer.mozilla.org/en-US/docs/Web/API/Web_Audio_API)

**SonicDrop** (`v2.0.0`) is a browser-native acoustic data-over-sound studio and protocol analyzer engineered for air-gapped, device-to-device data transfer. Powered exclusively by the W3C **Web Audio API** and **Web Crypto API**, it transmits encrypted text, URLs, Wi-Fi credentials, code snippets, and contact cards through ordinary laptop and smartphone speakers and microphones—with zero internet, zero Bluetooth, zero pairing, and zero backend servers.

---

## 2. Problem Statement

Sharing short links, Wi-Fi passwords, OTP recovery keys, or code snippets between nearby devices remains surprisingly fragile and risky when networks are unavailable or untrusted:

- **Wireless Pairing Friction:** Bluetooth and OS-specific sharing protocols (AirDrop vs. Nearby Share) fail across mixed platforms, isolated corporate/guest VLANs, or air-gapped workstations.
- **QR Code Limitations:** Camera scanning degrades under screen glare, sharp viewing angles, broken cameras, or when broadcasting a link simultaneously to an entire room.
- **Cloud Exposure:** Pasting credentials into cloud sync tools, chat apps, or web pasteboards leaks secrets to third-party servers.
- **Open Acoustic Eavesdropping & Interference:** Raw sound waves travel across an open room where anyone within earshot can record or replay them, while room echoes and ambient noise easily flip individual acoustic symbols.

---

## 3. Solution & Key Features

SonicDrop transforms any modern web browser into a matte hardware-inspired acoustic transceiver, error-correcting modem, and real-time spectrum analyzer:

- **Multi-Band Continuous-Phase BFSK Modem (`src/audio/`)**
  - **18kHz Stealth (`17.6 / 18.6 kHz`):** Ultrasonic carrier pair above typical adult hearing and immune to room speech.
  - **15kHz Balanced (`14.5 / 15.5 kHz`):** Near-ultrasonic carrier pair tuned for older laptop speakers and mobile microphones.
  - **2.1kHz Audible (`1.8 / 2.4 kHz`):** Guaranteed audible fallback for constrained hardware or high-noise rooms.
  - Selectable baud rates (**Standard `11 bps`** vs. **Turbo `18 bps`**), 4 ms click-free linear/cosine amplitude ramping, optional **Repeat Room Broadcast** looping, two-way **Acoustic ACK (`19.2 → 19.6 kHz`)** with up to 2 auto-retries, and a 3-second automated `1.5–19.5 kHz` **Hardware Calibration Sweep**.
- **Deterministic Framing, Compression & Error Correction (`src/audio/protocol.ts`)**
  - Structured acoustic frame: `PRE (0xAB) | FLG | LEN | DATA | FEC | CRC-8`.
  - Lightweight dictionary + LZ77 compression (strictly bypassed when `compressedBytes.length >= rawBytes.length`).
  - **Extended Hamming(7,4) + SECDED Forward Error Correction (FEC)** repairs single-bit flips per 4-bit nibble across both data and parity bytes, paired with **CRC-8/SMBUS (`0x07`)** verification to reject unrecoverable multi-bit bursts.
- **Hybrid Acoustic Security (`src/utils/crypto.ts` & `src/crypto/ecdhSession.ts`)**
  - **Broadcast / PIN Mode (1-to-Many):** Public broadcasts or optional zero-knowledge **AES-256-GCM** encryption derived from a shared PIN/passphrase via **PBKDF2-SHA256** (`100,000` iterations).
  - **1-to-1 E2EE Session Mode (Zero-Secret `v2.0.0`):** Ephemeral RAM-only **X25519** ECDH key agreement (`ECDH_INIT` / `ECDH_REPLY`, 32-byte raw public keys), **HKDF-SHA256** key derivation (`info: "SonicDrop-v2-X25519-AES256GCM"`), **4-Emoji Short Authentication String (SAS)** anti-MITM verification (`SHA-256(initiatorPub32 || responderPub32)`), **AES-256-GCM** with 9-byte AAD (`sessionId || messageCounter || FLG`), strict monotonic replay protection (`counter <= lastReceivedCounter` rejected), and explicit `destroySession()` memory zeroization.
- **Hardware Studio Visualizers & Noise Lab (`src/components/`)**
  - Real-time **2048-point FFT Frequency Spectrum** and **Scrolling Waterfall Spectrogram** with explicit microphone DSP bypass (`echoCancellation: false`, `noiseSuppression: false`, `autoGainControl: false`), live SNR meter, edge-tracked clock-drift recovery, and smart decoded payload cards (Wi-Fi, URL safety preview, Code, vCard, OTP) with JSON/CSV export.
  - Saleae/Wireshark-style **16-column Packet Frame Analyzer** with proportional field mapping and per-byte hover telemetry.
  - Single-device **Noise Lab** combining a live virtual Web Audio loopback bus (white/pink noise injection), a deterministic Hamming FEC / CRC-8 fault bench, and an end-to-end **Alice ↔ Bob X25519 + 4-Emoji SAS + Replay Guard** simulator.

---

## 4. Technology Stack

| Layer | Technologies & Implementation |
| :--- | :--- |
| **Frontend** | React 19, TypeScript 5.8 (Strict Mode, zero `any`), Vite 6, Tailwind CSS v4, Lucide Icons (`lucide-react`) |
| **DSP & Audio** | Browser-native Web Audio API (`OscillatorNode`, `GainNode`, `AnalyserNode` 2048-pt FFT, `AudioBufferSourceNode`), custom CP-BFSK modulator/demodulator, Hamming(7,4)+SECDED FEC, CRC-8/SMBUS |
| **Cryptography** | Browser-native Web Crypto API (`crypto.subtle`) — `AES-256-GCM`, `PBKDF2-SHA256`, `X25519` ECDH, `HKDF-SHA256`, `SHA-256` 4-Emoji SAS |
| **Testing** | Vitest 3 (`src/audio/__tests__/protocol.test.ts` & `src/crypto/__tests__/ecdhSession.test.ts`) |

---

## 5. System Architecture

### Transmit & Receive Signal Pipeline

```text
TRANSMIT PIPELINE (Browser A)
========================================================================================
[ Payload Input ] --> [ Compression / Encryption ] --> [ Packet Framing ]
 (Text/URL/Wi-Fi/      (LZ/Dict OR PBKDF2 AES-GCM       [PRE 0xAB | FLG | LEN | DATA]
  Code/Contact)         OR X25519 + HKDF AES-GCM)             |
                                                              v
[ Speaker Output ] <-- [ CP-BFSK Modulator ] <-------- [ Hamming(7,4) FEC + CRC-8 ]
 (1.8-18.6 kHz)         (Sine Osc + 4ms Ramp)           (N-Byte Parity + 1B CRC)

                         ~~~ Acoustic Air-Gap Channel ~~~

RECEIVE PIPELINE (Browser B)
========================================================================================
[ Microphone Input ] --> [ 2048-pt FFT Demodulator ] --> [ Bit Synchronizer ]
 (EC=OFF NS=OFF           (F0/F1 Peak + Adjacent          (Debounce + 0xAB Preamble
  AGC=OFF)                 Noise Floor SNR dB)             Lock + Drift Recovery)
                                                              |
                                                              v
[ Decoded Smart Feed ] <-- [ Decryption & Replay Guard ] <-- [ Hamming(7,4) FEC & CRC-8 ]
 (Wi-Fi/URL/Code/Vault      (AES-256-GCM + AAD Check          (Auto-Repair 1-Bit Flips
  + Auto ACK/ECDH Reply)     + Counter > lastCounter)          & Reject Bad CRC-8)
```

### Repository Directory Tree

```text
sonic-drop/
├── src/
│   ├── audio/
│   │   ├── config.ts                  # Carrier bands, baud rates, ACK & FLG bitmasks
│   │   ├── protocol.ts                # Frame codec, LZ compression, Hamming(7,4) FEC, CRC-8, ECDH frames
│   │   ├── transmitter.ts             # Click-free CP-BFSK OscillatorNode transmitter & loop mode
│   │   ├── receiver.ts                # 2048-pt FFT demodulator, SNR meter, preamble & drift sync
│   │   ├── handshake.ts               # Dual-tone 19.2->19.6 kHz acoustic ACK chirp & retry logic
│   │   ├── calibrator.ts              # 3-second 1.5-19.5 kHz hardware frequency response sweep
│   │   ├── loopback.ts                # Virtual noisy Web Audio loopback bus & FEC fault bench
│   │   └── __tests__/protocol.test.ts # Codec, compression, Hamming FEC, CRC-8, PIN & parser tests
│   ├── crypto/
│   │   ├── ecdhSession.ts             # Ephemeral X25519, HKDF-SHA256, 4-Emoji SAS & replay guard
│   │   └── __tests__/ecdhSession.test.ts # X25519, SAS/MITM, replay, zeroization & ECDH frame tests
│   ├── utils/
│   │   ├── crypto.ts                  # PBKDF2-SHA256 + AES-256-GCM PIN Broadcast Vault
│   │   └── payloadParser.ts           # Smart Wi-Fi/URL/Code/vCard parsers, presets & JSON/CSV export
│   ├── components/
│   │   ├── HeaderTelemetryBar.tsx     # 56px single-row command bar & radio controls
│   │   ├── EcdhHandshakePanel.tsx     # 3-step X25519 + 4-Emoji SAS interactive stepper
│   │   ├── TransmitConsole.tsx        # Broadcast/E2EE composer + 16-column Packet Frame Analyzer
│   │   ├── ReceiveConsole.tsx         # Live mic receiver, auto ECDH_REPLY, state machine & feed
│   │   ├── SpectrumVisualizer.tsx     # Dual HTML5 Canvas FFT spectrum & waterfall spectrogram
│   │   ├── SmartPayloadCard.tsx       # Interactive decoded payload & AES-256 vault unlock cards
│   │   ├── LoopbackLab.tsx            # Noise Lab virtual bus, FEC bench & X25519/SAS simulator
│   │   ├── CalibrationModal.tsx       # 3-second hardware calibration sweep modal
│   │   └── ProtocolDocsTab.tsx        # Interactive v2.0.0 FSK & X25519 specification view
│   ├── App.tsx                        # Shared RAM-only ECDH controller & workspace shell
│   ├── main.tsx                       # Application entrypoint
│   └── index.css                      # Matte hardware studio design tokens & Tailwind v4
├── LICENSE                            # MIT License
├── CONTRIBUTING.md                    # Contributor setup, testing & PR guide
├── CHANGELOG.md                       # v1.0.0 and v2.0.0 release notes
├── package.json                       # Project metadata, scripts & dependencies
└── vite.config.ts                     # Vite & Vitest configuration
```

---

## 6. Setup & Local Testing Instructions

### Prerequisites
- **Node.js** `>= 20.x` and **npm** `>= 10.x`
- Modern Chromium, Firefox, or Safari browser with Web Audio API and Web Crypto `X25519` support

### Commands

```bash
# 1. Clone the repository
git clone https://github.com/hammad511/sonic-drop.git
cd sonic-drop

# 2. Install dependencies
npm install

# 3. Start the dev server (accessible on localhost and LAN)
npm run dev -- --host

# 4. Run all automated unit tests (16 tests across protocol, FEC, CRC-8, PIN & X25519/SAS)
npm test

# 5. Typecheck and build the production bundle
npm run build
```

### Single-Device Testing (Noise Lab)
No second device or microphone is required to test the full DSP and cryptography stack:
1. Open `http://localhost:5173` and select the **Noise Lab** tab.
2. Click **Power On Bus**, adjust the **Ambient Room Noise Injection** slider (`Pink Noise` or `White Noise`), and click **Transmit Through Noisy Bus** to watch real Web Audio FSK modulation decode live on the FFT spectrum and waterfall spectrogram.
3. Click **Inject 4 Scattered Single-Bit Flips** and **Inject Double-Bit Burst in One Nibble** to verify Hamming(7,4) auto-repair vs. CRC-8 rejection.
4. Click **Test X25519 + SAS Handshake** (optionally toggling **Simulate MITM Key Swap**), send an encrypted `ECDH_DATA` message, and click **Test Replay Attack** to confirm replay rejection.

### Two-Device Phone-to-Laptop Acoustic Testing
> **HTTPS Requirement for Mobile Microphones:** Browsers restrict `navigator.mediaDevices.getUserMedia` and `crypto.subtle` to **secure contexts** (`https://` or `http://localhost`). When testing on a smartphone over LAN or public internet, open SonicDrop via an **`https://`** deployment URL (such as Vercel) or a local HTTPS tunnel so mobile microphone capture and Web Crypto work cleanly.

1. Match the **Carrier Band** (e.g., `18kHz Stealth` or `2.1kHz Audible`) and **Baud Rate** (`11 bps`) on both devices—or click **Calibrate** first to pick the optimal band.
2. On the receiving device, open **Receive** and click **START ACOUSTIC RECEIVER**.
3. On the sending device, open **Transmit** (in either `Broadcast / PIN` or `1-to-1 E2EE (X25519)` mode), set output gain to ~70%, and click **BROADCAST ACOUSTIC PACKET** (or **Start Secure Handshake** for 1-to-1 E2EE, verify the 4-Emoji SAS on both screens, then transmit).

---

## 7. Live Demo & Screenshots

- **Live Demo:** [https://sonic-drop-cyan.vercel.app](https://sonic-drop-cyan.vercel.app)

### Transmit Studio & 16-Column Packet Frame Analyzer
![SonicDrop Transmit Studio](./docs/screenshots/transmit-studio.png)

### Live FFT Frequency Spectrum & Scrolling Waterfall Receive View
![SonicDrop Receive FFT & Waterfall](./docs/screenshots/receive-fft-waterfall.png)

### Zero-Secret X25519 ECDH, 4-Emoji SAS & Replay Guard Verification
![SonicDrop X25519 4-Emoji SAS Verification](./docs/screenshots/ecdh-sas-verification.png)

---

## 8. Team Contributions

| Team Member | Role | Key Contributions |
| :--- | :--- | :--- |
| **Hammad Ali Tariq** | Lead Systems & Protocol Engineer | Designed the CP-BFSK acoustic modem, Hamming(7,4) FEC & CRC-8 packet framing, Web Crypto security layer (AES-256-GCM / X25519 ECDH + 4-Emoji SAS), and system architecture. |
| **Fahad Abbas** | Frontend Studio & DSP Visualization Engineer | Built the matte hardware studio interface, real-time FFT frequency spectrum & waterfall spectrogram, Packet Frame Analyzer, Noise Lab testing workflow, and documentation. |

---

## 9. License

SonicDrop is open-source software released under the **MIT License**:

`Copyright (c) 2026 Hammad Ali Tariq and Fahad Abbas`

See the full license text in [`./LICENSE`](./LICENSE).

---

## 10. Acknowledgements & Third-Party Licenses

SonicDrop relies exclusively on open web standards and permissively licensed open-source tooling verified from `package.json`:

### Open-Source Libraries & Tooling

| Package | Role | License |
| :--- | :--- | :--- |
| **React** & **React DOM** (`react`, `react-dom`) | Component UI library | MIT |
| **Lucide React** (`lucide-react`) | Precision vector icon set | ISC |
| **TypeScript** (`typescript`) | Static type system & strict compiler | Apache-2.0 |
| **Vite** (`vite`, `@vitejs/plugin-react`) | Development server & production bundler | MIT |
| **Tailwind CSS** (`tailwindcss`, `@tailwindcss/vite`) | Utility-first styling framework | MIT |
| **Vitest** (`vitest`) | Unit test runner for DSP & crypto verification | MIT |

### Browser Standards, Cloud Architecture & Inspiration
- **W3C Web Audio API** & **W3C Web Crypto API** for enabling zero-dependency client-side signal processing and modern elliptic-curve cryptography.
- **AWS / Kiro Usage:** Not used — SonicDrop is intentionally architected as a 100% client-side, zero-server offline air-gap application with zero cloud dependencies by design.
- Industrial hardware instrument aesthetics inspired by **Teenage Engineering OP-1 Field**, **Saleae Logic 2**, and **Linear**.
- Developed with assistance from AI-assisted coding and verification workflows to accelerate prototyping, refactoring, and automated unit test coverage.
