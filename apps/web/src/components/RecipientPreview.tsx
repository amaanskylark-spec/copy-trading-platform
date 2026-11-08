import { EXCLUSION_REASON_LABEL, BROKER_INFO } from '@ct/shared';
import type { Preview, RecipientEntry } from '../lib/types';
import { RULE_SOURCE_LABEL, ruleLabel } from '../lib/format';
import { Badge, Callout, ConnectionBadge, cx, Table, Td, Th } from './ui';

function viaLabel(r: RecipientEntry) {
  return r.via.map((v, i) =>
    v.kind === 'GROUP' ? (
      <Badge key={i} tone="slate">{v.groupName}</Badge>
    ) : v.kind === 'ACCOUNT' ? (
      <Badge key={i} tone="blue">Selected directly</Badge>
    ) : (
      <Badge key={i} tone="violet">All enabled</Badge>
    ),
  );
}

export function PreviewSummary({ preview }: { preview: Preview }) {
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-3 text-sm">
        <span>
          <b className="text-lg tabular-nums text-emerald-400">{preview.eligibleCount}</b> <span className="text-slate-400">will receive copies</span>
        </span>
        <span className="text-slate-600">·</span>
        <span>
          <b className="tabular-nums text-slate-200">{preview.excludedCount}</b> <span className="text-slate-400">excluded</span>
        </span>
        {preview.masterAccount && (
          <>
            <span className="text-slate-600">·</span>
            <span className="text-slate-400">
              Master: <span className="text-slate-200">{preview.masterAccount.displayName}</span>
            </span>
          </>
        )}
      </div>
      {preview.warnings.map((w) => (
        <Callout key={w} tone="warn">{w}</Callout>
      ))}
      {preview.overlapWarnings.length > 0 && (
        <Callout tone="info" title="Accounts in more than one selected group">
          {preview.overlapWarnings.map((o) => `${o.displayName} (${o.groups.join(', ')})`).join('; ')}. Each account still receives <b>exactly one</b> order per master order.
        </Callout>
      )}
    </div>
  );
}

export function RecipientTable({ preview, compact }: { preview: Preview; compact?: boolean }) {
  const rows = [...preview.recipients].sort((a, b) => Number(b.eligible) - Number(a.eligible) || a.displayName.localeCompare(b.displayName));
  const showQty = !!preview.sampleOrder;
  if (rows.length === 0) {
    return <div className="rounded-lg border border-dashed border-ink-600 px-4 py-6 text-center text-sm text-slate-400">No accounts are selected for this mode.</div>;
  }
  return (
    <Table>
      <thead>
        <tr>
          <Th>Account</Th>
          {!compact && <Th>Included via</Th>}
          <Th>Rule</Th>
          {showQty && <Th className="text-right">Qty for sample</Th>}
          <Th>Connection</Th>
          <Th>Result</Th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => (
          <tr key={r.accountId} className={cx(!r.eligible && 'opacity-70')}>
            <Td>
              <div className="font-medium">{r.displayName}</div>
              <div className="font-mono text-[11px] text-slate-500">
                {r.clientCodeMasked} · {BROKER_INFO[r.broker].shortLabel}
              </div>
            </Td>
            {!compact && (
              <Td>
                <div className="flex flex-wrap gap-1">{viaLabel(r)}</div>
                {r.overlapping && <div className="mt-1 text-[11px] text-sky-300">In multiple groups — one order only (rule from {r.primaryGroupName ?? 'account'})</div>}
              </Td>
            )}
            <Td>
              <div className="tabular-nums">{ruleLabel(r.rule)}</div>
              <div className="text-[11px] text-slate-500">{RULE_SOURCE_LABEL[r.rule.source] ?? r.rule.source}{r.maxQuantity ? ` · max ${r.maxQuantity}` : ''}</div>
            </Td>
            {showQty && <Td className="text-right font-semibold tabular-nums">{r.calculatedQuantity ?? '—'}</Td>}
            <Td>
              <ConnectionBadge status={r.connectionStatus} />
            </Td>
            <Td>
              {r.eligible ? (
                <Badge tone="green">Will copy</Badge>
              ) : (
                <div className="space-y-0.5">
                  {r.exclusionReasons.map((x) => (
                    <div key={x} className="text-xs text-amber-200">{EXCLUSION_REASON_LABEL[x] ?? x}</div>
                  ))}
                  {r.exclusionDetail && <div className="text-[11px] text-slate-500">{r.exclusionDetail}</div>}
                </div>
              )}
            </Td>
          </tr>
        ))}
      </tbody>
    </Table>
  );
}
