import type { QuantityMode } from './enums.js';

/**
 * Quantity rule precedence (most specific wins):
 *
 *   1. MEMBER override   — settings on this account *inside the chosen group*
 *   2. ACCOUNT override  — settings on the broker account itself
 *   3. GROUP default     — the chosen group's default quantity mode/multiplier
 *   4. SYSTEM default    — 1× multiplier
 *
 * If an account is reached through several selected groups, exactly ONE group is chosen to
 * supply group-level settings: lowest `priority` number first, then oldest group, then name.
 * The account still receives exactly one task (deduplicated by account id).
 *
 * Order-size caps are NOT overridden by precedence: the strictest of all applicable caps
 * (member, account, group, configuration risk settings) is enforced. A computed quantity above
 * a cap BLOCKS the copy (it is never silently reduced) so exposure is always predictable.
 *
 * FIXED quantity is expressed in LOTS (1 lot = 1 share for cash equity).
 * MULTIPLIER quantity = floor(masterQty × multiplier / lotSize) × lotSize.
 */

export type RuleSource = 'MEMBER' | 'ACCOUNT' | 'GROUP' | 'SYSTEM';

export interface QuantitySettings {
  quantityMode?: QuantityMode | null;
  multiplier?: number | null;
  fixedQuantity?: number | null;
}

export interface EffectiveQuantityRule {
  mode: QuantityMode;
  multiplier: number | null;
  fixedLots: number | null;
  source: RuleSource;
}

/**
 * Effective mode of an override. An explicit mode wins; otherwise a lone multiplier implies
 * MULTIPLIER and a lone fixed quantity implies FIXED (both set without a mode = ambiguous → ignored).
 */
function modeOf(s?: QuantitySettings | null): QuantityMode | null {
  if (!s) return null;
  if (s.quantityMode) return s.quantityMode;
  const hasMult = s.multiplier != null && s.multiplier > 0;
  const hasFixed = s.fixedQuantity != null && s.fixedQuantity > 0;
  if (hasMult && !hasFixed) return 'MULTIPLIER';
  if (hasFixed && !hasMult) return 'FIXED';
  return null;
}

function hasRule(s?: QuantitySettings | null): s is QuantitySettings {
  const mode = modeOf(s);
  if (!s || !mode) return false;
  if (mode === 'FIXED') return s.fixedQuantity != null && s.fixedQuantity > 0;
  return s.multiplier != null && s.multiplier > 0;
}

export function resolveQuantityRule(
  member: QuantitySettings | null | undefined,
  account: QuantitySettings | null | undefined,
  group: QuantitySettings | null | undefined,
): EffectiveQuantityRule {
  const chain: Array<[RuleSource, QuantitySettings | null | undefined]> = [
    ['MEMBER', member],
    ['ACCOUNT', account],
    ['GROUP', group],
  ];
  for (const [source, s] of chain) {
    if (hasRule(s)) {
      return modeOf(s) === 'FIXED'
        ? { mode: 'FIXED', multiplier: null, fixedLots: s.fixedQuantity!, source }
        : { mode: 'MULTIPLIER', multiplier: s.multiplier!, fixedLots: null, source };
    }
  }
  return { mode: 'MULTIPLIER', multiplier: 1, fixedLots: null, source: 'SYSTEM' };
}

export interface QuantityResult {
  ok: boolean;
  quantity: number;
  reason?: 'QTY_ZERO_AFTER_ROUNDING' | 'QTY_ABOVE_MAX' | 'INVALID_MASTER_QTY' | 'INVALID_LOT_SIZE';
  detail?: string;
}

export function calculateChildQuantity(params: {
  masterQuantity: number;
  lotSize: number;
  rule: EffectiveQuantityRule;
  caps: Array<number | null | undefined>;
}): QuantityResult {
  const { masterQuantity, rule } = params;
  const lotSize = params.lotSize || 1;
  if (!Number.isInteger(lotSize) || lotSize <= 0) return { ok: false, quantity: 0, reason: 'INVALID_LOT_SIZE' };
  if (!Number.isFinite(masterQuantity) || masterQuantity <= 0) return { ok: false, quantity: 0, reason: 'INVALID_MASTER_QTY' };

  let qty: number;
  if (rule.mode === 'FIXED') {
    qty = (rule.fixedLots ?? 0) * lotSize;
  } else {
    // Avoid floating-point surprises (e.g. 0.1*3) by working in 1e-6 units.
    const raw = Math.floor(Math.round(masterQuantity * (rule.multiplier ?? 0) * 1e6) / 1e6 / lotSize);
    qty = raw * lotSize;
  }
  if (qty <= 0) {
    return { ok: false, quantity: 0, reason: 'QTY_ZERO_AFTER_ROUNDING', detail: `lot size ${lotSize}` };
  }
  const applicable = params.caps.filter((c): c is number => c != null && c > 0);
  if (applicable.length) {
    const cap = Math.min(...applicable);
    if (qty > cap) return { ok: false, quantity: qty, reason: 'QTY_ABOVE_MAX', detail: `computed ${qty} > max ${cap}` };
  }
  return { ok: true, quantity: qty };
}

/** Chooses the group that supplies group-level settings for an account reached via several groups. */
export function pickPrimaryGroup<T extends { id: string; priority: number; createdAt: Date | string; name: string }>(groups: T[]): T | undefined {
  return [...groups].sort((a, b) => {
    if (a.priority !== b.priority) return a.priority - b.priority;
    const ta = new Date(a.createdAt).getTime();
    const tb = new Date(b.createdAt).getTime();
    if (ta !== tb) return ta - tb;
    return a.name.localeCompare(b.name);
  })[0];
}
