/**
 * Background market-alert evaluation. Runs inside the market-data worker, independent of any
 * browser. Guarantees:
 *   - only FRESH data from the current session is evaluated (never cached/closing values),
 *   - at most one trigger per alert per trading session (unique alert_id + session_date),
 *   - ONCE alerts move to TRIGGERED atomically with their history row,
 *   - expired alerts move to EXPIRED,
 *   - alerts only notify — they never place, modify or cancel orders.
 */
import type { Db, MarketAlert } from '@ct/database';
import { notify } from '@ct/engine';
import { evaluateAlert } from '@ct/market-data';
import type { MarketStatus } from '@ct/shared';
import type { QuoteStore } from './quote-store.js';

export const ALERT_FRESH_MS = 60_000;

export interface AlertRunnerState {
  alerts: MarketAlert[];
  loadedAt: number;
  /** Last LTP seen per alert (level crossings need two observations). */
  prevLtp: Map<string, number>;
  /** `${alertId}|${session}` already triggered this session (avoids DB round-trips). */
  fired: Set<string>;
}

export const newAlertRunnerState = (): AlertRunnerState => ({ alerts: [], loadedAt: 0, prevLtp: new Map(), fired: new Set() });

export async function reloadAlerts(db: Db, st: AlertRunnerState): Promise<void> {
  st.alerts = await db.marketAlert.findMany({ where: { enabled: true, status: 'ACTIVE' } });
  st.loadedAt = Date.now();
  const ids = new Set(st.alerts.map((a) => a.id));
  for (const k of st.prevLtp.keys()) if (!ids.has(k)) st.prevLtp.delete(k);
}

export async function runAlertCycle(
  db: Db,
  store: Pick<QuoteStore, 'get'>,
  status: Pick<MarketStatus, 'isOpen' | 'sessionDate'>,
  st: AlertRunnerState,
  opts: { now?: Date; reloadMs?: number } = {},
): Promise<{ triggered: number; expired: number }> {
  const now = opts.now ?? new Date();
  if (Date.now() - st.loadedAt > (opts.reloadMs ?? 3000)) await reloadAlerts(db, st);
  let triggered = 0;
  let expired = 0;
  for (const a of [...st.alerts]) {
    if (a.expiresAt && a.expiresAt.getTime() <= now.getTime()) {
      await db.marketAlert.updateMany({ where: { id: a.id, status: 'ACTIVE' }, data: { status: 'EXPIRED' } });
      st.alerts = st.alerts.filter((x) => x.id !== a.id);
      expired++;
      await notify(db, a.userId, 'market.alert', { alertId: a.id, expired: true });
      continue;
    }
    if (!status.isOpen) continue;
    const firedKey = `${a.id}|${a.armCount}|${status.sessionDate}`;
    if (st.fired.has(firedKey)) continue;
    const q = store.get(`${a.exchange}:${a.token}`);
    if (!q || q.sessionDate !== status.sessionDate || now.getTime() - q.receivedAt.getTime() > ALERT_FRESH_MS) continue;
    const ev = evaluateAlert(
      { type: a.type, threshold: a.threshold, direction: a.direction, referenceLevel: a.referenceLevel, referenceSession: a.referenceSession, symbol: a.symbol },
      { ltp: q.ltp, high: q.high, low: q.low, prevClose: q.prevClose, changePct: q.changePct, volume: q.volume },
      { sessionDate: status.sessionDate, prevLtp: st.prevLtp.get(a.id) ?? null },
    );
    st.prevLtp.set(a.id, q.ltp);
    if (ev.rearm) {
      await db.marketAlert.update({ where: { id: a.id }, data: { referenceLevel: ev.rearm.level, referenceSession: ev.rearm.session } });
      a.referenceLevel = ev.rearm.level;
      a.referenceSession = ev.rearm.session;
    }
    if (!ev.triggered || ev.observed == null) continue;
    // Unique (alert, session, armCount) makes this idempotent across worker restarts / failovers.
    const ins = await db.marketAlertHistory.createMany({
      data: [{ alertId: a.id, userId: a.userId, sessionDate: status.sessionDate, armCount: a.armCount, symbol: a.symbol, type: a.type, threshold: a.threshold, observedValue: ev.observed, message: ev.message ?? a.symbol, triggeredAt: now }],
      skipDuplicates: true,
    });
    if (ins.count === 0) {
      st.fired.add(firedKey); // already triggered this session (e.g. by a previous worker run)
      continue;
    }
    st.fired.add(firedKey);
    await db.marketAlert.update({ where: { id: a.id }, data: { lastTriggeredAt: now, status: a.repeat === 'ONCE' ? 'TRIGGERED' : 'ACTIVE' } });
    if (a.repeat === 'ONCE') st.alerts = st.alerts.filter((x) => x.id !== a.id);
    triggered++;
    await notify(db, a.userId, 'market.alert', { alertId: a.id, symbol: a.symbol, message: ev.message });
  }
  // Keep the fired set bounded to the current session.
  for (const k of st.fired) if (!k.endsWith(`|${status.sessionDate}`)) st.fired.delete(k);
  return { triggered, expired };
}
