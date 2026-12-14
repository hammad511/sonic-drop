# Changelog

All notable changes to **SonicDrop** are documented in this file.

## [2.0.0] — 2026-12-14

### Added
- **Zero-Secret 1-to-1 E2EE Session Engine (`src/crypto/ecdhSession.ts`)**:
  - Browser-native ephemeral **X25519** ECDH keypair generation (32-byte raw public keys kept strictly in memory; zero external crypto libraries).
  - **HKDF-SHA256** key derivation (`info: "SonicDrop-v2-X25519-AES256GCM"`, `salt: sessionId`) producing a session-bound 256-bit `AES-GCM` key with immediate zeroization of raw shared secret bytes.
  - **4-Emoji Short Authentication String (SAS)** derived from canonical `SHA-256(initiatorPubKey32 || responderPubKey32)` mapped into a curated 64-emoji table with text labels for out-of-band anti-MITM verification.
  - **AES-256-GCM Authenticated Encryption & Replay Protection**: fresh 12-byte random IV per message, 9-byte AAD (`sessionId || messageCounter || packetFlags`), and strict monotonic `messageCounter` enforcement rejecting replayed packets (`counter <= lastReceivedCounter`).
  - Explicit `destroySession()` memory zeroization wiping all key references, buffers, and counters.
- **Acoustic Framing Protocol Extension (`src/audio/config.ts`, `src/audio/protocol.ts`)**:
  - Reserved bits 7–6 (`0xC0`) of the `FLG` byte for packet types: `STANDARD (00)`, `ECDH_INIT (01)`, `ECDH_REPLY (10)`, and `ECDH_DATA (11)`.
  - Typed encoders/parsers for `ECDH_INIT` (36B), `ECDH_REPLY` (36B), and `ECDH_DATA` (`4B counter + 12B IV + ciphertext + 16B tag`), all protected by Hamming(7,4) FEC and CRC-8.
- **Hardware Studio 1-to-1 E2EE UI & Noise Lab Simulator**:
  - Added Broadcast/PIN vs. 1-to-1 E2EE (X25519) mode switcher and 3-step interactive handshake stepper (`KEY EXCHANGE` → `4-EMOJI SAS VERIFICATION` → `ENCRYPTED CHANNEL`) with `Confirm Match`, `Mismatch / Abort (MITM Alert)`, and `End Session & Wipe Keys` controls.
  - Updated Packet Frame Analyzer to label X25519 public keys, session IDs, message counters, IVs, and GCM tags on hover.
  - Added single-device **Test X25519 + SAS Handshake & Replay Guard** simulator to **Noise Lab** (including a MITM key-substitution toggle and one-click replay attack test).
- **Automated Cryptography & Framing Unit Tests (`src/crypto/__tests__/ecdhSession.test.ts`)**:
  - Comprehensive Vitest coverage for X25519 key agreement, HKDF derivation, 4-Emoji SAS match & MITM mismatch, AES-256-GCM AAD/ciphertext integrity, replay rejection, key zeroization, and Hamming(7,4) FEC / CRC-8 framing of all ECDH packet types.

### Changed
- Upgraded UI version indicator, Protocol specification docs, and `package.json` to `2.0.0`.
- Preserved full backwards compatibility with v1.0 Public Broadcast and AES-256 PIN Lock modes.

## [1.0.0] — 2026-12-14

### Added
- Multi-band Continuous-Phase BFSK acoustic modem (`17.6/18.6 kHz`, `14.5/15.5 kHz`, `1.8/2.4 kHz`) with 4 ms click-free amplitude ramping.
- Packet framing (`0xAB` preamble, flags, length, LZ/dictionary compression, Hamming(7,4)+SECDED FEC, CRC-8/SMBUS).
- Live 2048-point FFT Spectrum Analyzer, scrolling Waterfall Spectrogram, SNR meter, clock-drift recovery, two-way `19.2 -> 19.6 kHz` acoustic ACK handshake, and 3-second hardware calibration sweep.
- PBKDF2-SHA256 + AES-GCM-256 PIN Vault, Smart Payload Cards (Wi-Fi, URL, Code, vCard, OTP), and single-device Noise Lab.
- Matte dark hardware studio UI (Signal Orange `#FF5500`, 56px single-row command bar, 16-column Saleae-style byte matrix).
