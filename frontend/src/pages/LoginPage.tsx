import { useEffect, useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '../auth/store';
import { api } from '../api/client';
import { useToast } from '../components/Toast';

export function LoginPage() {
  const { login, register } = useAuth();
  const navigate = useNavigate();
  const toast = useToast();
  const [mode, setMode] = useState<'login' | 'register'>('login');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [email, setEmail] = useState('');
  const [busy, setBusy] = useState(false);
  const [allowRegister, setAllowRegister] = useState(false);

  // Fetch capabilities once on mount.
  useEffect(() => {
    let alive = true;
    void api
      .capabilities()
      .then((c) => {
        if (alive) setAllowRegister(c.registration);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      if (mode === 'login') {
        await login(username, password);
        toast.ok('Вход выполнен');
      } else {
        await register(username, password, email);
        toast.ok('Аккаунт создан');
      }
      navigate('/');
    } catch (err) {
      toast.err(err instanceof Error ? err.message : 'Ошибка');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="login-wrap">
      <form className="card login-card" onSubmit={submit}>
        <h2 style={{ marginTop: 0 }}>HomeLab Control Plane</h2>
        <div className="muted small" style={{ marginBottom: 16 }}>
          Мониторинг, сеть, Docker и автоматизация
        </div>
        <label>Пользователь</label>
        <input value={username} onChange={(e) => setUsername(e.target.value)} autoFocus required minLength={3} />
        <label>Пароль</label>
        <input
          type="password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          required
          minLength={8}
        />
        {mode === 'register' && (
          <>
            <label>Email (необязательно)</label>
            <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} />
          </>
        )}
        <div className="btn-row" style={{ marginTop: 16 }}>
          <button type="submit" disabled={busy}>
            {busy ? '…' : mode === 'login' ? 'Войти' : 'Создать и войти'}
          </button>
        </div>
        {mode === 'login' ? (
          allowRegister ? (
            <div className="small" style={{ marginTop: 12 }}>
              Нет аккаунта?{' '}
              <a
                href="#"
                onClick={(e) => {
                  e.preventDefault();
                  setMode('register');
                }}
              >
                Зарегистрироваться
              </a>
            </div>
          ) : null
        ) : (
          <div className="small" style={{ marginTop: 12 }}>
            Уже есть аккаунт?{' '}
            <a
              href="#"
              onClick={(e) => {
                e.preventDefault();
                setMode('login');
              }}
            >
              Войти
            </a>
          </div>
        )}
      </form>
    </div>
  );
}
