export type CarrierBandId = 'ultrasonic' | 'near-ultrasonic' | 'audible';

export type SymbolSpeedId = 'robust' | 'standard' | 'turbo';

export type PayloadKind = 'text' | 'url' | 'wifi' | 'code' | 'contact';

export type PacketType = 'standard' | 'ecdh_init' | 'ecdh_reply' | 'ecdh_data';

export interface CarrierBandConfig {
  id: CarrierBandId;
  name: string;
  shortName: string;
  freq0: number; // Bit 0 frequency in Hz
  freq1: number; // Bit 1 frequency in Hz
  minDisplayHz: number;
  maxDisplayHz: number;
  description: string;
  audibility: string;
  accentColor: string;
}

export interface SymbolSpeedConfig {
  id: SymbolSpeedId;
  label: string;
  bps: number;
  bitDurationMs: number;
  description: string;
}

export const CARRIER_BANDS: Record<CarrierBandId, CarrierBandConfig> = {
  ultrasonic: {
    id: 'ultrasonic',
    name: 'Ultrasonic Stealth',
    shortName: '17.6 / 18.6 kHz',
    freq0: 17600,
    freq1: 18600,
    minDisplayHz: 15500,
    maxDisplayHz: 20500,
    description: 'Above human hearing and immune to room speech and ambient chatter.',
    audibility: 'Inaudible (Stealth)',
    accentColor: '#10b981',
  },
  'near-ultrasonic': {
    id: 'near-ultrasonic',
    name: 'Near-Ultrasonic Balanced',
    shortName: '14.5 / 15.5 kHz',
    freq0: 14500,
    freq1: 15500,
    minDisplayHz: 12500,
    maxDisplayHz: 17500,
    description: 'High reliability across older laptop speakers and mobile microphones.',
    audibility: 'Barely Audible',
    accentColor: '#06b6d4',
  },
  audible: {
    id: 'audible',
    name: 'Audible Robust',
    shortName: '1.8 / 2.4 kHz',
    freq0: 1800,
    freq1: 2400,
    minDisplayHz: 500,
    maxDisplayHz: 4500,
    description: 'Guaranteed fallback for any speaker/microphone pair or noisy rooms.',
    audibility: 'Audible FSK Tones',
    accentColor: '#f59e0b',
  },
};

export const SYMBOL_SPEEDS: Record<SymbolSpeedId, SymbolSpeedConfig> = {
  robust: {
    id: 'robust',
    label: 'Ultra-Robust (6 bps)',
    bps: 6,
    bitDurationMs: 1000 / 6, // ~166.67 ms
    description: 'Maximum immunity to loud auditoriums, echoes, and long-range fades.',
  },
  standard: {
    id: 'standard',
    label: 'Standard (11 bps)',
    bps: 11,
    bitDurationMs: 1000 / 11, // ~90.91 ms
    description: 'Balanced acoustic stability against multipath room echoes.',
  },
  turbo: {
    id: 'turbo',
    label: 'Turbo (18 bps)',
    bps: 18,
    bitDurationMs: 1000 / 18, // ~55.56 ms
    description: '64% faster transmission for close-range or low-echo environments.',
  },
};

export const ACK_CONFIG = {
  freqStart: 19200,
  freqEnd: 19600,
  toneDurationMs: 140,
  rampMs: 4,
  listenTimeoutMs: 2400,
  maxRetries: 2,
  snrThresholdDb: 9,
} as const;

export const PROTOCOL_CONSTANTS = {
  SYNC_PREAMBLE: 0b10101011, // 0xAB
  SYNC_PREAMBLE_BITS: [1, 0, 1, 0, 1, 0, 1, 1] as const,
  FLAG_ENCRYPTED: 0x01,
  FLAG_COMPRESSED: 0x02,
  FLAG_ACK_REQUEST: 0x04,
  PAYLOAD_KIND_SHIFT: 3,
  PAYLOAD_KIND_MASK: 0x38, // bits 3..5
  PACKET_TYPE_SHIFT: 6,
  PACKET_TYPE_MASK: 0xc0, // bits 6..7 (00=standard, 01=ECDH_INIT, 10=ECDH_REPLY, 11=ECDH_DATA)
  MAX_PAYLOAD_BYTES: 255,
  RAMP_TIME_SEC: 0.004, // 4ms attack/release to eliminate speaker clicks
  FFT_SIZE: 2048,
} as const;

export const PACKET_TYPE_CODES: Record<PacketType, number> = {
  standard: 0,
  ecdh_init: 1,
  ecdh_reply: 2,
  ecdh_data: 3,
};

export const CODE_TO_PACKET_TYPE: Record<number, PacketType> = {
  0: 'standard',
  1: 'ecdh_init',
  2: 'ecdh_reply',
  3: 'ecdh_data',
};

export const PAYLOAD_KIND_CODES: Record<PayloadKind, number> = {
  text: 0,
  url: 1,
  wifi: 2,
  code: 3,
  contact: 4,
};

export const CODE_TO_PAYLOAD_KIND: Record<number, PayloadKind> = {
  0: 'text',
  1: 'url',
  2: 'wifi',
  3: 'code',
  4: 'contact',
};
