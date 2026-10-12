import { createContext, forwardRef, useCallback, useContext, useEffect, useId, useRef, useState, type ButtonHTMLAttributes, type InputHTMLAttributes, type ReactNode, type SelectHTMLAttributes } from 'react';
import { TASK_STATUS_LABEL } from '@ct/shared';
import type { ApiError } from '../lib/api';

export const cx = (...c: Array<string | false | null | undefined>) => c.filter(Boolean).join(' ');

// ─── Buttons ───

type Variant = 'primary' | 'secondary' | 'danger' | 'ghost' | 'warning';
const variants: Record<Variant, string> = {
  primary: 'bg-emerald-500 text-ink-950 hover:bg-emerald-400 disabled:bg-emerald-500/40',
  secondary: 'bg-ink-700 text-slate-100 hover:bg-ink-600 border border-ink-600 disabled:opacity-50',
  danger: 'bg-rose-600 text-white hover:bg-rose-500 disabled:bg-rose-600/40',
  warning: 'bg-amber-400 text-ink-950 hover:bg-amber-300 disabled:bg-amber-400/40',
  ghost: 'text-slate-300 hover:bg-ink-700 hover:text-white disabled:opacity-50',
};

export const Button = forwardRef<HTMLButtonElement, ButtonHTMLAttributes<HTMLButtonElement> & { variant?: Variant; size?: 'sm' | 'md'; loading?: boolean }>(
  ({ variant = 'secondary', size = 'md', loading, className, children, disabled, ...rest }, ref) => (
    <button
      ref={ref}
      disabled={disabled || loading}
      className={cx(
        'inline-flex items-center justify-center gap-2 rounded-lg font-medium transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-400/60 disabled:cursor-not-allowed',
        size === 'sm' ? 'h-8 px-3 text-xs' : 'h-10 px-4 text-sm',
        variants[variant],
        className,
      )}
      {...rest}
    >
      {loading && <Spinner className="h-3.5 w-3.5" />}
      {children}
    </button>
  ),
);
Button.displayName = 'Button';

export function Spinner({ className = 'h-4 w-4' }: { className?: string }) {
  return (
    <svg className={cx('animate-spin', className)} viewBox="0 0 24 24" fill="none" aria-hidden>
      <circle cx="12" cy="12" r="10" stroke="currentColor" strokeOpacity="0.25" strokeWidth="3" />
      <path d="M22 12a10 10 0 0 1-10 10" stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
    </svg>
  );
}

// ─── Layout primitives ───

export function Panel({ title, actions, children, className, bodyClass, subtitle }: { title?: ReactNode; subtitle?: ReactNode; actions?: ReactNode; children: ReactNode; className?: string; bodyClass?: string }) {
  return (
    <section className={cx('rounded-xl border border-ink-700 bg-ink-900 shadow-panel', className)}>
      {(title || actions) && (
        <header className="flex flex-wrap items-center justify-between gap-3 border-b border-ink-700 px-4 py-3">
          <div>
            {title && <h2 className="text-sm font-semibold text-slate-100">{title}</h2>}
            {subtitle && <p className="mt-0.5 text-xs text-slate-400">{subtitle}</p>}
          </div>
          {actions && <div className="flex items-center gap-2">{actions}</div>}
        </header>
      )}
      <div className={cx('p-4', bodyClass)}>{children}</div>
    </section>
  );
}

export function PageHeader({ title, subtitle, actions }: { title: ReactNode; subtitle?: ReactNode; actions?: ReactNode }) {
  return (
    <div className="mb-6 flex flex-wrap items-end justify-between gap-4">
      <div>
        <h1 className="text-xl font-semibold tracking-tight text-white">{title}</h1>
        {subtitle && <p className="mt-1 max-w-3xl text-sm text-slate-400">{subtitle}</p>}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </div>
  );
}

export function Stat({ label, value, hint, tone = 'default' }: { label: string; value: ReactNode; hint?: ReactNode; tone?: 'default' | 'good' | 'warn' | 'bad' }) {
  const toneCls = { default: 'text-white', good: 'text-emerald-400', warn: 'text-amber-300', bad: 'text-rose-400' }[tone];
  return (
    <div className="rounded-xl border border-ink-700 bg-ink-900 px-4 py-3 shadow-panel">
      <div className="text-[11px] font-medium uppercase tracking-wider text-slate-500">{label}</div>
      <div className={cx('mt-1 text-2xl font-semibold tabular-nums', toneCls)}>{value}</div>
      {hint && <div className="mt-0.5 text-xs text-slate-400">{hint}</div>}
    </div>
  );
}

