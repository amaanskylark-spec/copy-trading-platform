/**
 * Market-alert evaluation (pure). The market-data worker calls this for each enabled alert on every
 * evaluation cycle; persistence, duplicate prevention (one trigger per alert per session) and
 * delivery are handled by the caller. Alerts NEVER place orders.
 */
import type { MarketAlertType } from '@ct/shared';

export interface AlertRule {
  type: MarketAlertType;
  threshold: number;
  direction: 'UP' | 'DOWN' | 'EITHER';
  referenceLevel: number | null;
  referenceSession: string | null;
  symbol: string;
}

export interface AlertQuote {
  ltp: number;
  high: number | null;
  low: number | null;
  prevClose: number | null;
  changePct: number | null;
  volume: number | null;
}

export interface AlertEvaluation {
  triggered: boolean;
  observed: number | null;
  message?: string;
  /** New breakout reference to persist (armed at the first evaluation of each session). */
  rearm?: { level: number; session: string };
}

const f = (n: number, d = 2) => n.toLocaleString('en-IN', { maximumFractionDigits: d, minimumFractionDigits: Math.min(d, 2) });

/**
 * @param prevLtp last price seen by the evaluator for this alert (level crossings need two points)
 */
export function evaluateAlert(rule: AlertRule, q: AlertQuote, ctx: { sessionDate: string; prevLtp?: number | null }): AlertEvaluation {
  const t = rule.threshold;
  switch (rule.type) {
    case 'PRICE_ABOVE':
      return q.ltp >= t ? { triggered: true, observed: q.ltp, message: `${rule.symbol} traded at ${f(q.ltp)}, at or above ${f(t)}` } : { triggered: false, observed: q.ltp };
    case 'PRICE_BELOW':
      return q.ltp <= t ? { triggered: true, observed: q.ltp, message: `${rule.symbol} traded at ${f(q.ltp)}, at or below ${f(t)}` } : { triggered: false, observed: q.ltp };
    case 'PERCENT_CHANGE': {
      const c = q.changePct;
      if (c == null) return { triggered: false, observed: null };
      const hit = rule.direction === 'UP' ? c >= t : rule.direction === 'DOWN' ? c <= -t : Math.abs(c) >= t;
      return hit ? { triggered: true, observed: c, message: `${rule.symbol} moved ${c >= 0 ? '+' : ''}${f(c)}% from the previous close (threshold ${f(t)}%)` } : { triggered: false, observed: c };
    }
    case 'DAY_HIGH_BREAKOUT':
    case 'DAY_LOW_BREAKDOWN': {
      const high = rule.type === 'DAY_HIGH_BREAKOUT';
      const level = high ? q.high : q.low;
      if (level == null) return { triggered: false, observed: q.ltp };
      // Arm once per session: remember the day's high/low as it stood when evaluation began.
      if (rule.referenceSession !== ctx.sessionDate || rule.referenceLevel == null) return { triggered: false, observed: q.ltp, rearm: { level, session: ctx.sessionDate } };
      const buffer = Math.max(0, t) / 100;
      const trigger = high ? rule.referenceLevel * (1 + buffer) : rule.referenceLevel * (1 - buffer);
      const hit = high ? q.ltp > trigger : q.ltp < trigger;
      return hit
        ? { triggered: true, observed: q.ltp, message: `${rule.symbol} ${high ? 'broke above the day high' : 'broke below the day low'} of ${f(rule.referenceLevel)} (now ${f(q.ltp)})` }
        : { triggered: false, observed: q.ltp };
    }
    case 'INDEX_LEVEL_CROSS': {
      const prev = ctx.prevLtp;
      if (prev == null || prev === q.ltp) return { triggered: false, observed: q.ltp };
      const up = prev < t && q.ltp >= t;
      const down = prev > t && q.ltp <= t;
      const hit = rule.direction === 'UP' ? up : rule.direction === 'DOWN' ? down : up || down;
      return hit ? { triggered: true, observed: q.ltp, message: `${rule.symbol} crossed ${up ? 'above' : 'below'} ${f(t)} (now ${f(q.ltp)})` } : { triggered: false, observed: q.ltp };
    }
    case 'VOLUME_ABOVE': {
      const v = q.volume;
      if (v == null) return { triggered: false, observed: null };
      return v >= t ? { triggered: true, observed: v, message: `${rule.symbol} volume ${f(v, 0)} reached the ${f(t, 0)} threshold` } : { triggered: false, observed: v };
    }
    default:
      return { triggered: false, observed: null };
  }
}

/** Identity used to reject duplicate alerts. */
export function alertDedupeKey(a: { userId: string; exchange: string; token: string; type: string; threshold: number; direction: string }): string {
  return [a.userId, a.exchange, a.token, a.type, Number(a.threshold).toFixed(4), a.direction].join('|');
}
