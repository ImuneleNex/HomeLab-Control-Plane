import { Navigate, Route, Routes } from 'react-router-dom';
import { useAuth } from './auth/store';
import { Layout } from './components/Layout';
import { LoginPage } from './pages/LoginPage';
import { DashboardPage } from './pages/DashboardPage';
import { DevicesPage } from './pages/DevicesPage';
import { TopologyPage } from './pages/TopologyPage';
import { DockerPage } from './pages/DockerPage';
import { MonitoringPage } from './pages/MonitoringPage';
import { StoragePage } from './pages/StoragePage';
import { AlertsPage } from './pages/AlertsPage';
import { AutomationPage } from './pages/AutomationPage';
import { UsersPage } from './pages/UsersPage';
import { SystemPage } from './pages/SystemPage';
import { Spinner } from './components/Spinner';

function Protected() {
  const { user, loading } = useAuth();
  if (loading) {
    return (
      <div className="center">
        <Spinner label="Проверка сессии…" />
      </div>
    );
  }
  if (!user) {
    return <Navigate to="/login" replace />;
  }
  return <Layout />;
}

function GuestOnly({ children }: { children: React.ReactNode }) {
  const { user, loading } = useAuth();
  if (loading) return null;
  if (user) return <Navigate to="/" replace />;
  return <>{children}</>;
}

export default function App() {
  return (
    <Routes>
      <Route path="/login" element={<GuestOnly><LoginPage /></GuestOnly>} />
      <Route element={<Protected />}>
        <Route path="/" element={<DashboardPage />} />
        <Route path="/devices" element={<DevicesPage />} />
        <Route path="/topology" element={<TopologyPage />} />
        <Route path="/docker" element={<DockerPage />} />
        <Route path="/monitoring" element={<MonitoringPage />} />
        <Route path="/storage" element={<StoragePage />} />
        <Route path="/alerts" element={<AlertsPage />} />
        <Route path="/automation" element={<AutomationPage />} />
        <Route path="/users" element={<UsersPage />} />
        <Route path="/system" element={<SystemPage />} />
      </Route>
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  );
}