export function EmptyState({ title, children, action }: { title: string; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-ink-600 px-6 py-12 text-center">
      <div className="text-sm font-medium text-slate-200">{title}</div>
      {children && <div className="mt-1 max-w-md text-sm text-slate-400">{children}</div>}
      {action && <div className="mt-4">{action}</div>}
    </div>
  );
}

export function ErrorBanner({ error, className }: { error: ApiError | { message: string; code?: string } | null | undefined; className?: string }) {
  if (!error) return null;
  return (
    <div role="alert" className={cx('rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-sm text-rose-200', className)}>
      {error.message}
      {'code' in error && error.code && <span className="ml-2 font-mono text-[11px] text-rose-300/70">{error.code}</span>}
    </div>
  );
}

export function Callout({ tone = 'info', title, children, className }: { tone?: 'info' | 'warn' | 'danger' | 'ok'; title?: ReactNode; children: ReactNode; className?: string }) {
  const t = {
    info: 'border-sky-500/30 bg-sky-500/10 text-sky-100',
    warn: 'border-amber-400/40 bg-amber-400/10 text-amber-100',
    danger: 'border-rose-500/40 bg-rose-500/10 text-rose-100',
    ok: 'border-emerald-500/30 bg-emerald-500/10 text-emerald-100',
  }[tone];
  return (
    <div className={cx('rounded-lg border px-3 py-2.5 text-sm', t, className)}>
      {title && <div className="mb-0.5 font-semibold">{title}</div>}
      <div className="opacity-90">{children}</div>
    </div>
  );
}

export function Loading({ label = 'Loading…' }: { label?: string }) {
  return (
    <div className="flex items-center gap-2 py-8 text-sm text-slate-400">
      <Spinner /> {label}
    </div>
  );
}

// ─── Badges ───

type Tone = 'slate' | 'green' | 'amber' | 'red' | 'blue' | 'violet';
const tones: Record<Tone, string> = {
  slate: 'bg-ink-700 text-slate-300 ring-ink-600',
  green: 'bg-emerald-500/10 text-emerald-300 ring-emerald-500/30',
  amber: 'bg-amber-400/10 text-amber-200 ring-amber-400/30',
  red: 'bg-rose-500/10 text-rose-300 ring-rose-500/30',
  blue: 'bg-sky-500/10 text-sky-300 ring-sky-500/30',
  violet: 'bg-violet-500/10 text-violet-300 ring-violet-500/30',
};

export function Badge({ tone = 'slate', children, className, title }: { tone?: Tone; children: ReactNode; className?: string; title?: string }) {
  return (
    <span title={title} className={cx('inline-flex items-center gap-1 whitespace-nowrap rounded-md px-1.5 py-0.5 text-[11px] font-medium ring-1 ring-inset', tones[tone], className)}>
      {children}
    </span>
  );
}

export function Dot({ tone }: { tone: Tone }) {
  const c = { slate: 'bg-slate-500', green: 'bg-emerald-400', amber: 'bg-amber-300', red: 'bg-rose-400', blue: 'bg-sky-400', violet: 'bg-violet-400' }[tone];
  return <span className={cx('inline-block h-1.5 w-1.5 rounded-full', c)} />;
}

const TASK_TONE: Record<string, Tone> = {
  RECEIVED: 'slate', VALIDATED: 'slate', QUEUED: 'blue', SUBMITTING: 'blue', ACKNOWLEDGED: 'blue', PARTIALLY_FILLED: 'violet',
  FILLED: 'green', REJECTED: 'red', CANCELLED: 'slate', EXPIRED: 'slate', FAILED: 'red', UNKNOWN: 'amber', BLOCKED: 'amber',
};

export function TaskStatusBadge({ status }: { status: string }) {
  return (
    <Badge tone={TASK_TONE[status] ?? 'slate'}>
      <Dot tone={TASK_TONE[status] ?? 'slate'} />
      {TASK_STATUS_LABEL[status] ?? status}
    </Badge>
  );
}

const CONN_TONE: Record<string, Tone> = { CONNECTED: 'green', NOT_VERIFIED: 'slate', DISCONNECTED: 'slate', EXPIRED: 'amber', ERROR: 'red' };
const CONN_LABEL: Record<string, string> = { CONNECTED: 'Connected', NOT_VERIFIED: 'Not verified', DISCONNECTED: 'Disconnected', EXPIRED: 'Session expired', ERROR: 'Error' };
export function ConnectionBadge({ status }: { status: string }) {
  return (
    <Badge tone={CONN_TONE[status] ?? 'slate'}>
      <Dot tone={CONN_TONE[status] ?? 'slate'} />
      {CONN_LABEL[status] ?? status}
    </Badge>
  );
}

