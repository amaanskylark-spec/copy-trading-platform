import { useEffect, useState } from 'react';
import { LIVE_CONFIRMATION_PHRASE } from '@ct/shared';
import { api, type ApiError } from '../lib/api';
import type { Configuration, Preview } from '../lib/types';
import { Button, Callout, cx, ErrorBanner, Field, Input, Loading, Modal, useToast } from './ui';
import { PreviewSummary, RecipientTable } from './RecipientPreview';

/**
 * Activation always shows the server-computed recipients for the chosen execution mode.
 * LIVE needs password re-entry + typed phrase; the server enforces both (and LIVE_TRADING_ALLOWED).
 */
export function ActivateDialog({ config, open, onClose, onActivated }: { config: Configuration; open: boolean; onClose: () => void; onActivated: (c: Configuration) => void }) {
  const [mode, setMode] = useState<'PAPER' | 'LIVE'>('PAPER');
  const [preview, setPreview] = useState<Preview | null>(null);
  const [loading, setLoading] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<ApiError | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [password, setPassword] = useState('');
  const [phrase, setPhrase] = useState('');
  const toast = useToast();

  useEffect(() => {
    if (!open) return;
    setMode(config.executionMode);
    setPassword('');
    setPhrase('');
    setNotice(null);
  }, [open, config.executionMode]);

  useEffect(() => {
    if (!open) return;
    setPreview(null);
    setError(null);
    setLoading(true);
    api
      .post<Preview>(`/copy-configurations/${config.id}/preview-recipients`, { executionMode: mode })
      .then(setPreview)
      .catch(setError)
      .finally(() => setLoading(false));
  }, [open, mode, config.id, config.version]);

  const live = mode === 'LIVE';
  const canSubmit = !!preview && preview.eligibleCount > 0 && (!live || (password.length > 0 && phrase === LIVE_CONFIRMATION_PHRASE));

  const submit = async () => {
    if (!preview) return;
    setPending(true);
    setError(null);
    try {
      const r = await api.post<{ configuration: Configuration }>(`/copy-configurations/${config.id}/activate`, {
        expectedVersion: config.version,
        recipientHash: preview.recipientHash,
        confirm: true,
        executionMode: mode,
        ...(live ? { password, confirmationPhrase: phrase } : {}),
      });
      toast('ok', `${config.name} is now active (${mode.toLowerCase()}) for ${preview.eligibleCount} account(s).`);
      onActivated(r.configuration);
      onClose();
    } catch (e) {
      const err = e as ApiError;
      if (err.code === 'RECIPIENTS_CHANGED' || err.code === 'NO_ELIGIBLE_RECIPIENTS') {
        const p = (err.details as { preview?: Preview } | undefined)?.preview;
        if (p) setPreview(p);
        setNotice(err.message);
      } else setError(err);
    } finally {
      setPending(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={() => !pending && onClose()}
      size="lg"
      danger={live}
      title={`Activate “${config.name}”`}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={pending}>
            Cancel
          </Button>
          <Button variant={live ? 'danger' : 'primary'} onClick={submit} loading={pending} disabled={!canSubmit}>
            {live ? 'Enable LIVE copying' : 'Start paper copying'}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <div>
          <div className="mb-1.5 text-xs font-medium text-slate-300">Execution mode</div>
          <div className="grid gap-2 sm:grid-cols-2">
            {(['PAPER', 'LIVE'] as const).map((m) => (
              <button
                key={m}
                onClick={() => setMode(m)}
                className={cx(
                  'rounded-xl border p-3 text-left',
                  mode === m ? (m === 'LIVE' ? 'border-rose-500/70 bg-rose-500/10' : 'border-amber-400/60 bg-amber-400/10') : 'border-ink-600 bg-ink-850 hover:border-ink-500',
                )}
              >
                <div className={cx('text-sm font-semibold', m === 'LIVE' ? 'text-rose-200' : 'text-amber-200')}>{m === 'PAPER' ? 'Paper (simulated)' : 'LIVE (real orders)'}</div>
                <div className="mt-0.5 text-xs text-slate-400">{m === 'PAPER' ? 'Orders go to the internal paper simulator. No money moves.' : 'Real orders are placed in each child account through its own broker API.'}</div>
              </button>
            ))}
          </div>
        </div>

        {live && (
          <Callout tone="danger" title="Real money">
            Child orders will be placed automatically whenever the master account places, modifies or cancels an order — even when this browser is closed.
            Orders are sent as LIMIT orders (market orders are converted with a price buffer). Brokers require API orders to originate from your registered static IP.
            Pausing later stops new copies but does <b>not</b> close positions.
          </Callout>
        )}

        {live && config.masterAccount.broker === 'PAPER' && (
          <Callout tone="warn">The master of this configuration is a paper account. The server refuses LIVE activation for a paper master — use a real broker master.</Callout>
        )}
        {notice && <Callout tone="warn">{notice}</Callout>}
        <ErrorBanner error={error} />
        {loading && <Loading label="Computing recipients on the server…" />}
        {preview && (
          <>
            <PreviewSummary preview={preview} />
            <RecipientTable preview={preview} compact />
            {preview.eligibleCount === 0 && <Callout tone="warn">No account would receive copies. Fix the exclusions above first.</Callout>}
          </>
        )}

        {live && (
          <div className="grid gap-3 rounded-xl border border-rose-500/30 bg-rose-500/5 p-3 sm:grid-cols-2">
            <Field label="Your account password">
              <Input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />
            </Field>
            <Field label={<>Type <span className="font-mono text-rose-200">{LIVE_CONFIRMATION_PHRASE}</span></>}>
              <Input value={phrase} onChange={(e) => setPhrase(e.target.value)} autoComplete="off" spellCheck={false} />
            </Field>
          </div>
        )}
      </div>
    </Modal>
  );
}
