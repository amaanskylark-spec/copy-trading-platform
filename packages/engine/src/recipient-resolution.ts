/**
 * THE single recipient-resolution service.
 *
 * Used by:
 *  - the API, to show an effective-recipient preview before a mode change / activation, and
 *  - the worker, to decide the target accounts for every accepted master event.
 *
 * Steps (in order):
 *  1. Load the server-persisted configuration, trading mode and scope (optionally a hypothetical
 *     mode/scope for previews).
 *  2. Build the candidate set:
 *       AUTOMATE + ALL_ENABLED → every CHILD account of the user (must be automation-eligible)
 *       AUTOMATE + SELECTED    → members of groups assigned to the AUTOMATION scope + accounts
 *                                individually assigned to the AUTOMATION scope
 *       MANUAL                 → members of groups picked in the MANUAL selection + individually
 *                                selected accounts (MANUAL scope). Never falls back to "all".
 *  3. Deduplicate by account id (overlapping groups → one entry, flagged `overlapping`).
 *  4. Exclude disabled / disconnected / blocked / unauthorized / master / non-child accounts,
 *     disabled groups & members, instrument allowlists, risk limits — each with a reason.
 *  5. Resolve the quantity rule (member > account > group > system) and compute the quantity.
 *  6. Return a preview with a stable `recipientHash` the UI must echo back to confirm.
 */
import {
  calculateChildQuantity,
  maskClientCode,
  pickPrimaryGroup,
  resolveQuantityRule,
  type ExclusionReason,
  type ExecutionMode,
  type RecipientEntry,
  type RecipientPreview,
  type RecipientScope,
  type TradingMode,
} from '@ct/shared';
import type { BrokerAccount, CopyGroup, CopyGroupMember, Db, RiskSetting } from '@ct/database';
import { sha256 } from './crypto.js';

export class NotFoundError extends Error {
  status = 404;
  constructor(what: string) {
    super(`${what} not found`);
  }
}

export interface OrderLike {
  symbol: string;
  exchange: string;
  side?: 'BUY' | 'SELL';
  quantity: number;
  lotSize: number;
  price: number | null;
  productType?: string | null;
}

export interface ResolveOptions {
  /** Preview a hypothetical execution mode (used before activating in LIVE). */
  executionMode?: ExecutionMode;
  tradingMode?: TradingMode;
  recipientScope?: RecipientScope;
  order?: OrderLike | null;
  /** Lock the configuration row FOR SHARE (worker event processing inside a transaction). */
  lockConfig?: boolean;
  /** order.quantity is already the final child quantity (pre-submission re-check). */
  exactChildQuantity?: boolean;
}

type GroupWithMembers = CopyGroup & { members: (CopyGroupMember & { childAccount: BrokerAccount })[] };

const n = (d: unknown): number | null => (d == null ? null : Number(d));

