import { useState } from 'react';
import { api } from '../api/client';
import { ErrorState } from '../components/ErrorState';
import { Modal } from '../components/Modal';
import { Spinner } from '../components/Spinner';
import { useToast } from '../components/Toast';
import { useAsync } from '../lib/useAsync';
import { date } from '../lib/format';
import type { Role, User } from '../api/types';

export function UsersPage() {
  const toast = useToast();
  const { data, error: errData, run } = useAsync(() => api.users(), []);
  const { data: audit, error: errAudit, run: reloadAudit } = useAsync(() => api.audit(100), []);
  const [showForm, setShowForm] = useState(false);

  async function remove(u: User) {
    try {
      await api.deleteUser(u.id);
      toast.ok(`Пользователь «${u.username}» удалён`);
      await run().catch(() => {});
      await reloadAudit().catch(() => {});
    } catch (err) {
      toast.err(err instanceof Error ? err.message : 'Ошибка');
    }
  }

  async function savePatch(u: User, patch: { role?: Role; isActive?: boolean }) {
    try {
      await api.updateUser(u.id, patch);
      toast.ok('Изменения сохранены');
      await run().catch(() => {});
      await reloadAudit().catch(() => {});
    } catch (err) {
      toast.err(err instanceof Error ? err.message : 'Ошибка');
    }
  }

  return (
    <div>
      <h1>Пользователи</h1>

      <div className="btn-row" style={{ marginBottom: 16 }}>
        <button onClick={() => setShowForm(true)}>Добавить пользователя</button>
      </div>

      <div className="card">
        <div className="card-title">Учётные записи</div>
        {errData !== null && data === null ? (
          <ErrorState error={errData} onRetry={() => void run().catch(() => {})} />
        ) : data === null ? (
          <Spinner />
        ) : data.users.length === 0 ? (
          <div className="muted small">Пользователей нет</div>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Имя</th>
                <th>Email</th>
                <th>Роль</th>
                <th>Активен</th>
                <th>Последний вход</th>
                <th>Создан</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {data.users.map((u) => (
                <tr key={u.id}>
                  <td>{u.username}</td>
                  <td className="small muted">{u.email || '—'}</td>
                  <td>
                    <select
                      value={u.role}
                      onChange={(e) => void savePatch(u, { role: e.target.value as Role })}
                      style={{ width: '100%', maxWidth: 120 }}
                    >
                      <option value="admin">admin</option>
                      <option value="operator">operator</option>
                      <option value="viewer">viewer</option>
                    </select>
                  </td>
                  <td>
                    <button
                      className={`btn ${u.isActive ? 'ghost' : 'danger'} small`}
                      onClick={() => void savePatch(u, { isActive: !u.isActive })}
                    >
                      {u.isActive ? 'Вкл' : 'Выкл'}
                    </button>
                  </td>
                  <td className="small muted">{date(u.lastLoginAt)}</td>
                  <td className="small muted">{date(u.createdAt)}</td>
                  <td className="nowrap">
                    <button className="btn danger small" onClick={() => void remove(u)}>Удалить</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      <div className="card" style={{ marginTop: 16 }}>
        <div className="card-title">
          <span>Журнал аудита</span>
          <button className="btn ghost small" onClick={() => void reloadAudit().catch(() => {})}>Обновить</button>
        </div>
        {errAudit !== null && audit === null ? (
          <ErrorState error={errAudit} onRetry={() => void reloadAudit().catch(() => {})} />
        ) : audit === null ? (
          <Spinner />
        ) : audit.entries.length === 0 ? (
          <div className="muted small">Действий пока не было</div>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Время</th>
                <th>Пользователь</th>
                <th>Действие</th>
                <th>Ресурс</th>
                <th>IP</th>
                <th>Детали</th>
              </tr>
            </thead>
            <tbody>
              {audit.entries.map((e) => (
                <tr key={e.id}>
                  <td className="small muted nowrap">{date(e.createdAt)}</td>
                  <td className="small">{e.username || '—'}</td>
                  <td className="mono small">{e.action}</td>
                  <td className="small">{e.resourceType}{e.resourceId ? ` #${e.resourceId}` : ''}</td>
                  <td className="mono small">{e.ip}</td>
                  <td className="small muted">{e.details ? JSON.stringify(e.details).slice(0, 60) : '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      {showForm && (
        <UserFormModal
          onClose={() => setShowForm(false)}
          onSaved={() => {
            setShowForm(false);
            void run().catch(() => {});
            void reloadAudit().catch(() => {});
          }}
        />
      )}
    </div>
  );
}

function UserFormModal({ onClose, onSaved }: { onClose: () => void; onSaved: () => void }) {
  const toast = useToast();
  const [username, setUsername] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [role, setRole] = useState<Role>('viewer');
  const [busy, setBusy] = useState(false);

  async function save() {
    setBusy(true);
    try {
      await api.createUser({ username, email: email || undefined, password, role });
      toast.ok('Пользователь создан');
      onSaved();
    } catch (err) {
      toast.err(err instanceof Error ? err.message : 'Ошибка');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      title="Добавить пользователя"
      onClose={onClose}
      footer={
        <>
          <button className="btn ghost" onClick={onClose}>Отмена</button>
          <button disabled={busy || !username || !password} onClick={() => void save()}>Сохранить</button>
        </>
      }
    >
      <label>Имя пользователя * (3–64 символа, латиница)</label>
      <input value={username} onChange={(e) => setUsername(e.target.value)} placeholder="operator1" />
      <label>Email</label>
      <input value={email} onChange={(e) => setEmail(e.target.value)} placeholder="user@example.com" />
      <label>Пароль * (мин. 8 символов)</label>
      <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} />
      <label>Роль</label>
      <select value={role} onChange={(e) => setRole(e.target.value as Role)}>
        <option value="viewer">viewer — только чтение</option>
        <option value="operator">operator — управление</option>
        <option value="admin">admin — всё</option>
      </select>
    </Modal>
  );
}
