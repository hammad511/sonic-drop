# Contributing to SonicDrop

Thank you for your interest in contributing to **SonicDrop**! We welcome bug reports, DSP optimizations, new smart payload cards, accessibility improvements, and protocol enhancements.

## Development Workflow

1. **Fork & Clone** the repository:
   ```bash
   git clone https://github.com/<your-username>/sonicdrop.git
   cd sonicdrop
   npm install
   ```

2. **Create a Feature Branch** from `main`:
   ```bash
   git checkout -b feat/your-feature-name
   ```

3. **Run Tests & Typecheck** before committing:
   ```bash
   npm run typecheck
   npm test
   npm run build
   ```

## Coding Standards

- **Strict TypeScript**: Keep `"strict": true` passing with **zero `any` types**.
- **Zero External Paid/Network Dependencies**: SonicDrop is strictly offline and browser-native. Do not add network calls, telemetry trackers, or backend requirements.
- **Pure DSP Modules**: Keep audio math and packet framing inside `src/audio/` decoupled from React components so they remain unit-testable in Node/Vitest.
- **Click-Free Audio**: All `OscillatorNode` starts, stops, and frequency shifts must apply smooth amplitude/frequency ramping (`>= 4 ms`) to protect speakers and ears.

## Pull Request Guidelines

- Describe the motivation and technical changes clearly in your PR summary.
- Add or update Vitest unit tests in `src/audio/__tests__/` for any protocol, FEC, CRC-8, compression, parser, or cryptography changes.
- Verify UI changes across both desktop (`>= 1280px`) and mobile (`390px`) viewports.

## Reporting Security or Protocol Bugs

If you discover a cryptographic flaw in `src/utils/crypto.ts` or a framing bug in `src/audio/protocol.ts`, please open a detailed issue with reproduction steps and sample hex frames.
