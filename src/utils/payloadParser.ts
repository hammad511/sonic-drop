import type {
  CarrierBandId,
  PacketType,
  PayloadKind,
  SymbolSpeedId,
} from '../audio/config';

export interface WifiPayloadData {
  kind: 'wifi';
  ssid: string;
  security: string;
  password: string;
  hidden: boolean;
  raw: string;
}

export interface UrlPayloadData {
  kind: 'url';
  url: string;
  protocol: string;
  hostname: string;
  pathAndQuery: string;
  isHttps: boolean;
  warnings: string[];
  raw: string;
}

export interface CodePayloadData {
  kind: 'code';
  code: string;
  languageHint: string;
  lineCount: number;
  raw: string;
}

export interface ContactPayloadData {
  kind: 'contact';
  fullName: string;
  phone: string;
  email: string;
  organization: string;
  raw: string;
}

export interface TextPayloadData {
  kind: 'text';
  text: string;
  isOtpOrSecret: boolean;
  raw: string;
}

export type ParsedPayload =
  | WifiPayloadData
  | UrlPayloadData
  | CodePayloadData
  | ContactPayloadData
  | TextPayloadData;

export interface SenderPreset {
  id: string;
  label: string;
  badge: string;
  kind: PayloadKind;
  content: string;
  enableEncryption?: boolean;
  defaultPin?: string;
  requireAck?: boolean;
}

export const SENDER_PRESETS: readonly SenderPreset[] = [
  {
    id: 'github-repo',
    label: 'Share GitHub Repo',
    badge: 'URL',
    kind: 'url',
    content: 'https://github.com/sonicdrop/sonicdrop-airgap',
    requireAck: false,
  },
  {
    id: 'wifi-pass',
    label: 'Share Wi-Fi Password',
    badge: 'WI-FI',
    kind: 'wifi',
    content: 'WIFI:S:StudioLab_5G;T:WPA;P:AirGap-9421!;;',
    requireAck: true,
  },
  {
    id: 'emergency-broadcast',
    label: 'Emergency Offline Broadcast',
    badge: 'ALERT',
    kind: 'text',
    content: 'EMERGENCY: Network offline. Rally at North Gate Sector 4.',
    requireAck: false,
  },
  {
    id: 'encrypted-secret',
    label: 'Encrypted Secret',
    badge: 'AES-256',
    kind: 'text',
    content: 'VAULT-OTP: 8492-1940-K9X2',
    enableEncryption: true,
    defaultPin: '7391',
    requireAck: true,
  },
  {
    id: 'code-snippet',
    label: 'Code Snippet',
    badge: 'CODE',
    kind: 'code',
    content: 'const snr = (s, n) => +(s - n).toFixed(1);\nconsole.log(snr(-42, -78));',
    requireAck: false,
  },
];

