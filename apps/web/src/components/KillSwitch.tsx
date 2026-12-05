import { useState } from 'react';
import { createPortal } from 'react-dom'; // 1. Portal import karein
import { api } from '../lib/api';
import { useAction } from '../lib/hooks';
import { Button, Callout, ErrorBanner, Field, Input, Modal, useToast } from './ui';

interface Props {
  active: boolean;
  reason?: string | null;
  onChanged: () => void;
  compact?: boolean;
}

export function KillSwitchButton({ active, reason, onChanged, compact }: Props) {
  const [open, setOpen] = useState(false);
  const [why, setWhy] = useState('');
  const [password, setPassword] = useState('');
  const toast = useToast();
  
  const act = useAction(async () => {
    const r = await api.post<{ killSwitchActive: boolean; pausedConfigurations: number }>(
      '/trading/kill-switch', 
      active ? { active: false, password } : { active: true, reason: why || undefined }
    );
    return r;
  });

  const submit = async () => {
    const r = await act.run();
    if (!r) return;
    setOpen(false);
    setPassword('');
    setWhy('');
    toast(r.killSwitchActive ? 'error' : 'ok', r.killSwitchActive ? `Kill switch ON — ${r.pausedConfigurations} configuration(s) paused` : 'Kill switch released. Configurations stay paused until you re-activate them.');
    onChanged();
  };

  // Modal Content Logic
  const modalContent = (
    <Modal
      open={open}
      onClose={() => setOpen(false)}
      danger={!active}
      size="sm"
      title={active ? 'Release kill switch' : 'Activate kill switch'}
      footer={
        <>
          <Button variant="ghost" onClick={() => setOpen(false)}>
            Cancel
          </Button>
          <Button variant={active ? 'primary' : 'danger'} loading={act.pending} onClick={submit} disabled={active && !password}>
            {active ? 'Release' : 'Stop all copying now'}
          </Button>
        </>
      }
    >
      {active ? (
        <div className="space-y-3">
          {reason && <p className="text-sm text-slate-400">Activated: {reason}</p>}
          <Callout tone="info">Releasing does <b>not</b> resume copying. Every configuration stays paused until you review its recipients and activate it again.</Callout>
          <Field label="Your account password">
            <Input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && password && submit()} />
          </Field>
        </div>
      ) : (
        <div className="space-y-3 text-sm text-slate-300">
          <p>This immediately stops all new copy orders for every configuration and pauses them.</p>
          <Callout tone="warn" title="It does not close anything">
            Open child orders are <b>not cancelled</b> and positions are <b>not squared off</b>. While the kill switch is on, master order modifications and cancellations are <b>not propagated</b> to child orders.
          </Callout>
          <Field label="Reason (optional)">
            <Input value={why} maxLength={200} onChange={(e) => setWhy(e.target.value)} placeholder="e.g. unexpected fills" />
          </Field>
        </div>
      )}
      <ErrorBanner error={act.error} className="mt-3" />
    </Modal>
  );

  return (
    <>
      {active ? (
        <Button variant="secondary" size={compact ? 'sm' : 'md'} onClick={() => setOpen(true)} className="border-rose-500/50 text-rose-200">
          <span className="h-2 w-2 animate-pulse rounded-full bg-rose-500" /> Kill switch ON — release…
        </Button>
      ) : (
        <Button variant="danger" size={compact ? 'sm' : 'md'} onClick={() => setOpen(true)}>
          <svg viewBox="0 0 20 20" className="h-4 w-4" fill="currentColor" aria-hidden><path d="M10 2a1 1 0 0 1 1 1v6a1 1 0 1 1-2 0V3a1 1 0 0 1 1-1Zm-4.95 2.64a1 1 0 0 1 0 1.41 6 6 0 1 0 9.9 0 1 1 0 0 1 1.41-1.41 8 8 0 1 1-12.72 0 1 1 0 0 1 1.41 0Z" /></svg>
          Kill switch
        </Button>
      )}
      
      {/* 2. Modal ko Portal ke zariye render karein taaki stacking context fix ho jaye */}
      {typeof document !== 'undefined' && open && createPortal(modalContent, document.body)}
    </>
  );
}