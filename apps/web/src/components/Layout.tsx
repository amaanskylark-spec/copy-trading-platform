import { useState, type ReactNode } from 'react';
import { NavLink, Outlet, useLocation } from 'react-router-dom';
import axios from 'axios';
import { api } from '../lib/api';
import { useAuth } from '../lib/auth';
import { useResource } from '../lib/hooks';
import { useRealtime } from '../lib/realtime';
import type { Alert, Configuration } from '../lib/types';
import { fmtAgo } from '../lib/format';
import { KillSwitchButton } from './KillSwitch';
import { cx, Dot } from './ui';

const NAV: Array<{ to: string; label: string; icon: ReactNode }> = [
  { to: '/', label: 'Dashboard', icon: <path d="M3 10.5 10 4l7 6.5V17a1 1 0 0 1-1 1h-4v-5H8v5H4a1 1 0 0 1-1-1v-6.5Z" /> },
  { to: '/configurations', label: 'Copy configurations', icon: <path d="M4 5h12M4 10h12M4 15h7" strokeWidth="1.8" stroke="currentColor" fill="none" strokeLinecap="round" /> },
  { to: '/groups', label: 'Groups', icon: <path d="M7 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6Zm6.5 1a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5ZM1.5 17c0-3 2.5-5.5 5.5-5.5s5.5 2.5 5.5 5.5h-11Zm12 0h5c0-2.4-1.9-4.5-4.5-4.5-.8 0-1.6.2-2.2.6 1 1.1 1.7 2.4 1.7 3.9Z" /> },
  { to: '/accounts', label: 'Accounts', icon: <path d="M3 5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5Zm4 2v2h6V7H7Zm0 4v2h4v-2H7Z" /> },
  { to: '/activity', label: 'Orders & copy log', icon: <path d="M3 4h14v2H3V4Zm0 5h14v2H3V9Zm0 5h9v2H3v-2Z" /> },
  { to: '/risk', label: 'Risk controls', icon: <path d="M10 2 3 5v5c0 4.2 3 7.3 7 8 4-.7 7-3.8 7-8V5l-7-3Z" /> },
  { to: '/alerts', label: 'Alerts & audit', icon: <path d="M10 2a5 5 0 0 0-5 5v3l-2 3h14l-2-3V7a5 5 0 0 0-5-5Zm-2 14a2 2 0 1 0 4 0H8Z" /> },
  { to: '/simulator', label: 'Paper simulator', icon: <path d="M7 3h6v2l-1 1v3l4 7a1 1 0 0 1-.9 1.5H4.9A1 1 0 0 1 4 16l4-7V6L7 5V3Z" /> },
];

function useSystemStatus() {
  const controls = useResource(() => api.get<{ killSwitchActive: boolean; killSwitchReason: string | null }>('/trading/controls'), [], { topics: ['kill_switch'] });
  const configs = useResource(() => api.get<Configuration[]>('/copy-configurations'), [], { topics: ['configuration.updated', 'kill_switch'] });
  const alerts = useResource(() => api.get<Alert[]>('/alerts', { open: true }), [], { topics: ['alert'] });
  const ready = useResource(
    async () => {
      const r = await axios.get('/api/v1/readiness', { validateStatus: () => true });
      return r.data as { status: string; database: boolean; worker: { healthy: boolean; lastSeen: string | null } };
    },
    [],
    { intervalMs: 10_000 },
  );
  return { controls, configs, alerts, ready };
}

