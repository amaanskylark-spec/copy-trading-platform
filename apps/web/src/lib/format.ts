const inr = new Intl.NumberFormat('en-IN', { maximumFractionDigits: 2 });

export const fmtNum = (n: number | null | undefined) => (n == null ? '—' : inr.format(n));
export const fmtPrice = (n: number | null | undefined) => (n == null ? '—' : `₹${inr.format(n)}`);

export function fmtTime(iso: string | null | undefined, withDate = false): string {
  if (!iso) return '—';
  const d = new Date(iso);
  const opts: Intl.DateTimeFormatOptions = { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false, timeZone: 'Asia/Kolkata' };
  if (withDate) Object.assign(opts, { day: '2-digit', month: 'short' });
  return d.toLocaleString('en-IN', opts);
}

export function fmtAgo(iso: string | null | undefined): string {
  if (!iso) return 'never';
  const s = Math.round((Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 5) return 'just now';
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

export const humanize = (s: string | null | undefined) => (s ? s.replace(/_/g, ' ').toLowerCase().replace(/^\w/, (c) => c.toUpperCase()) : '—');

export function ruleLabel(rule: { mode: string; multiplier: number | null; fixedLots: number | null; source: string } | null | undefined): string {
  if (!rule) return '—';
  const v = rule.mode === 'FIXED' ? `${rule.fixedLots} lot${rule.fixedLots === 1 ? '' : 's'}` : `${rule.multiplier}×`;
  return v;
}

export const RULE_SOURCE_LABEL: Record<string, string> = {
  MEMBER: 'group member override',
  ACCOUNT: 'account override',
  GROUP: 'group default',
  SYSTEM: 'system default',
};

// ─── Market formatting ───
const inr2 = new Intl.NumberFormat('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
/** Price with 2 decimals, no currency symbol (indices are points, not rupees). */
export const fmtPx = (n: number | null | undefined) => (n == null || !Number.isFinite(n) ? '—' : inr2.format(n));
export const fmtSigned = (n: number | null | undefined) => (n == null || !Number.isFinite(n) ? '—' : `${n > 0 ? '+' : ''}${inr2.format(n)}`);
export const fmtPct = (n: number | null | undefined) => (n == null || !Number.isFinite(n) ? '—' : `${n > 0 ? '+' : ''}${n.toFixed(2)}%`);
/** Indian compact units: 1.25 Cr, 3.4 L, 12.5 K. */
export function fmtCompact(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return '—';
  const a = Math.abs(n);
  if (a >= 1e7) return `${(n / 1e7).toFixed(2)} Cr`;
  if (a >= 1e5) return `${(n / 1e5).toFixed(2)} L`;
  if (a >= 1e3) return `${(n / 1e3).toFixed(1)} K`;
  return String(Math.round(n));
}
export const fmtIstTime = (iso: string | null | undefined) => fmtTime(iso);
export function fmtDateTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  return new Date(iso).toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Asia/Kolkata' });
}
