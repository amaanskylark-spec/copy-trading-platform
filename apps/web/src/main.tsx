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

function Root() {
  const { user, ready } = useAuth();
  if (!ready) return <div className="p-8"><Loading label="Restoring session…" /></div>;
  if (!user) return <LoginPage />;
  return (
    <RealtimeProvider enabled={!!user}>
      <Routes>
        <Route element={<Layout />}>
          <Route index element={<DashboardPage />} />
          <Route path="configurations" element={<ConfigurationsPage />} />
          <Route path="configurations/:id" element={<ConfigurationDetailPage />} />
          <Route path="groups" element={<GroupsPage />} />
          <Route path="groups/:id" element={<GroupDetailPage />} />
          <Route path="accounts" element={<AccountsPage />} />
          <Route path="activity" element={<ActivityPage />} />
          <Route path="risk" element={<RiskPage />} />
          <Route path="alerts" element={<AlertsPage />} />
          <Route path="simulator" element={<SimulatorPage />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Route>
      </Routes>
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