export function ExecutionBadge({ mode }: { mode: 'PAPER' | 'LIVE' }) {
  return mode === 'LIVE' ? <Badge tone="red">LIVE</Badge> : <Badge tone="amber">PAPER</Badge>;
}

export function ModeBadge({ mode }: { mode: 'AUTOMATE' | 'MANUAL' }) {
  return <Badge tone={mode === 'AUTOMATE' ? 'violet' : 'blue'}>{mode === 'AUTOMATE' ? 'Automate trading' : 'Manual selection'}</Badge>;
}

export function SideBadge({ side }: { side: string }) {
  return <span className={cx('font-semibold', side === 'BUY' ? 'text-emerald-400' : 'text-rose-400')}>{side}</span>;
}

// ─── Form controls ───

export function Field({ label, hint, error, children, className }: { label: ReactNode; hint?: ReactNode; error?: string | null; children: ReactNode; className?: string }) {
  return (
    <label className={cx('block', className)}>
      <span className="mb-1 block text-xs font-medium text-slate-300">{label}</span>
      {children}
      {hint && !error && <span className="mt-1 block text-[11px] text-slate-500">{hint}</span>}
      {error && <span className="mt-1 block text-[11px] text-rose-300">{error}</span>}
    </label>
  );
}

const inputCls = 'block w-full rounded-lg border border-ink-600 bg-ink-850 px-3 py-2 text-sm text-slate-100 placeholder:text-slate-500 focus:border-emerald-500/60 focus:outline-none focus:ring-2 focus:ring-emerald-500/20 disabled:opacity-60';

export const Input = forwardRef<HTMLInputElement, InputHTMLAttributes<HTMLInputElement>>(({ className, ...rest }, ref) => <input ref={ref} className={cx(inputCls, className)} {...rest} />);
Input.displayName = 'Input';

export function Select({ className, children, ...rest }: SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <select className={cx(inputCls, 'pr-8', className)} {...rest}>
      {children}
    </select>
  );
}

export function Checkbox({ checked, onChange, label, disabled, description }: { checked: boolean; onChange: (v: boolean) => void; label: ReactNode; disabled?: boolean; description?: ReactNode }) {
  return (
    <label className={cx('flex cursor-pointer items-start gap-2.5', disabled && 'cursor-not-allowed opacity-60')}>
      <input type="checkbox" className="mt-0.5 h-4 w-4 rounded border-ink-500 bg-ink-850 text-emerald-500 focus:ring-emerald-500/30" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
      <span>
        <span className="text-sm text-slate-200">{label}</span>
        {description && <span className="block text-xs text-slate-500">{description}</span>}
      </span>
    </label>
  );
}

/** A switch that reflects SERVER state. While a request is pending it shows a spinner, never the optimistic value. */
export function ServerSwitch({ on, pending, onToggle, label, disabled }: { on: boolean; pending?: boolean; onToggle: () => void; label: string; disabled?: boolean }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={label}
      disabled={disabled || pending}
      onClick={onToggle}
      className={cx('relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors disabled:cursor-not-allowed disabled:opacity-60', on ? 'bg-emerald-500' : 'bg-ink-600')}
    >
      {pending ? (
        <Spinner className="mx-auto h-3 w-3 text-white" />
      ) : (
        <span className={cx('inline-block h-4 w-4 transform rounded-full bg-white shadow transition-transform', on ? 'translate-x-4' : 'translate-x-0.5')} />
      )}
    </button>
  );
}

// ─── Modal ───

export function Modal({ open, onClose, title, children, footer, size = 'md', danger }: { open: boolean; onClose: () => void; title: ReactNode; children: ReactNode; footer?: ReactNode; size?: 'sm' | 'md' | 'lg' | 'xl'; danger?: boolean }) {
  const id = useId();
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const prev = document.activeElement as HTMLElement | null;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    setTimeout(() => ref.current?.querySelector<HTMLElement>('input,select,textarea,button[data-autofocus]')?.focus(), 0);
    return () => {
      window.removeEventListener('keydown', onKey);
      prev?.focus?.();
    };
  }, [open, onClose]);
  if (!open) return null;
  const w = { sm: 'max-w-md', md: 'max-w-xl', lg: 'max-w-3xl', xl: 'max-w-5xl' }[size];
  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-black/70 p-4 backdrop-blur-sm sm:items-center" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div ref={ref} role="dialog" aria-modal="true" aria-labelledby={id} className={cx('w-full rounded-2xl border bg-ink-900 shadow-2xl', w, danger ? 'border-rose-500/40' : 'border-ink-600')}>
        <div className="flex items-center justify-between border-b border-ink-700 px-5 py-4">
          <h2 id={id} className="text-base font-semibold text-white">
            {title}
          </h2>
          <button onClick={onClose} className="rounded-md p-1 text-slate-400 hover:bg-ink-700 hover:text-white" aria-label="Close">
            <svg viewBox="0 0 20 20" className="h-5 w-5" fill="currentColor"><path d="M6.28 5.22a.75.75 0 0 0-1.06 1.06L8.94 10l-3.72 3.72a.75.75 0 1 0 1.06 1.06L10 11.06l3.72 3.72a.75.75 0 1 0 1.06-1.06L11.06 10l3.72-3.72a.75.75 0 0 0-1.06-1.06L10 8.94 6.28 5.22Z" /></svg>
          </button>
        </div>
        <div className="max-h-[70vh] overflow-y-auto px-5 py-4">{children}</div>
        {footer && <div className="flex flex-wrap items-center justify-end gap-2 border-t border-ink-700 px-5 py-3">{footer}</div>}
      </div>
    </div>
  );
}