export async function resolveRecipients(db: Db, userId: string, configurationId: string, opts: ResolveOptions = {}): Promise<RecipientPreview> {
  if (opts.lockConfig) {
    // Serializes with set-mode / activate / pause, which take FOR UPDATE on the same row.
    await db.$queryRaw`SELECT id FROM copy_configurations WHERE id = ${configurationId}::uuid FOR SHARE`;
  }
  const config = await db.copyConfiguration.findFirst({
    where: { id: configurationId, userId, deletedAt: null },
    include: { masterAccount: true },
  });
  if (!config) throw new NotFoundError('Configuration');

  const mode: TradingMode = opts.tradingMode ?? config.tradingMode;
  const scope: RecipientScope = mode === 'MANUAL' ? 'SELECTED' : (opts.recipientScope ?? config.recipientScope);
  const selectionScope = mode === 'MANUAL' ? 'MANUAL' : 'AUTOMATION';
  const executionMode: ExecutionMode = opts.executionMode ?? config.executionMode;
  const control = await db.tradingControl.findUnique({ where: { userId } });
  const warnings: string[] = [];

  // ── Candidate set ──
  type Via = RecipientEntry['via'][number];
  const candidates = new Map<string, { account: BrokerAccount; via: Via[]; groups: GroupWithMembers[]; members: Map<string, CopyGroupMember> }>();
  const add = (account: BrokerAccount, via: Via, group?: GroupWithMembers, member?: CopyGroupMember) => {
    let c = candidates.get(account.id);
    if (!c) {
      c = { account, via: [], groups: [], members: new Map() };
      candidates.set(account.id, c);
    }
    c.via.push(via);
    if (group && member) {
      c.groups.push(group);
      c.members.set(group.id, member);
    }
  };

  const groupInclude = { members: { include: { childAccount: true } } } as const;

  if (mode === 'AUTOMATE' && scope === 'ALL_ENABLED') {
    const accounts = await db.brokerAccount.findMany({ where: { userId, accountRole: 'CHILD', deletedAt: null } });
    for (const a of accounts) add(a, { kind: 'ALL_ENABLED' });
    // Group settings still apply: use the account's enabled group memberships for defaults.
    const groups = (await db.copyGroup.findMany({
      where: { userId, deletedAt: null, enabled: true, members: { some: { childAccountId: { in: accounts.map((a) => a.id) } } } },
      include: groupInclude,
    })) as GroupWithMembers[];
    for (const g of groups) {
      for (const m of g.members) {
        const c = candidates.get(m.childAccountId);
        if (c && m.enabled) {
          c.groups.push(g);
          c.members.set(g.id, m);
        }
      }
    }
  } else {
    const selGroups = await db.copyConfigurationGroup.findMany({
      where: { configurationId, scope: selectionScope, group: { deletedAt: null } },
      include: { group: { include: groupInclude } },
    });
    for (const sg of selGroups) {
      const g = sg.group as GroupWithMembers;
      if (g.userId !== userId) continue; // defence in depth
      if (g.masterAccountId && g.masterAccountId !== config.masterAccountId) {
        warnings.push(`Group "${g.name}" is linked to a different master account than this configuration.`);
      }
      for (const m of g.members) add(m.childAccount, { kind: 'GROUP', groupId: g.id, groupName: g.name }, g, m);
    }
    const selAccounts = await db.copyConfigurationAccount.findMany({
      where: { configurationId, scope: selectionScope, selected: true },
      include: { childAccount: true },
    });
    for (const sa of selAccounts) add(sa.childAccount, { kind: 'ACCOUNT' });
  }

  // ── Risk settings ──
  const configRisk = await db.riskSetting.findFirst({ where: { configurationId, enabled: true } });
  const allGroupIds = [...new Set([...candidates.values()].flatMap((c) => c.groups.map((g) => g.id)))];
  const groupRisks = allGroupIds.length ? await db.riskSetting.findMany({ where: { groupId: { in: allGroupIds }, enabled: true } }) : [];
  const groupRiskById = new Map<string, RiskSetting>(groupRisks.map((r) => [r.groupId!, r]));

  // Exposure & daily-loss inputs (only needed when evaluating a concrete order)
  const order = opts.order ?? null;
  const accountIds = [...candidates.keys()];
  const exposure = order && accountIds.length ? await loadExposure(db, accountIds) : new Map<string, Map<string, number>>();
  const pnl = order && accountIds.length ? await loadDailyPnl(db, accountIds) : new Map<string, number>();

  // ── Evaluate each candidate ──
  const recipients: RecipientEntry[] = [];
  for (const c of candidates.values()) {
    const a = c.account;
    const reasons: ExclusionReason[] = [];
    let detail: string | undefined;

    if (a.userId !== userId) reasons.push('CROSS_USER');
    if (a.deletedAt) reasons.push('ACCOUNT_DELETED');
    if (a.id === config.masterAccountId) reasons.push('IS_MASTER_ACCOUNT');
    if (a.accountRole !== 'CHILD') reasons.push('NOT_A_CHILD_ACCOUNT');
    if (!a.copyEnabled) reasons.push('ACCOUNT_COPY_DISABLED');
    if (a.blocked) reasons.push('ACCOUNT_BLOCKED');
    if (a.connectionStatus !== 'CONNECTED') reasons.push('ACCOUNT_DISCONNECTED');
    if (mode === 'AUTOMATE' && scope === 'ALL_ENABLED' && !a.automationEligible) reasons.push('NOT_AUTOMATION_ELIGIBLE');
    if (executionMode === 'LIVE' && a.broker === 'PAPER') reasons.push('LIVE_NOT_SUPPORTED_FOR_BROKER');

    // Group / member enablement: an account reached ONLY through disabled groups/members is excluded.
    const directly = c.via.some((v) => v.kind !== 'GROUP');
    const enabledGroups = c.groups.filter((g) => g.enabled && c.members.get(g.id)?.enabled);
    if (!directly && c.groups.length > 0 && enabledGroups.length === 0) {
      if (c.groups.every((g) => !g.enabled)) reasons.push('GROUP_DISABLED');
      else reasons.push('MEMBER_DISABLED');
    }

    const primary = pickPrimaryGroup(enabledGroups.length ? enabledGroups : c.groups.filter((g) => g.enabled));
    const member = primary ? c.members.get(primary.id) : undefined;
    const rule = resolveQuantityRule(
      member ? { quantityMode: member.quantityModeOverride, multiplier: n(member.multiplierOverride), fixedQuantity: member.fixedQuantityOverride } : null,
      { quantityMode: a.quantityModeOverride, multiplier: n(a.multiplierOverride), fixedQuantity: a.fixedQuantityOverride },
      primary ? { quantityMode: primary.defaultQuantityMode, multiplier: n(primary.defaultMultiplier), fixedQuantity: primary.defaultFixedQuantity } : null,
    );
    const gRisk = primary ? groupRiskById.get(primary.id) : undefined;
    const qtyCaps = [member?.maxQuantityOverride, a.maxOrderQuantity, primary?.maxOrderQuantity, gRisk?.maxOrderQuantity, configRisk?.maxOrderQuantity];
    const applicableCaps = qtyCaps.filter((x): x is number => x != null && x > 0);
    const maxQuantity = applicableCaps.length ? Math.min(...applicableCaps) : null;

    let calculatedQuantity: number | null = null;
    if (order) {
      // Instrument allowlists (group + risk settings; empty list = all allowed)
      const exLists = [primary?.allowedExchanges, gRisk?.allowedExchanges, configRisk?.allowedExchanges].filter((l): l is string[] => !!l && l.length > 0);
      if (exLists.some((l) => !l.includes(order.exchange.toUpperCase()))) reasons.push('EXCHANGE_NOT_ALLOWED');
      if (primary?.allowedProductTypes?.length && order.productType && !primary.allowedProductTypes.includes(order.productType.toUpperCase())) {
        reasons.push('PRODUCT_NOT_ALLOWED');
      }

      const q = opts.exactChildQuantity
        ? { ok: true, quantity: order.quantity, reason: undefined, detail: undefined }
        : calculateChildQuantity({ masterQuantity: order.quantity, lotSize: order.lotSize, rule, caps: qtyCaps });
      calculatedQuantity = q.quantity || null;
      if (!q.ok && q.reason) {
        reasons.push(q.reason);
        detail = q.detail;
      }

      if (q.ok && order.price && order.price > 0) {
        const value = q.quantity * order.price;
        const valueCaps = [configRisk?.maxOrderValue, gRisk?.maxOrderValue].map(n).filter((x): x is number => x != null && x > 0);
        if (valueCaps.length && value > Math.min(...valueCaps)) {
          reasons.push('ORDER_VALUE_ABOVE_MAX');
          detail = `order value ${value.toFixed(2)} > max ${Math.min(...valueCaps)}`;
        }
        // Exposure: approximate open notional from today's copied child orders (README "Known limitations").
        const bySymbol = exposure.get(a.id) ?? new Map<string, number>();
        const key = `${order.exchange}:${order.symbol}`;
        const signed = (order.side === 'SELL' ? -1 : 1) * value;
        const before = [...bySymbol.values()].reduce((s, v) => s + Math.abs(v), 0);
        const symBefore = bySymbol.get(key) ?? 0;
        const after = before - Math.abs(symBefore) + Math.abs(symBefore + signed);
        const increases = after > before;
        const expCaps = [a.maxOpenExposure, primary?.maxOpenExposure, gRisk?.maxOpenExposure, configRisk?.maxOpenExposure].map(n).filter((x): x is number => x != null && x > 0);
        if (increases && expCaps.length && after > Math.min(...expCaps)) {
          reasons.push('EXPOSURE_LIMIT');
          detail = `exposure ${after.toFixed(0)} > max ${Math.min(...expCaps)}`;
        }
        // Daily loss: enforced only when reliable P&L is available; exposure-reducing orders still allowed.
        const lossCaps = [a.maxDailyLoss, gRisk?.maxDailyLoss, configRisk?.maxDailyLoss].map(n).filter((x): x is number => x != null && x > 0);
        const dayPnl = pnl.get(a.id);
        if (increases && lossCaps.length && dayPnl != null && dayPnl <= -Math.min(...lossCaps)) reasons.push('DAILY_LOSS_LIMIT');
      }
    }

    recipients.push({
      accountId: a.id,
      displayName: a.displayName,
      clientCodeMasked: maskClientCode(a.clientCode),
      broker: a.broker,
      connectionStatus: a.connectionStatus,
      via: c.via,
      primaryGroupId: primary?.id ?? null,
      primaryGroupName: primary?.name ?? null,
      rule,
      calculatedQuantity,
      maxQuantity,
      eligible: reasons.length === 0,
      exclusionReasons: [...new Set(reasons)],
      exclusionDetail: detail,
      overlapping: c.via.filter((v) => v.kind === 'GROUP').length > 1,
    });
  }

  recipients.sort((x, y) => Number(y.eligible) - Number(x.eligible) || x.displayName.localeCompare(y.displayName));
  const eligible = recipients.filter((r) => r.eligible);
  const overlapWarnings = recipients
    .filter((r) => r.overlapping)
    .map((r) => ({ accountId: r.accountId, displayName: r.displayName, groups: r.via.flatMap((v) => (v.kind === 'GROUP' ? [v.groupName] : [])) }));

  if (candidates.size === 0) {
    warnings.push(mode === 'MANUAL' ? 'No accounts or groups are selected for manual copying.' : 'No accounts are in the automation scope.');
  } else if (eligible.length === 0) {
    warnings.push('No eligible recipients: new master orders would not be copied to any account.');
  }
  if (overlapWarnings.length) warnings.push(`${overlapWarnings.length} account(s) are included through multiple groups — each will still receive exactly one copy.`);
  if (config.masterAccount.connectionStatus !== 'CONNECTED') warnings.push('Master account is not connected — master orders cannot be detected.');
  if (control?.killSwitchActive) warnings.push('Global kill switch is active — no new copies will be created.');

  const hashInput = JSON.stringify({
    mode,
    scope,
    executionMode,
    eligible: eligible.map((r) => [r.accountId, r.rule.mode, r.rule.multiplier, r.rule.fixedLots, r.maxQuantity]).sort(),
  });

  return {
    configurationId: config.id,
    configurationName: config.name,
    configVersion: config.version,
    tradingMode: mode,
    recipientScope: scope,
    executionMode,
    configEnabled: config.enabled,
    killSwitchActive: !!control?.killSwitchActive,
    masterAccount: {
      id: config.masterAccount.id,
      displayName: config.masterAccount.displayName,
      clientCodeMasked: maskClientCode(config.masterAccount.clientCode),
      connectionStatus: config.masterAccount.connectionStatus,
    },
    recipients,
    eligibleCount: eligible.length,
    excludedCount: recipients.length - eligible.length,
    overlapWarnings,
    warnings,
    recipientHash: sha256(hashInput).slice(0, 32),
    sampleOrder: order ? { symbol: order.symbol, exchange: order.exchange, quantity: order.quantity, lotSize: order.lotSize, price: order.price } : null,
    generatedAt: new Date().toISOString(),
  };
}

