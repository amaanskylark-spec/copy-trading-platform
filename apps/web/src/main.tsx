import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom';
import './index.css';
import { AuthProvider, useAuth } from './lib/auth';
import { RealtimeProvider } from './lib/realtime';
import { Layout } from './components/Layout';
import { Loading, ToastProvider } from './components/ui';
import { LoginPage } from './pages/Login';
import { DashboardPage } from './pages/Dashboard';
import { ConfigurationsPage } from './pages/Configurations';
import { ConfigurationDetailPage } from './pages/ConfigurationDetail';
import { GroupsPage } from './pages/Groups';
import { GroupDetailPage } from './pages/GroupDetail';
import { AccountsPage } from './pages/Accounts';
import { ActivityPage } from './pages/Activity';
import { RiskPage } from './pages/Risk';
import { AlertsPage } from './pages/Alerts';
import { SimulatorPage } from './pages/Simulator';
import { SettingsPage } from './pages/Settings';
import { MarketLiveProvider } from './lib/market';
import { PnlLiveBridge } from './components/pnl/PaperPnlPanel';
import { MarketOverviewPage } from './pages/market/MarketOverview';
import { IndexDetailPage, IndicesPage } from './pages/market/Indices';
import { StocksPage } from './pages/market/Stocks';
import { StockDetailPage } from './pages/market/StockDetail';
import { MoversPage } from './pages/market/Movers';
import { HeatmapPage } from './pages/market/Heatmap';
import { SectorsPage } from './pages/market/Sectors';
import { WatchlistsPage } from './pages/market/Watchlists';
import { MarketNewsPage } from './pages/market/MarketNews';
import { MarketAlertsPage } from './pages/market/MarketAlerts';

function Root() {
  const { user, ready } = useAuth();
  if (!ready) return <div className="p-8"><Loading label="Restoring session…" /></div>;
  if (!user) return <LoginPage />;
  return (
    <RealtimeProvider enabled={!!user}>
      <MarketLiveProvider>
        <PnlLiveBridge />
      <Routes>
        <Route element={<Layout />}>
          <Route index element={<DashboardPage />} />
          <Route path="configurations" element={<ConfigurationsPage />} />
          <Route path="configurations/:id" element={<ConfigurationDetailPage />} />
          <Route path="groups" element={<GroupsPage />} />
          <Route path="groups/:id" element={<GroupDetailPage />} />
          <Route path="accounts" element={<AccountsPage />} />
          <Route path="activity" element={<ActivityPage />} />
          <Route path="orders" element={<ActivityPage key="orders" initialTab="orders" />} />
          <Route path="positions" element={<ActivityPage key="positions" initialTab="positions" />} />
          <Route path="settings" element={<SettingsPage />} />
          <Route path="market" element={<MarketOverviewPage />} />
          <Route path="market/indices" element={<IndicesPage />} />
          <Route path="market/indices/:symbol" element={<IndexDetailPage />} />
          <Route path="market/stocks" element={<StocksPage />} />
          <Route path="market/stocks/:symbol" element={<StockDetailPage />} />
          <Route path="market/movers" element={<MoversPage />} />
          <Route path="market/heatmap" element={<HeatmapPage />} />
          <Route path="market/sectors" element={<SectorsPage />} />
          <Route path="market/watchlists" element={<WatchlistsPage />} />
          <Route path="market/news" element={<MarketNewsPage />} />
          <Route path="market/alerts" element={<MarketAlertsPage />} />
          <Route path="risk" element={<RiskPage />} />
          <Route path="alerts" element={<AlertsPage />} />
          <Route path="simulator" element={<SimulatorPage />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Route>
      </Routes>
      </MarketLiveProvider>
    </RealtimeProvider>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <BrowserRouter>
      <AuthProvider>
        <ToastProvider>
          <Root />
        </ToastProvider>
      </AuthProvider>
    </BrowserRouter>
  </StrictMode>,
);
