import { useState } from 'react';
import { api } from '../api/client';
import { ErrorState } from '../components/ErrorState';
import { Modal } from '../components/Modal';
import { Spinner } from '../components/Spinner';
import { useToast } from '../components/Toast';
import { useAsync } from '../lib/useAsync';
import { fromNow, severityClass } from '../lib/format';
import type { Severity } from '../api/types';

export function AlertsPage() {
  const toast = useToast();
  const { data: rules, error: errRules, run: reloadRules } = useAsync(() => api.alertRules(), []);
  const { data: channels, error: errChannels, run: reloadChannels } = useAsync(() => api.channels(), []);
  const { data: alerts, error: errAlerts, run: reloadAlerts } = useAsync(() => api.alerts({ limit: 200 }), []);
  const { data: deliveries, error: errDeliveries, run: reloadDeliveries } = useAsync(() => api.notifications(), []);
  const [showRule, setShowRule] = useState(false);
  const [showChannel, setShowChannel] = useState(false);

  async function deleteRule(id: number) {
    try {
      await api.deleteAlertRule(id);
      toast.ok('Правило удалено');
      await reloadRules().catch(() => {});
    } catch (err) {
      toast.err(err instanceof Error ? err.message : 'Ошибка');
    }
  }

  async function deleteChannel(id: number) {
    try {
      await api.deleteChannel(id);
      toast.ok('Канал удалён');
      await reloadChannels().catch(() => {});
    } catch (err) {
      toast.err(err instanceof Error ? err.message : 'Ошибка');
    }
  }

  async function testChannel(id: number) {
    try {
      const res = await api.testChannel(id);
      toast.ok(`Тестовое сообщение: ${JSON.stringify(res).slice(0, 80)}`);
    } catch (err) {
      toast.err(err instanceof Error ? err.message : 'Ошибка');
    }
  }

  return (
    <div>
      <h1>Оповещения</h1>

      <div className="btn-row" style={{ marginBottom: 16 }}>
        <button onClick={() => setShowRule(true)}>Новое правило</button>
        <button className="btn ghost" onClick={() => setShowChannel(true)}>Канал уведомлений</button>
      </div>

      <div className="card">
        <div className="card-title">
          <span>Текущие оповещения</span>
          <button className="btn ghost small" onClick={() => void reloadAlerts().catch(() => {})}>Обновить</button>
        </div>
        {errAlerts !== null && alerts === null ? (
          <ErrorState error={errAlerts} onRetry={() => void reloadAlerts().catch(() => {})} />
        ) : alerts === null ? (
          <Spinner />
        ) : alerts.alerts.length === 0 ? (
          <div className="muted small">Нет оповещений</div>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Severity</th>
                <th>Статус</th>
                <th>Сообщение</th>
                <th>Когда</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {alerts.alerts.map((a) => (
                <tr key={a.id}>
                  <td><span className={`badge ${severityClass(a.severity)}`}>{a.severity}</span></td>
                  <td>
                    <span className={`badge ${a.status === 'resolved' ? 'green' : a.status === 'acknowledged' ? 'yellow' : 'red'}`}>
                      {a.status === 'resolved' ? 'решено' : a.status === 'acknowledged' ? 'подтверждено' : 'открыто'}
                    </span>
                  </td>
                  <td className="small">{a.message}</td>
                  <td className="small muted nowrap">{fromNow(a.createdAt)}</td>
                  <td className="nowrap">
                    {a.status === 'open' && (
                      <button className="btn ghost small" onClick={() => void api.acknowledgeAlert(a.id).then(() => reloadAlerts()).catch((err) => toast.err(err.message))}>
                        Подтвердить
                      </button>
                    )}
                    {a.status !== 'resolved' && (
                      <button className="btn ghost small" onClick={() => void api.resolveAlert(a.id).then(() => reloadAlerts()).catch((err) => toast.err(err.message))}>
                        Решить
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      <div className="card" style={{ marginTop: 16 }}>
        <div className="card-title">
          <span>Доставка уведомлений</span>
          <button className="btn ghost small" onClick={() => void reloadDeliveries().catch(() => {})}>Обновить</button>
        </div>
        {errDeliveries !== null && deliveries === null ? (
          <ErrorState error={errDeliveries} onRetry={() => void reloadDeliveries().catch(() => {})} />
        ) : deliveries === null ? (
          <Spinner />
        ) : deliveries.notifications.length === 0 ? (
          <div className="muted small">Доставок ещё не было (лог появляется при отправке по каналам).</div>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Канал</th>
                <th>Статус</th>
                <th>Алерт</th>
                <th>Ошибка</th>
                <th>Когда</th>
              </tr>
            </thead>
            <tbody>
              {deliveries.notifications.map((d) => (
                <tr key={d.id}>
                  <td>{d.channelName} <span className="muted small">({d.channelType})</span></td>
                  <td>
                    <span className={`badge ${d.status === 'sent' ? 'green' : 'red'}`}>
                      {d.status === 'sent' ? 'отправлено' : 'ошибка'}
                    </span>
                  </td>
                  <td className="small">{d.alertMessage || `#${d.alertId}`}</td>
                  <td className="small muted">{d.status === 'failed' ? d.error.slice(0, 80) : ''}</td>
                  <td className="small muted nowrap">{d.sentAt ? fromNow(d.sentAt) : '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      <div className="grid cols-2" style={{ marginTop: 16 }}>
        <div className="card">
          <div className="card-title">Правила</div>
          {errRules !== null && rules === null ? (
            <ErrorState error={errRules} onRetry={() => void reloadRules().catch(() => {})} />
          ) : rules === null ? (
            <Spinner />
          ) : rules.rules.length === 0 ? (
            <div className="muted small">{'Правил нет. Создайте правило, например: CPU > 90%'}</div>
          ) : (
            <table>
              <thead>
                <tr>
                  <th>Имя</th>
                  <th>Severity</th>
                  <th>Вкл</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {rules.rules.map((r) => (
                  <tr key={r.id}>
                    <td>{r.name}</td>
                    <td><span className={`badge ${severityClass(r.severity)}`}>{r.severity}</span></td>
                    <td>{r.enabled ? 'да' : 'нет'}</td>
                    <td className="nowrap">
                      <button className="btn danger small" onClick={() => void deleteRule(r.id)}>Удалить</button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>

        <div className="card">
          <div className="card-title">Каналы</div>
          {errChannels !== null && channels === null ? (
            <ErrorState error={errChannels} onRetry={() => void reloadChannels().catch(() => {})} />
          ) : channels === null ? (
            <Spinner />
          ) : channels.channels.length === 0 ? (
            <div className="muted small">Каналов нет. Добавьте Telegram или webhook.</div>
          ) : (
            <table>
              <thead>
                <tr>
                  <th>Имя</th>
                  <th>Тип</th>
                  <th>Вкл</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {channels.channels.map((c) => (
                  <tr key={c.id}>
                    <td>{c.name}</td>
                    <td>{c.type}</td>
                    <td>{c.enabled ? 'да' : 'нет'}</td>
                    <td className="nowrap">
                      <button className="btn ghost small" onClick={() => void testChannel(c.id)}>Тест</button>
                      <button className="btn danger small" onClick={() => void deleteChannel(c.id)}>Удалить</button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>

      {showRule && (
        <RuleFormModal
          onClose={() => setShowRule(false)}
          onSaved={() => {
            setShowRule(false);
            void reloadRules().catch(() => {});
          }}
        />
      )}
      {showChannel && (
        <ChannelFormModal
          onClose={() => setShowChannel(false)}
          onSaved={() => {
            setShowChannel(false);
            void reloadChannels().catch(() => {});
          }}
        />
      )}
    </div>
  );
}

function RuleFormModal({ onClose, onSaved }: { onClose: () => void; onSaved: () => void }) {
  const toast = useToast();
  const { data: hosts } = useAsync(() => api.monitoringHosts(), []);
  const [name, setName] = useState('');
  const [severity, setSeverity] = useState<Severity>('warning');
  const [type, setType] = useState<'metric' | 'device' | 'storage' | 'docker'>('metric');
  const [metric, setMetric] = useState('cpu.usage_percent');
  const [op, setOp] = useState('gt');
  const [threshold, setThreshold] = useState('90');
  const [hostId, setHostId] = useState('');
  const [busy, setBusy] = useState(false);

  async function save() {
    setBusy(true);
    const condition: Record<string, unknown> = { type, op, threshold: Number(threshold) };
    if (type === 'metric') {
      condition.metric = metric;
      if (hostId) condition.hostId = Number(hostId);
    }
    try {
      await api.createAlertRule({ name, severity, condition });
      toast.ok('Правило создано');
      onSaved();
    } catch (err) {
      toast.err(err instanceof Error ? err.message : 'Ошибка');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      title="Новое правило"
      onClose={onClose}
      footer={
        <>
          <button className="btn ghost" onClick={onClose}>Отмена</button>
          <button disabled={busy || !name} onClick={() => void save()}>Сохранить</button>
        </>
      }
    >
      <label>Имя *</label>
      <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Высокая загрузка CPU" />
      <label>Severity</label>
      <select value={severity} onChange={(e) => setSeverity(e.target.value as Severity)}>
        <option value="info">info</option>
        <option value="warning">warning</option>
        <option value="critical">critical</option>
      </select>
      <label>Тип условия</label>
      <select value={type} onChange={(e) => setType(e.target.value as typeof type)}>
        <option value="metric">Метрика</option>
        <option value="device">Устройство</option>
        <option value="storage">Хранилище</option>
        <option value="docker">Docker</option>
      </select>
      {type === 'metric' && (
        <>
          <label>Метрика</label>
          <input value={metric} onChange={(e) => setMetric(e.target.value)} />
          <div className="form-row">
            <div>
              <label>Операция</label>
              <select value={op} onChange={(e) => setOp(e.target.value)}>
                <option value="gt">&gt;</option>
                <option value="lt">&lt;</option>
                <option value="gte">≥</option>
                <option value="lte">≤</option>
                <option value="eq">=</option>
              </select>
            </div>
            <div>
              <label>Порог</label>
              <input value={threshold} onChange={(e) => setThreshold(e.target.value)} />
            </div>
          </div>
          <label>Хост (необязательно)</label>
          <select value={hostId} onChange={(e) => setHostId(e.target.value)}>
            <option value="">Все хосты</option>
            {hosts?.hosts.map((h) => (
              <option key={h.id} value={h.id}>{h.name}</option>
            ))}
          </select>
        </>
      )}
    </Modal>
  );
}

function ChannelFormModal({ onClose, onSaved }: { onClose: () => void; onSaved: () => void }) {
  const toast = useToast();
  const [name, setName] = useState('');
  const [type, setType] = useState<'telegram' | 'webhook'>('telegram');
  const [chatId, setChatId] = useState('');
  const [botToken, setBotToken] = useState('');
  const [url, setUrl] = useState('');
  const [busy, setBusy] = useState(false);

  async function save() {
    setBusy(true);
    const config: Record<string, unknown> =
      type === 'telegram' ? { chatId, botToken } : { url };
    try {
      await api.createChannel({ name, type, config });
      toast.ok('Канал создан');
      onSaved();
    } catch (err) {
      toast.err(err instanceof Error ? err.message : 'Ошибка');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      title="Канал уведомлений"
      onClose={onClose}
      footer={
        <>
          <button className="btn ghost" onClick={onClose}>Отмена</button>
          <button disabled={busy || !name} onClick={() => void save()}>Сохранить</button>
        </>
      }
    >
      <label>Имя *</label>
      <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Мой Telegram" />
      <label>Тип</label>
      <select value={type} onChange={(e) => setType(e.target.value as typeof type)}>
        <option value="telegram">Telegram</option>
        <option value="webhook">Webhook</option>
      </select>
      {type === 'telegram' ? (
        <>
          <label>Chat ID</label>
          <input value={chatId} onChange={(e) => setChatId(e.target.value)} placeholder="-1001234567890" />
          <label>Bot Token</label>
          <input value={botToken} onChange={(e) => setBotToken(e.target.value)} placeholder="123456:ABC…" />
        </>
      ) : (
        <>
          <label>URL</label>
          <input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://…/hook" />
        </>
      )}
      <div className="small muted" style={{ marginTop: 12 }}>
        Секреты шифруются и не показываются повторно.
      </div>
    </Modal>
  );
}
