import { useCallback, useEffect, useRef, useState } from 'react';
import { NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom';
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
  const location = useLocation();

  // Mobile drawer state. The sidebar is a fixed drawer on ≤1024px and a
  // static 220px column on desktop; the hamburger bar is hidden on desktop.
  const [open, setOpen] = useState(false);
  const [compact, setCompact] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.matchMedia('(max-width: 1024px)').matches : false,
  );
  // Desktop sidebar collapse (icon-only rail). Persisted per browser; only
  // applied on ≥1025px — the mobile drawer always shows full labels.
  const [collapsed, setCollapsed] = useState<boolean>(() => {
    if (typeof window === 'undefined') return false;
    try {
      return window.localStorage.getItem('sidebar-collapsed') === '1';
    } catch {
      return false;
    }
  });
  const toggleCollapsed = useCallback(() => {
    setCollapsed((c) => {
      const next = !c;
      try {
        window.localStorage.setItem('sidebar-collapsed', next ? '1' : '0');
      } catch {
        /* localStorage unavailable (privacy mode) — state still works */
      }
      return next;
    });
  }, []);
  const hamburgerRef = useRef<HTMLButtonElement>(null);
  const navRef = useRef<HTMLElement>(null);
  const mountedRef = useRef(false);

  // React to viewport changes (rotate phone / resize) so the drawer
  // semantics only apply while the layout is actually compact.
  useEffect(() => {
    const mq = window.matchMedia('(max-width: 1024px)');
    const onChange = (e: MediaQueryListEvent) => setCompact(e.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  const close = useCallback(() => setOpen(false), []);

  // Close the drawer when the route changes (also covers the first mount).
  useEffect(() => {
    close();
  }, [location.pathname, close]);

  // Escape closes the drawer and returns focus to the hamburger.
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        close();
        hamburgerRef.current?.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, close]);

  // Lock body scroll while the drawer is open (iOS: prevents background pan).
  useEffect(() => {
    if (!open) return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prev;
    };
  }, [open]);

  // Focus management: on open move focus into the drawer, on close return it
  // to the hamburger. Skip the initial mount so we never steal focus.
  useEffect(() => {
    if (!mountedRef.current) {
      mountedRef.current = true;
      return;
    }
    if (open) {
      const el = navRef.current?.querySelector('a');
      (el as HTMLElement | null)?.focus?.();
    } else {
      hamburgerRef.current?.focus();
    }
  }, [open]);

  const doLogout = () => {
    void logout().then(() => navigate('/login'));
  };

  return (
    <div className={`app-shell${open ? ' open' : ''}`}>
      <header className="mobile-bar">
        <button
          ref={hamburgerRef}
          type="button"
          className="hamburger"
          aria-label={open ? 'Закрыть меню' : 'Открыть меню'}
          aria-expanded={open}
          aria-controls="sidebar-nav"
          onClick={() => setOpen((o) => !o)}
        >
          {open ? '✕' : '☰'}
        </button>
        <span className="mobile-brand">⬡ HomeLab CP</span>
        <span className={`badge ${connected ? 'green' : 'gray'}`} title={connected ? 'WS: онлайн' : 'WS: офлайн'}>
          {connected ? 'WS: онл' : 'WS: офл'}
        </span>
      </header>

      {open && <div className="sidebar-backdrop" aria-hidden onClick={close} />}

      <aside
        id="sidebar-nav"
        ref={navRef}
        className={`sidebar${collapsed ? ' collapsed' : ''}`}
        aria-label="Навигация"
        role={compact && open ? 'dialog' : undefined}
        aria-modal={compact && open ? 'true' : undefined}
        aria-hidden={compact && !open ? 'true' : undefined}
      >
        <div className="brand">
          <span className="logo">⬡</span> <span className="brand-text">HomeLab CP</span>
        </div>
        <nav>
          {NAV.map((item) => (
            <NavLink
              key={item.to}
              to={item.to}
              className={({ isActive }: { isActive: boolean }) => (isActive ? 'active' : '')}
              title={collapsed ? item.label : undefined}
            >
              <span className="nav-icon">{item.icon}</span>
              <span className="nav-label">{item.label}</span>
            </NavLink>
          ))}
        </nav>
        <div className="sidebar-collapse-wrap">
          <button
            type="button"
            className="sidebar-collapse"
            onClick={toggleCollapsed}
            aria-expanded={!collapsed}
            aria-controls="sidebar-nav"
            title={collapsed ? 'Показать подписи меню' : 'Скрыть подписи, оставить иконки'}
          >
            <span className="nav-icon">{collapsed ? '▸' : '◂'}</span>
            <span className="nav-label">{collapsed ? 'Развернуть' : 'Свернуть'}</span>
          </button>
        </div>
        <div className="sidebar-foot">
          <div>
            {user?.username} · {user?.role === 'admin' ? 'админ' : user?.role === 'operator' ? 'оператор' : 'наблюдатель'}
          </div>
          <div style={{ display: 'flex', gap: 8, marginTop: 8, alignItems: 'center' }}>
            <span className={`badge ${connected ? 'green' : 'gray'}`}>{connected ? 'WS: онл' : 'WS: офл'}</span>
            <button
              className="btn ghost small"
              onClick={() => {
                close();
                doLogout();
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