export function buildWifiString(
  ssid: string,
  password: string,
  security: 'WPA' | 'WPA2' | 'WEP' | 'nopass' = 'WPA',
  hidden = false
): string {
  const esc = (v: string) => v.replace(/([\\;,:"])/g, '\\$1');
  const hiddenPart = hidden ? 'H:true;' : '';
  return `WIFI:S:${esc(ssid)};T:${security};P:${esc(password)};${hiddenPart};`;
}

export function parseWifiString(raw: string): WifiPayloadData | null {
  if (!raw.startsWith('WIFI:')) return null;
  const body = raw.slice(5);
  const extract = (key: string): string => {
    const regex = new RegExp(`(?:^|;)${key}:((?:\\\\.|[^;])*)`);
    const match = body.match(regex);
    return match ? match[1].replace(/\\([\\;,:"])/g, '$1') : '';
  };

  const ssid = extract('S');
  if (!ssid) return null;
  const security = extract('T') || 'WPA';
  const password = extract('P');
  const hidden = extract('H').toLowerCase() === 'true';

  return {
    kind: 'wifi',
    ssid,
    security,
    password,
    hidden,
    raw,
  };
}

export function parseUrlString(raw: string): UrlPayloadData | null {
  const trimmed = raw.trim();
  if (!/^https?:\/\/\S+$/i.test(trimmed)) return null;

  try {
    const parsed = new URL(trimmed);
    const warnings: string[] = [];

    if (parsed.protocol !== 'https:') {
      warnings.push('Unencrypted HTTP link (not HTTPS).');
    }
    if (parsed.username || parsed.password) {
      warnings.push('URL contains embedded credentials (@).');
    }
    if (parsed.hostname.startsWith('xn--') || parsed.hostname.includes('.xn--')) {
      warnings.push('Punycode/IDN domain detected — verify target host carefully.');
    }
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(parsed.hostname)) {
      warnings.push('Direct IPv4 host instead of domain name.');
    }

    return {
      kind: 'url',
      url: parsed.href,
      protocol: parsed.protocol.replace(':', '').toUpperCase(),
      hostname: parsed.hostname,
      pathAndQuery: `${parsed.pathname}${parsed.search}${parsed.hash}`,
      isHttps: parsed.protocol === 'https:',
      warnings,
      raw: trimmed,
    };
  } catch {
    return null;
  }
}

export function parseContactVCard(raw: string): ContactPayloadData | null {
  if (!raw.includes('BEGIN:VCARD')) return null;
  const lineValue = (prefix: string): string => {
    const match = raw.match(new RegExp(`^${prefix}[^:]*:(.*)$`, 'im'));
    return match ? match[1].trim() : '';
  };
  return {
    kind: 'contact',
    fullName: lineValue('FN') || lineValue('N') || 'Unknown Contact',
    phone: lineValue('TEL'),
    email: lineValue('EMAIL'),
    organization: lineValue('ORG'),
    raw,
  };
}

function detectCodeLanguage(raw: string): string | null {
  const trimmed = raw.trim();
  if (/^\s*[\[{][\s\S]*[\]}]\s*$/.test(trimmed)) {
    try {
      JSON.parse(trimmed);
      return 'JSON';
    } catch {
      // not valid json
    }
  }
  if (/\b(const|let|function|export|import|async|await)\b|=>/.test(trimmed)) {
    return 'TypeScript / JS';
  }
  if (/\b(def |import |from |print\(|lambda )/.test(trimmed)) {
    return 'Python';
  }
  if (/\b(SELECT|INSERT|UPDATE|DELETE)\b[\s\S]+\b(FROM|INTO|SET)\b/i.test(trimmed)) {
    return 'SQL';
  }
  if (/^(curl |ssh |git |docker |npm |sudo |#!\/bin\/)/m.test(trimmed)) {
    return 'Shell';
  }
  return null;
}

/**
 * Auto-detects the payload format (Wi-Fi, URL, vCard Contact, Code Snippet, or Plain Text/OTP)
 * using both content inspection and the protocol's optional payloadKind hint.
 */
export function parseSmartPayload(
  rawText: string,
  hintKind?: PayloadKind
): ParsedPayload {
  const wifi = parseWifiString(rawText);
  if (wifi) return wifi;

  const vcard = parseContactVCard(rawText);
  if (vcard) return vcard;

  const url = parseUrlString(rawText);
  if (url) return url;

  const detectedLang = detectCodeLanguage(rawText);
  if (hintKind === 'code' || detectedLang !== null) {
    return {
      kind: 'code',
      code: rawText,
      languageHint: detectedLang ?? 'Code',
      lineCount: rawText.split('\n').length,
      raw: rawText,
    };
  }

  const isOtpOrSecret =
    /\b(otp|totp|token|secret|key|pin|pass|recovery|2fa)\b/i.test(rawText) ||
    /\b\d{6}\b/.test(rawText) ||
    /[A-Z0-9]{4}-[A-Z0-9]{4}/.test(rawText);

  return {
    kind: 'text',
    text: rawText,
    isOtpOrSecret,
    raw: rawText,
  };
}

export interface PacketHistoryRecord {
  id: string;
  timestamp: number;
  band: CarrierBandId;
  speed: SymbolSpeedId;
  snrDb: number;
  latencyMs: number;
  valid: boolean;
  crcValid: boolean;
  repairedBits: number;
  encrypted: boolean;
  compressed: boolean;
  ackRequested: boolean;
  ackSent: boolean;
  payloadKind: PayloadKind;
  packetType?: PacketType;
  ecdhCounter?: number;
  ecdhSessionIdHex?: string;
  replayBlocked?: boolean;
  decryptedText: string | null;
  rawPayloadBytes: Uint8Array;
  rawFrameHex: string;
  error?: string;
}

export function exportHistoryToJson(records: readonly PacketHistoryRecord[]): string {
  const serializable = records.map((r) => ({
    id: r.id,
    timestampIso: new Date(r.timestamp).toISOString(),
    band: r.band,
    speed: r.speed,
    snrDb: r.snrDb,
    latencyMs: r.latencyMs,
    valid: r.valid,
    crcValid: r.crcValid,
    repairedBits: r.repairedBits,
    encrypted: r.encrypted,
    compressed: r.compressed,
    ackRequested: r.ackRequested,
    ackSent: r.ackSent,
    payloadKind: r.payloadKind,
    text: r.decryptedText ?? (r.encrypted ? '[LOCKED AES-256 PAYLOAD]' : ''),
    rawFrameHex: r.rawFrameHex,
    error: r.error ?? null,
  }));
  return JSON.stringify(serializable, null, 2);
}

export function exportHistoryToCsv(records: readonly PacketHistoryRecord[]): string {
  const headers = [
    'id',
    'timestamp_iso',
    'band',
    'speed',
    'snr_db',
    'latency_ms',
    'valid',
    'crc_valid',
    'repaired_bits',
    'encrypted',
    'compressed',
    'payload_kind',
    'text',
    'raw_frame_hex',
  ];

  const escapeCsv = (val: string | number | boolean): string => {
    const str = String(val);
    if (/[",\n\r]/.test(str)) {
      return `"${str.replace(/"/g, '""')}"`;
    }
    return str;
  };

  const rows = records.map((r) =>
    [
      r.id,
      new Date(r.timestamp).toISOString(),
      r.band,
      r.speed,
      r.snrDb,
      r.latencyMs,
      r.valid,
      r.crcValid,
      r.repairedBits,
      r.encrypted,
      r.compressed,
      r.payloadKind,
      r.decryptedText ?? (r.encrypted ? '[LOCKED]' : ''),
      r.rawFrameHex,
    ]
      .map(escapeCsv)
      .join(',')
  );

  return [headers.join(','), ...rows].join('\n');
}

export function triggerFileDownload(
  content: string,
  filename: string,
  mimeType: string
): void {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}
