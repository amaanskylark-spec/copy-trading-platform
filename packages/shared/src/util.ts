/** Mask a broker client code for display: "A123456" → "A1•••56". */
export function maskClientCode(code: string): string {
  if (!code) return '';
  if (code.length <= 4) return code[0] + '•'.repeat(Math.max(code.length - 1, 0));
  return code.slice(0, 2) + '•••' + code.slice(-2);
}

/** Keys whose values must never reach logs, audit metadata or the browser. */
const SECRET_KEY_PATTERN = /(pass(word)?|pin|totp|secret|token|apikey|api_key|authorization|cookie|credential|jwt|auth_code|^code$|checksum|appidhash)/i;

/** Deep-copy an object replacing values of secret-looking keys with "[REDACTED]". */
export function sanitize<T>(value: T, depth = 0): T {
  if (depth > 8 || value == null) return value;
  if (Array.isArray(value)) return value.map((v) => sanitize(v, depth + 1)) as unknown as T;
  if (typeof value === 'object' && !(value instanceof Date)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = SECRET_KEY_PATTERN.test(k) ? '[REDACTED]' : sanitize(v, depth + 1);
    }
    return out as T;
  }
  return value;
}

export const TASK_STATUS_LABEL: Record<string, string> = {
  RECEIVED: 'Received',
  VALIDATED: 'Validated',
  QUEUED: 'Queued',
  SUBMITTING: 'Submitting',
  ACKNOWLEDGED: 'Acknowledged',
  PARTIALLY_FILLED: 'Partially filled',
  FILLED: 'Filled',
  REJECTED: 'Rejected',
  CANCELLED: 'Cancelled',
  EXPIRED: 'Expired',
  FAILED: 'Failed',
  UNKNOWN: 'Unknown — reconciling',
  BLOCKED: 'Blocked (not sent)',
};

export const EXCLUSION_REASON_LABEL: Record<string, string> = {
  CONFIG_DISABLED: 'Configuration is paused',
  KILL_SWITCH: 'Kill switch is active',
  ACCOUNT_COPY_DISABLED: 'Copying disabled for this account',
  ACCOUNT_BLOCKED: 'Account is risk-blocked',
  ACCOUNT_DISCONNECTED: 'Broker account not connected',
  ACCOUNT_DELETED: 'Account was removed',
  NOT_AUTOMATION_ELIGIBLE: 'Not marked eligible for automation',
  NOT_A_CHILD_ACCOUNT: 'Not a child account',
  IS_MASTER_ACCOUNT: 'This is the master account',
  CROSS_USER: 'Belongs to another user',
  GROUP_DISABLED: 'All groups reaching this account are disabled',
  MEMBER_DISABLED: 'Disabled inside its group',
  EXCHANGE_NOT_ALLOWED: 'Exchange not in allowlist',
  PRODUCT_NOT_ALLOWED: 'Product type not in allowlist',
  QTY_ZERO_AFTER_ROUNDING: 'Quantity rounds to zero lots',
  QTY_ABOVE_MAX: 'Quantity above maximum',
  ORDER_VALUE_ABOVE_MAX: 'Order value above maximum',
  EXPOSURE_LIMIT: 'Open exposure limit reached',
  DAILY_LOSS_LIMIT: 'Daily loss limit reached',
  INVALID_MASTER_QTY: 'Invalid master quantity',
  INVALID_LOT_SIZE: 'Invalid lot size',
  MARKET_ORDER_BLOCKED: 'Market orders blocked by policy',
  LIVE_NOT_SUPPORTED_FOR_BROKER: 'Broker does not support live execution',
};
