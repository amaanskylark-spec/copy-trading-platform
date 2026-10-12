import { useEffect, useState } from 'react';
import { api, type ApiError } from '../lib/api';
import type { Configuration, Preview } from '../lib/types';
import { Button, Callout, cx, ErrorBanner, Loading, Modal, useToast } from './ui';
import { PreviewSummary, RecipientTable } from './RecipientPreview';

type Target = { tradingMode: 'AUTOMATE' | 'MANUAL'; recipientScope: 'ALL_ENABLED' | 'SELECTED' };

const OPTIONS: Array<Target & { key: string; title: string; desc: string }> = [
  { key: 'AUTO_ALL', tradingMode: 'AUTOMATE', recipientScope: 'ALL_ENABLED', title: 'Automate — all enabled accounts', desc: 'Every connected child account marked “eligible for automation”.' },
  { key: 'AUTO_SEL', tradingMode: 'AUTOMATE', recipientScope: 'SELECTED', title: 'Automate — selected groups/accounts', desc: 'Only the groups and accounts chosen under Automation recipients.' },
  { key: 'MANUAL', tradingMode: 'MANUAL', recipientScope: 'SELECTED', title: 'Manual account selection', desc: 'Only the groups and accounts you pick under Manual selection.' },
];

const keyOf = (t: Target) => (t.tradingMode === 'MANUAL' ? 'MANUAL' : t.recipientScope === 'ALL_ENABLED' ? 'AUTO_ALL' : 'AUTO_SEL');

/**
 * Trading-mode control. The highlighted option is ALWAYS the server-persisted mode. Choosing another
 * option opens a confirmation dialog with the server-computed recipient preview; the switch is applied
 * only after the server accepts it with the matching version + recipient hash.
 */
export function ModeControl({ config, onChanged }: { config: Configuration; onChanged: (c: Configuration) => void }) {
  const current = keyOf(config);
  const [target, setTarget] = useState<(typeof OPTIONS)[number] | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [loading, setLoading] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<ApiError | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const toast = useToast();

  useEffect(() => {
    if (!target) return;
    setPreview(null);
    setError(null);
    setNotice(null);
    setLoading(true);
    api
      .post<Preview>(`/copy-configurations/${config.id}/preview-recipients`, { tradingMode: target.tradingMode, recipientScope: target.recipientScope })
      .then(setPreview)
      .catch((e) => setError(e))
      .finally(() => setLoading(false));
  }, [target, config.id]);

  const confirm = async () => {
    if (!target || !preview) return;
    setPending(true);
    setError(null);
    try {
      const r = await api.post<{ configuration: Configuration; preview: Preview }>(`/copy-configurations/${config.id}/set-mode`, {
        tradingMode: target.tradingMode,
        recipientScope: target.recipientScope,
        expectedVersion: config.version,
        recipientHash: preview.recipientHash,
        confirm: true,
      });
      toast('ok', `Mode changed to “${target.title}”. Applies to new master orders from now on.`);
      setTarget(null);
      onChanged(r.configuration);
    } catch (e) {
      const err = e as ApiError;
      if (err.code === 'RECIPIENTS_CHANGED') {
        setPreview((err.details as { preview: Preview }).preview);
        setNotice('The recipients changed while you were reviewing. Check the updated list below and confirm again.');
      } else setError(err);
    } finally {
      setPending(false);
    }
  };

  return (
    <>
      <div role="radiogroup" aria-label="Trading mode" className="grid gap-2 md:grid-cols-3">
        {OPTIONS.map((o) => {
          const isCurrent = o.key === current;
          return (
            <button
              key={o.key}
              role="radio"
              aria-checked={isCurrent}
              onClick={() => !isCurrent && setTarget(o)}
              className={cx(
                'rounded-xl border p-3 text-left transition-colors',
                isCurrent ? 'border-emerald-500/60 bg-emerald-500/10' : 'border-ink-600 bg-ink-850 hover:border-ink-500',
              )}
            >
              <div className="flex items-center gap-2">
                <span className={cx('flex h-4 w-4 items-center justify-center rounded-full border', isCurrent ? 'border-emerald-400' : 'border-ink-500')}>
                  {isCurrent && <span className="h-2 w-2 rounded-full bg-emerald-400" />}
                </span>
                <span className="text-sm font-medium text-slate-100">{o.title}</span>
              </div>
              <p className="mt-1 pl-6 text-xs text-slate-400">{o.desc}</p>
              {isCurrent && <p className="mt-1 pl-6 text-[11px] font-medium text-emerald-300">Current (saved on server)</p>}
            </button>
          );
        })}
      </div>

      <Modal
        open={!!target}
        onClose={() => !pending && setTarget(null)}
        size="lg"
        title={`Switch to “${target?.title}”?`}
        footer={
          <>
            <Button variant="ghost" onClick={() => setTarget(null)} disabled={pending}>
              Keep current mode
            </Button>
            <Button variant="primary" onClick={confirm} loading={pending} disabled={!preview || loading}>
              Confirm switch
            </Button>
          </>
        }
      >
        <div className="space-y-4">
          <div className="grid gap-2 text-sm sm:grid-cols-2">
            <div className="rounded-lg border border-ink-700 bg-ink-850 p-3">
              <div className="text-[11px] uppercase tracking-wider text-slate-500">From</div>
              <div className="text-slate-200">{OPTIONS.find((o) => o.key === current)?.title}</div>
            </div>
            <div className="rounded-lg border border-emerald-500/40 bg-emerald-500/5 p-3">
              <div className="text-[11px] uppercase tracking-wider text-slate-500">To</div>
              <div className="text-slate-100">{target?.title}</div>
            </div>
          </div>
          <Callout tone="info">
            {config.enabled ? (
              <>This configuration is <b>active ({config.executionMode.toLowerCase()})</b>. The switch is atomic: master orders received after it are copied only to the accounts below. </>
            ) : (
              <>This configuration is <b>paused</b>; nothing is copied until you activate it. </>
            )}
            Existing child orders and positions are <b>not closed or changed</b>.
          </Callout>
          {notice && <Callout tone="warn">{notice}</Callout>}
          <ErrorBanner error={error} />
          {loading && <Loading label="Computing recipients on the server…" />}
          {preview && (
            <>
              <PreviewSummary preview={preview} />
              <RecipientTable preview={preview} />
            </>
          )}
        </div>
      </Modal>
    </>
  );
}
