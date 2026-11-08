import type { BrokerName } from './enums.js';

/**
 * Static, non-secret broker metadata shared by the API (validation) and the web UI (forms).
 * Adding a broker = add it to BROKERS, describe it here, and implement a BrokerAdapter.
 */

/**
 * How a session is obtained:
 *  - PASSWORD_TOTP: the server logs in with client code + PIN + TOTP (Angel One, Dhan).
 *  - OAUTH: the user logs in on the broker's own page once per day; the broker redirects back to
 *    our callback with a one-time code (Zerodha, Upstox, Fyers). Credentials never pass through us.
 *  - NONE: simulated broker.
 */
export type BrokerAuthType = 'PASSWORD_TOTP' | 'OAUTH' | 'NONE';

export type CredentialField = 'apiKey' | 'apiSecret' | 'pin' | 'totpSecret' | 'accessToken';

export interface CredentialFieldSpec {
  key: CredentialField;
  label: string;
  required: boolean;
  secret: boolean;
  help?: string;
}

export interface BrokerInfo {
  id: BrokerName;
  label: string;
  shortLabel: string;
  authType: BrokerAuthType;
  /** What the broker calls the login id. */
  clientCodeLabel: string;
  clientCodeHelp: string;
  credentialFields: CredentialFieldSpec[];
  /** Dhan: either PIN (+TOTP) or a pasted access token is enough. */
  credentialAlternatives?: CredentialField[][];
  /** Where the user creates the API app / keys. */
  developerConsole: string;
  sessionNote: string;
  /** Whether a live order can be placed through this broker by this app. */
  supportsLive: boolean;
  /** Canonical exchanges this adapter can trade in V1. */
  exchanges: string[];
}

const EQ_FO = ['NSE', 'BSE', 'NFO', 'BFO'];

export const BROKER_INFO: Record<BrokerName, BrokerInfo> = {
  ANGEL_ONE: {
    id: 'ANGEL_ONE',
    label: 'Angel One (SmartAPI)',
    shortLabel: 'Angel One',
    authType: 'PASSWORD_TOTP',
    clientCodeLabel: 'Client code',
    clientCodeHelp: 'Your Angel One client ID, e.g. A123456',
    credentialFields: [
      { key: 'apiKey', label: 'SmartAPI key', required: true, secret: true, help: 'smartapi.angelone.in → My Profile → My APIs' },
      { key: 'pin', label: 'PIN / MPIN', required: true, secret: true },
      { key: 'totpSecret', label: 'TOTP secret (optional)', required: false, secret: true, help: 'Base32 secret from smartapi.angelbroking.com/enable-totp. Without it you type a TOTP on every daily connect.' },
    ],
    developerConsole: 'https://smartapi.angelone.in',
    sessionNote: 'Session ends daily at midnight IST.',
    supportsLive: true,
    exchanges: ['NSE', 'BSE', 'NFO', 'BFO', 'MCX', 'CDS'],
  },
  ZERODHA: {
    id: 'ZERODHA',
    label: 'Zerodha (Kite Connect)',
    shortLabel: 'Zerodha',
    authType: 'OAUTH',
    clientCodeLabel: 'Kite user ID',
    clientCodeHelp: 'Your Zerodha user ID, e.g. AB1234',
    credentialFields: [
      { key: 'apiKey', label: 'Kite Connect API key', required: true, secret: false, help: 'developers.kite.trade → My apps' },
      { key: 'apiSecret', label: 'API secret', required: true, secret: true },
    ],
    developerConsole: 'https://developers.kite.trade',
    sessionNote: 'Log in with Zerodha once per day. The token expires at 6:00 AM IST (regulatory).',
    supportsLive: true,
    exchanges: EQ_FO,
  },
  UPSTOX: {
    id: 'UPSTOX',
    label: 'Upstox (API v2/v3)',
    shortLabel: 'Upstox',
    authType: 'OAUTH',
    clientCodeLabel: 'Upstox UCC / user ID',
    clientCodeHelp: 'Your Upstox client ID (UCC), e.g. 7ABCDE',
    credentialFields: [
      { key: 'apiKey', label: 'API key (client_id)', required: true, secret: false, help: 'account.upstox.com/developer/apps' },
      { key: 'apiSecret', label: 'API secret', required: true, secret: true },
    ],
    developerConsole: 'https://account.upstox.com/developer/apps',
    sessionNote: 'Log in with Upstox once per day. The token expires at 3:30 AM IST; Upstox has no refresh token.',
    supportsLive: true,
    exchanges: EQ_FO,
  },
  FYERS: {
    id: 'FYERS',
    label: 'Fyers (API v3)',
    shortLabel: 'Fyers',
    authType: 'OAUTH',
    clientCodeLabel: 'Fyers ID',
    clientCodeHelp: 'Your Fyers client ID, e.g. XA12345',
    credentialFields: [
      { key: 'apiKey', label: 'App ID', required: true, secret: false, help: 'myapi.fyers.in → Dashboard, looks like ABCD1234EF-100' },
      { key: 'apiSecret', label: 'Secret ID', required: true, secret: true },
      { key: 'pin', label: 'PIN (optional)', required: false, secret: true, help: 'Lets the server renew the daily token with the 15-day refresh token, so you log in with Fyers about twice a month instead of daily.' },
    ],
    developerConsole: 'https://myapi.fyers.in',
    sessionNote: 'Access token expires daily (≈6:30 AM IST). With your PIN saved, it is renewed from the refresh token (valid ~15 days).',
    supportsLive: true,
    exchanges: EQ_FO,
  },
  DHAN: {
    id: 'DHAN',
    label: 'Dhan (DhanHQ v2)',
    shortLabel: 'Dhan',
    authType: 'PASSWORD_TOTP',
    clientCodeLabel: 'Dhan client ID',
    clientCodeHelp: 'Numeric Dhan client ID, e.g. 1100012345',
    credentialFields: [
      { key: 'pin', label: 'Dhan PIN', required: false, secret: true, help: '6-digit login PIN. Used with TOTP to create the 24-hour token automatically.' },
      { key: 'totpSecret', label: 'TOTP secret (optional)', required: false, secret: true, help: 'web.dhan.co → My Profile → DhanHQ Trading APIs → Set up TOTP. Without it you type a TOTP on every connect.' },
      { key: 'accessToken', label: 'Access token (alternative)', required: false, secret: true, help: 'Instead of PIN+TOTP: paste a 24-hour token generated on web.dhan.co. You must paste a new one every day.' },
    ],
    credentialAlternatives: [['pin'], ['accessToken']],
    developerConsole: 'https://web.dhan.co',
    sessionNote: 'Tokens are valid for 24 hours. With PIN + TOTP secret saved, reconnecting is one click.',
    supportsLive: true,
    exchanges: EQ_FO,
  },
  PAPER: {
    id: 'PAPER',
    label: 'Paper (simulated)',
    shortLabel: 'Paper',
    authType: 'NONE',
    clientCodeLabel: 'Client code',
    clientCodeHelp: 'Any label, e.g. PAPER-WIFE',
    credentialFields: [],
    developerConsole: '',
    sessionNote: 'Simulated. No broker session.',
    supportsLive: false,
    exchanges: ['NSE', 'BSE', 'NFO', 'BFO', 'MCX', 'CDS'],
  },
};

