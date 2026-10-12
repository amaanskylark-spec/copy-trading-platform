import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

/**
 * AES-256-GCM envelope for secrets at rest (broker credentials & session tokens).
 * Format: "v1:<iv b64>:<tag b64>:<ciphertext b64>". The key comes from CREDENTIALS_ENCRYPTION_KEY.
 */
const VERSION = 'v1';

function key(raw: string): Buffer {
  if (!raw) throw new Error('CREDENTIALS_ENCRYPTION_KEY is not configured');
  const k = Buffer.from(raw, 'base64');
  if (k.length !== 32) throw new Error('CREDENTIALS_ENCRYPTION_KEY must be 32 bytes (base64-encoded)');
  return k;
}

export function encryptJson(value: unknown, rawKey: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key(rawKey), iv);
  const ct = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [VERSION, iv.toString('base64'), tag.toString('base64'), ct.toString('base64')].join(':');
}

export function decryptJson<T>(envelope: string, rawKey: string): T {
  const [v, ivB64, tagB64, ctB64] = envelope.split(':');
  if (v !== VERSION || !ivB64 || !tagB64 || !ctB64) throw new Error('Unsupported ciphertext envelope');
  const decipher = createDecipheriv('aes-256-gcm', key(rawKey), Buffer.from(ivB64, 'base64'));
  decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
  const pt = Buffer.concat([decipher.update(Buffer.from(ctB64, 'base64')), decipher.final()]);
  return JSON.parse(pt.toString('utf8')) as T;
}

/** Deterministic ≤ 20-char broker order tag derived from (event, account). Same inputs → same tag. */
export function orderTagFor(eventId: string, accountId: string, action: string): string {
  const h = createHash('sha256').update(`${eventId}|${accountId}|${action}`).digest('base64url').replace(/[-_]/g, 'X');
  return `CT${h.slice(0, 16)}`.toUpperCase(); // 18 chars, < 20 as required by SmartAPI
}

export function sha256(s: string): string {
  return createHash('sha256').update(s).digest('hex');
}