// ─── Tabs ───

export function Tabs<T extends string>({ value, onChange, items }: { value: T; onChange: (v: T) => void; items: Array<{ value: T; label: ReactNode }> }) {
  return (
    <div role="tablist" className="inline-flex rounded-lg border border-ink-700 bg-ink-900 p-0.5">
      {items.map((it) => (
        <button
          key={it.value}
          role="tab"
          aria-selected={value === it.value}
          onClick={() => onChange(it.value)}
          className={cx('rounded-md px-3 py-1.5 text-xs font-medium transition-colors', value === it.value ? 'bg-ink-700 text-white' : 'text-slate-400 hover:text-slate-200')}
        >
          {it.label}
        </button>
      ))}
    </div>
  );
}

// ─── Table ───

export function Table({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div className={cx('overflow-x-auto', className)}>
      <table className="min-w-full text-left text-sm">{children}</table>
    </div>
  );
}
export const Th = ({ children, className }: { children?: ReactNode; className?: string }) => (
  <th className={cx('whitespace-nowrap border-b border-ink-700 px-3 py-2 text-[11px] font-medium uppercase tracking-wider text-slate-500', className)}>{children}</th>
);
export const Td = ({ children, className, colSpan }: { children?: ReactNode; className?: string; colSpan?: number }) => (
  <td colSpan={colSpan} className={cx('border-b border-ink-800 px-3 py-2 align-middle text-slate-200', className)}>
    {children}
  </td>
);

export function Pager({ page, pageSize, total, onPage }: { page: number; pageSize: number; total: number; onPage: (p: number) => void }) {
  const pages = Math.max(1, Math.ceil(total / pageSize));
  return (
    <div className="flex items-center justify-between pt-3 text-xs text-slate-400">
      <span>
        {total === 0 ? 'No results' : `${(page - 1) * pageSize + 1}–${Math.min(total, page * pageSize)} of ${total}`}
      </span>
      <div className="flex gap-1">
        <Button size="sm" variant="ghost" disabled={page <= 1} onClick={() => onPage(page - 1)}>
          Previous
        </Button>
        <Button size="sm" variant="ghost" disabled={page >= pages} onClick={() => onPage(page + 1)}>
          Next
        </Button>
      </div>
    </div>
  );
}

// ─── Toasts ───

interface Toast {
  id: number;
  tone: 'ok' | 'error' | 'info';
  text: string;
}
const ToastCtx = createContext<(tone: Toast['tone'], text: string) => void>(() => undefined);

export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<Toast[]>([]);
  const push = useCallback((tone: Toast['tone'], text: string) => {
    const id = Date.now() + Math.random();
    setItems((x) => [...x, { id, tone, text }]);
    setTimeout(() => setItems((x) => x.filter((t) => t.id !== id)), 4500);
  }, []);
  return (
    <ToastCtx.Provider value={push}>
      {children}
      <div className="pointer-events-none fixed bottom-4 right-4 z-[60] flex w-80 flex-col gap-2" aria-live="polite">
        {items.map((t) => (
          <div
            key={t.id}
            className={cx(
              'pointer-events-auto rounded-lg border px-3 py-2 text-sm shadow-xl',
              t.tone === 'ok' && 'border-emerald-500/40 bg-ink-850 text-emerald-200',
              t.tone === 'error' && 'border-rose-500/40 bg-ink-850 text-rose-200',
              t.tone === 'info' && 'border-ink-600 bg-ink-850 text-slate-200',
            )}
          >
            {t.text}
          </div>
        ))}
      </div>
    </ToastCtx.Provider>
  );
}
export const useToast = () => useContext(ToastCtx);