export type BrokerCredentialsInput = Partial<Record<CredentialField, string | undefined>>;

/** Returns human-readable problems with a credential set for `broker` (empty = OK). */
export function credentialProblems(broker: BrokerName, creds: BrokerCredentialsInput | undefined): string[] {
  const info = BROKER_INFO[broker];
  if (info.authType === 'NONE') return creds && Object.values(creds).some(Boolean) ? ['Paper accounts do not use credentials'] : [];
  const c = creds ?? {};
  const out: string[] = [];
  for (const f of info.credentialFields) if (f.required && !c[f.key]) out.push(`${f.label} is required`);
  if (info.credentialAlternatives && !info.credentialAlternatives.some((alt) => alt.every((k) => !!c[k]))) {
    out.push(`Provide ${info.credentialAlternatives.map((alt) => alt.map((k) => info.credentialFields.find((f) => f.key === k)?.label ?? k).join(' + ')).join(' or ')}`);
  }
  const allowed = new Set(info.credentialFields.map((f) => f.key));
  for (const [k, v] of Object.entries(c)) if (v && !allowed.has(k as CredentialField)) out.push(`${k} is not used by ${info.shortLabel}`);
  if (broker === 'FYERS' && c.apiKey && !/^[A-Z0-9]+-\d{3}$/i.test(c.apiKey)) out.push('Fyers App ID looks like ABCD1234EF-100');
  if (broker === 'DHAN' && c.pin && !/^\d{4,6}$/.test(c.pin)) out.push('Dhan PIN must be 4–6 digits');
  return out;
}

/** Placeholder shown until the broker tells us the account holder's name. */
export function placeholderDisplayName(broker: BrokerName, maskedClientCode: string): string {
  return `${BROKER_INFO[broker].shortLabel} ${maskedClientCode}`;
}

/** Path of the OAuth callback for a broker (relative to the public base URL). */
export function brokerCallbackPath(broker: BrokerName): string {
  return `/api/v1/broker-auth/callback/${broker.toLowerCase()}`;
}