export function Layout() {
  const { user, logout } = useAuth();
  const { connected } = useRealtime();
  const { controls, configs, alerts, ready } = useSystemStatus();
  const [navOpen, setNavOpen] = useState(false);
  const loc = useLocation();

  const active = (configs.data ?? []).filter((c) => c.enabled);
  const liveActive = active.filter((c) => c.executionMode === 'LIVE');
  const kill = controls.data?.killSwitchActive ?? false;
  const workerOk = ready.data?.worker?.healthy ?? false;
  const criticalOpen = (alerts.data ?? []).filter((a) => a.severity === 'CRITICAL').length;

  return (
    <div className="flex min-h-full">
      {/* Sidebar */}
      <aside className={cx('fixed inset-y-0 left-0 z-40 w-60 transform border-r border-ink-700 bg-ink-900 transition-transform lg:static lg:translate-x-0', navOpen ? 'translate-x-0' : '-translate-x-full')}>
        <div className="flex h-14 items-center gap-2 border-b border-ink-700 px-4">
          <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-emerald-500">
            <svg viewBox="0 0 32 32" className="h-5 w-5"><path d="M7 21l6-7 4 4 7-8" stroke="#07090d" strokeWidth="3.2" fill="none" strokeLinecap="round" strokeLinejoin="round" /></svg>
          </div>
          <div>
            <div className="text-sm font-semibold text-white">Copy Desk</div>
            <div className="text-[10px] uppercase tracking-wider text-slate-500">Personal copy trading</div>
          </div>
        </div>
        <nav className="space-y-0.5 p-2">
          {NAV.map((n) => (
            <NavLink
              key={n.to}
              to={n.to}
              end={n.to === '/'}
              onClick={() => setNavOpen(false)}
              className={({ isActive }) => cx('flex items-center gap-2.5 rounded-lg px-3 py-2 text-sm transition-colors', isActive ? 'bg-ink-700 text-white' : 'text-slate-400 hover:bg-ink-800 hover:text-slate-200')}
            >
              <svg viewBox="0 0 20 20" className="h-4 w-4 shrink-0" fill="currentColor" aria-hidden>
                {n.icon}
              </svg>
              <span className="flex-1">{n.label}</span>
              {n.to === '/alerts' && criticalOpen > 0 && <span className="rounded bg-rose-600 px-1.5 text-[10px] font-semibold text-white">{criticalOpen}</span>}
            </NavLink>
          ))}
        </nav>
        <div className="absolute inset-x-0 bottom-0 border-t border-ink-700 p-3 text-xs">
          <div className="truncate text-slate-300">{user?.displayName ?? user?.email}</div>
          <div className="truncate text-slate-500">{user?.email}</div>
          <button onClick={() => void logout()} className="mt-2 text-slate-400 hover:text-white">
            Sign out
          </button>
        </div>
      </aside>
      {navOpen && <div className="fixed inset-0 z-30 bg-black/60 lg:hidden" onClick={() => setNavOpen(false)} />}

      <div className="flex min-w-0 flex-1 flex-col">
        {/* Server-confirmed status bar */}
        <header className="sticky top-0 z-20 flex h-14 items-center gap-3 border-b border-ink-700 bg-ink-950/90 px-4 backdrop-blur">
          <button className="rounded-md p-1.5 text-slate-300 hover:bg-ink-800 lg:hidden" onClick={() => setNavOpen(true)} aria-label="Open navigation">
            <svg viewBox="0 0 20 20" className="h-5 w-5" fill="currentColor"><path d="M3 5h14v2H3V5Zm0 4h14v2H3V9Zm0 4h14v2H3v-2Z" /></svg>
          </button>
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-4 gap-y-1 text-xs">
            <span className="flex items-center gap-1.5" title={ready.data?.worker?.lastSeen ? `Last heartbeat ${fmtAgo(ready.data.worker.lastSeen)}` : 'No heartbeat'}>
              <Dot tone={workerOk ? 'green' : 'red'} />
              <span className={workerOk ? 'text-slate-300' : 'text-rose-300'}>{workerOk ? 'Worker running' : 'Worker offline'}</span>
            </span>
            <span className="hidden items-center gap-1.5 sm:flex" title="Live dashboard updates. Trading does not depend on this.">
              <Dot tone={connected ? 'green' : 'slate'} />
              <span className="text-slate-400">{connected ? 'Live updates' : 'Updates paused'}</span>
            </span>
            <span className="flex items-center gap-1.5">
              {kill ? (
                <span className="font-semibold text-rose-300">KILL SWITCH ACTIVE</span>
              ) : active.length === 0 ? (
                <span className="text-slate-400">Copying paused (no active configuration)</span>
              ) : (
                <span className="text-slate-300">
                  {active.length} active configuration{active.length > 1 ? 's' : ''}{' '}
                  {liveActive.length > 0 ? <b className="text-rose-300">· {liveActive.length} LIVE</b> : <span className="text-amber-300">· paper only</span>}
                </span>
              )}
            </span>
          </div>
          <KillSwitchButton compact active={kill} reason={controls.data?.killSwitchReason} onChanged={() => { void controls.refresh(); void configs.refresh(); }} />
        </header>
        {liveActive.length > 0 && !kill && (
          <div className="border-b border-rose-500/40 bg-rose-600/15 px-4 py-1.5 text-center text-xs font-medium text-rose-200">
            LIVE trading is enabled on the server for: {liveActive.map((c) => c.name).join(', ')}. Real orders will be placed in child accounts.
          </div>
        )}
        <main key={loc.pathname} className="mx-auto w-full max-w-[1400px] flex-1 px-4 py-6 lg:px-8">
          <Outlet />
        </main>
      </div>
    </div>
  );
}