/** Per account → per "EXCHANGE:SYMBOL" signed notional of today's live/filled child orders. */
async function loadExposure(db: Db, accountIds: string[]): Promise<Map<string, Map<string, number>>> {
  const since = startOfIstDay();
  const rows = await db.order.findMany({
    where: {
      accountId: { in: accountIds },
      isMaster: false,
      createdAt: { gte: since },
      status: { in: ['PENDING', 'OPEN', 'TRIGGER_PENDING', 'PARTIALLY_FILLED', 'FILLED'] },
    },
    select: { accountId: true, exchange: true, symbol: true, side: true, status: true, requestedQuantity: true, filledQuantity: true, price: true, averageFillPrice: true },
  });
  const out = new Map<string, Map<string, number>>();
  for (const r of rows) {
    const qty = r.status === 'FILLED' || r.status === 'PARTIALLY_FILLED' ? r.filledQuantity : r.requestedQuantity;
    const px = Number(r.averageFillPrice ?? r.price ?? 0);
    if (!px || !qty) continue;
    const m = out.get(r.accountId) ?? new Map<string, number>();
    const key = `${r.exchange}:${r.symbol}`;
    m.set(key, (m.get(key) ?? 0) + (r.side === 'BUY' ? 1 : -1) * qty * px);
    out.set(r.accountId, m);
  }
  return out;
}

async function loadDailyPnl(db: Db, accountIds: string[]): Promise<Map<string, number>> {
  const rows = await db.dailyRiskSnapshot.findMany({ where: { accountId: { in: accountIds }, tradingDate: istDateOnly(), pnlReliable: true } });
  return new Map(rows.map((r) => [r.accountId, Number(r.realizedPnl) + Number(r.unrealizedPnl)]));
}

export function startOfIstDay(now = Date.now()): Date {
  const IST = (5 * 60 + 30) * 60_000;
  const ist = new Date(now + IST);
  return new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate()) - IST);
}

export function istDateOnly(now = Date.now()): Date {
  const IST = (5 * 60 + 30) * 60_000;
  const ist = new Date(now + IST);
  return new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate()));
}
