import { NavLink, Outlet, useNavigate } from 'react-router-dom';
import { useAuth } from '../auth/store';
import { useEvents } from '../ws/useEvents';

const NAV = [
  { to: '/', label: 'Дашборд', icon: '◈' },
  { to: '/devices', label: 'Устройства', icon: '▤' },
  { to: '/topology', label: 'Топология', icon: '✱' },
  { to: '/docker', label: 'Docker', icon: '⬢' },
  { to: '/monitoring', label: 'Мониторинг', icon: '◔' },
  { to: '/storage', label: 'Хранилище', icon: '▥' },
  { to: '/alerts', label: 'Оповещения', icon: '⚠' },
  { to: '/automation', label: 'Автоматизация', icon: '⟳' },
  { to: '/users', label: 'Пользователи', icon: '👤' },
  { to: '/system', label: 'Система', icon: '⚙' },
];

export function Layout() {
  const { user, logout } = useAuth();
  const { connected } = useEvents();
  const navigate = useNavigate();

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <div className="brand">
          <span className="logo">⬡</span> HomeLab CP
        </div>
        <nav>
          {NAV.map((item) => (
            <NavLink key={item.to} to={item.to} className={({ isActive }: { isActive: boolean }) => (isActive ? 'active' : '')}>
              <span style={{ marginRight: 8 }}>{item.icon}</span>
              {item.label}
            </NavLink>
          ))}
        </nav>
        <div className="sidebar-foot">
          <div>
            {user?.username} · {user?.role === 'admin' ? 'админ' : user?.role === 'operator' ? 'оператор' : 'наблюдатель'}
          </div>
          <div style={{ display: 'flex', gap: 8, marginTop: 8, alignItems: 'center' }}>
            <span className={`badge ${connected ? 'green' : 'gray'}`}>{connected ? 'WS: онл' : 'WS: офл'}</span>
            <button
              className="btn ghost small"
              onClick={() => {
                void logout().then(() => navigate('/login'));
              }}
            >
              Выйти
            </button>
          </div>
        </div>
      </aside>
      <main className="main">
        <Outlet />
      </main>
    </div>
  );
}
