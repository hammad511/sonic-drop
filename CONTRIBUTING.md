# Contributing to SonicDrop

Thank you for your interest in contributing to **SonicDrop**! We welcome bug reports, DSP and demodulator optimizations, cryptographic audits, UI/accessibility improvements, and protocol documentation enhancements.

---

## 1. Local Development Setup

1. **Fork** the repository on GitHub and clone your fork locally:
   ```bash
   git clone https://github.com/<your-username>/sonic-drop.git
   cd sonic-drop
   ```
2. **Install dependencies** (Node.js `>= 20.x` and npm `>= 10.x` recommended):
   ```bash
   npm install
   ```
3. **Start the Vite development server** (with `--host` to expose on your local LAN for testing across devices):
   ```bash
   npm run dev -- --host
   ```
4. **Create a dedicated feature branch** before making changes:
   ```bash
   git checkout -b feat/your-feature-name
   ```

---

## 2. Testing & Noise Lab Verification

### Automated Unit Tests
Run the full Vitest suite (covering CP-BFSK framing, LZ compression, Hamming(7,4) FEC single-bit repair, CRC-8 corruption detection, PBKDF2 + AES-256-GCM PIN Vault, X25519 ECDH key agreement, HKDF-SHA256, 4-Emoji SAS, and replay protection):

```bash
npm test
```

For continuous feedback while developing:
```bash
npm run test:watch
```

Verify strict TypeScript compilation and production bundling:
```bash
npm run typecheck
npm run build
```

### Single-Device Audio Verification in Noise Lab
Before opening a pull request that touches modulation, framing, error correction, or crypto, verify behavior inside the built-in **Noise Lab** tab (`http://localhost:5173`):
1. Click **Power On Bus** and **Transmit Through Noisy Bus** across `Pink Noise` and `White Noise` levels (`0%` to `40%+`) to confirm real Web Audio FSK modulation and `AnalyserNode` demodulation lock cleanly.
2. Run both buttons in the **Hamming(7,4) FEC & CRC-8 Fault Bench** (`Inject 4 Scattered Single-Bit Flips` -> `PASS: 100% RECOVERED`, and `Inject Double-Bit Burst in One Nibble` -> `PASS: CORRUPTION CAUGHT BY CRC-8`).
3. Run **Test X25519 + SAS Handshake** both with and without **Simulate MITM Key Swap**, send an encrypted `ECDH_DATA` message, and click **Test Replay Attack** to confirm monotonic counter rejection.

---

## 3. Code Organization Guidelines

Keep responsibilities cleanly separated so DSP and cryptographic modules remain pure, headless, and testable in Vitest without DOM or React dependencies:

| Directory | Responsibility |
| :--- | :--- |
| `src/audio/` | Pure acoustic DSP & protocol modules (`config.ts`, `protocol.ts`, `transmitter.ts`, `receiver.ts`, `handshake.ts`, `calibrator.ts`, `loopback.ts`) and protocol unit tests (`src/audio/__tests__/`). |
| `src/crypto/` | Zero-secret 1-to-1 E2EE session engine (`ecdhSession.ts` — X25519, HKDF-SHA256, 4-Emoji SAS, AES-256-GCM AAD, replay protection) and cryptographic tests (`src/crypto/__tests__/`). |
| `src/utils/` | Broadcast PIN Vault (`crypto.ts` — PBKDF2 + AES-GCM-256) and smart payload parsers / JSON-CSV exporters (`payloadParser.ts`). |
| `src/components/` | Matte hardware studio React UI components (`HeaderTelemetryBar`, `TransmitConsole`, `ReceiveConsole`, `EcdhHandshakePanel`, `SpectrumVisualizer`, `SmartPayloadCard`, `LoopbackLab`, `CalibrationModal`, `ProtocolDocsTab`). |

---

## 4. TypeScript & Engineering Standards

- **Strict TypeScript:** `tsconfig.app.json` enforces `"strict": true`, `"noUnusedLocals": true`, and `"noUnusedParameters": true`. **Zero `any` types** are permitted anywhere in `src/`.
- **Zero External Network or Paid Dependencies:** SonicDrop is strictly offline and browser-native. Do not introduce backend APIs, external crypto packages, or analytics scripts.
- **Click-Free Audio Safety:** Any `OscillatorNode` start, stop, or frequency transition must use smooth amplitude/frequency ramping (`>= 4 ms`) to prevent speaker pops or harsh transients.
- **RAM-Only Key Hygiene:** Never persist ephemeral X25519 keys, PINs, or derived AES secrets in `localStorage`, `sessionStorage`, cookies, or IndexedDB.
- **Design System Discipline:** Preserve the calibrated matte dark studio palette (`#0A0B0D` canvas, `#111215` panel, `#17191E` control, `#23262E` hairline border, `#FF5500` Signal Orange accent, `#10B981` verified CRC/SAS, `#EF4444` error/recording).

---

## 5. Pull Request Checklist

Before submitting your PR, please verify:

- [ ] `npm run typecheck` passes with zero errors.
- [ ] `npm test` passes all existing and newly added unit tests.
- [ ] `npm run build` succeeds cleanly with zero TypeScript or Vite bundling warnings/errors.
- [ ] New protocol, FEC, parser, or crypto behaviors include dedicated Vitest unit tests.
- [ ] UI changes have been verified on both desktop (`>= 1280px`) and mobile (`390px`) viewports without horizontal overflow.
- [ ] Commit messages follow Conventional Commits (`feat:`, `fix:`, `docs:`, `test:`, `refactor:`).
- [ ] No secrets, `.env` files, API keys, or personal credentials are included in the diff.

---

## Reporting Security Issues

If you discover a cryptographic vulnerability in `src/crypto/ecdhSession.ts` or `src/utils/crypto.ts`, or a framing/replay flaw in `src/audio/protocol.ts`, please open a clear issue with reproduction vectors or contact the maintainers directly before public disclosure.
