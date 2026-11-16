import { Link } from 'react-router-dom';
import { PageHeader, Panel } from '../components/ui';
import { MarketDataSettingsPanel } from './market/MarketDataSettings';

export function SettingsPage() {
  return (
    <>
      <PageHeader title="Settings" subtitle="Platform-level preferences. Trading controls live on their own pages so nothing here can change execution by accident." />
      <div className="space-y-4">
        <MarketDataSettingsPanel />
        <Panel title="Trading settings" subtitle="Managed on their dedicated pages">
          <ul className="grid gap-2 text-sm sm:grid-cols-2">
            <li>
              <Link to="/accounts" className="text-sky-300 hover:underline">Accounts</Link> — broker connections, sessions, display names
            </li>
            <li>
              <Link to="/configurations" className="text-sky-300 hover:underline">Copy Trading</Link> — trading mode, paper/live, child selection
            </li>
            <li>
              <Link to="/groups" className="text-sky-300 hover:underline">Groups</Link> — child-account groups and multipliers
            </li>
            <li>
              <Link to="/risk" className="text-sky-300 hover:underline">Risk Management</Link> — limits and the kill switch
            </li>
          </ul>
        </Panel>
      </div>
    </>
  );
}
