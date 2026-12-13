import { useState } from 'react';
import { api } from '../api/client';
import { ErrorState } from '../components/ErrorState';
import { Modal } from '../components/Modal';
import { Spinner } from '../components/Spinner';
import { useToast } from '../components/Toast';
import { useAsync } from '../lib/useAsync';
import { fromNow } from '../lib/format';
import type { Automation, AutomationAction } from '../api/types';

export function AutomationPage() {
  const toast = useToast();
  const { data, error: errData, run } = useAsync(() => api.automations(), []);
  const { data: runs, error: errRuns, run: reloadRuns } = useAsync(() => api.automationRuns(undefined, 30), []);
  const [showForm, setShowForm] = useState(false);

  async function toggle(a: Automation) {
    try {
      await api.updateAutomation(a.id, { enabled: !a.enabled });
      toast.ok(`Сценарий «${a.name}» ${!a.enabled ? 'включён' : 'выключен'}`);
      await run().catch(() => {});
    } catch (err) {
      toast.err(err instanceof Error ? err.message : 'Ошибка');
    }
  }

  async function remove(a: Automation) {
    try {
      await api.deleteAutomation(a.id);
      toast.ok('Сценарий удалён');
      await run().catch(() => {});
    } catch (err) {
      toast.err(err instanceof Error ? err.message : 'Ошибка');
    }
  }

  async function test(a: Automation) {
    try {
      const res = await api.testAutomation(a.id);
      toast.ok(`${res.message}${res.conditionMet ? ' ✅' : ''}`);
    } catch (err) {
      toast.err(err instanceof Error ? err.message : 'Ошибка');
    }
  }

  return (
    <div>
      <h1>Автоматизация</h1>
      <div className="muted small" style={{ marginBottom: 16 }}>
        Правила «ЕСЛИ … ТО …»: триггер + условие + действия. Защита от циклов и лимиты выполнения встроены.
      </div>

      <div className="btn-row" style={{ marginBottom: 16 }}>
        <button onClick={() => setShowForm(true)}>Новый сценарий</button>
      </div>

      <div className="card">
        <div className="card-title">Сценарии</div>
        {errData !== null && data === null ? (
          <ErrorState error={errData} onRetry={() => void run().catch(() => {})} />
        ) : data === null ? (
          <Spinner />
        ) : data.automations.length === 0 ? (
          <div className="muted small">Сценариев нет. Создайте, например: «если CPU &gt; 90% — перезапустить контейнер».</div>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Имя</th>
                <th>Триггер</th>
                <th>Действия</th>
                <th>Запусков</th>
                <th>Вкл</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {data.automations.map((a) => (
                <tr key={a.id}>
                  <td>{a.name}</td>
                  <td className="small muted mono">{String(a.trigger?.type ?? '—')}</td>
                  <td className="small">{a.actions.map((x) => x.type).join(', ')}</td>
                  <td>{a.runCount}</td>
                  <td>
                    <button className={`btn ${a.enabled ? 'ghost' : ''} small`} onClick={() => void toggle(a)}>
                      {a.enabled ? 'Вкл' : 'Выкл'}
                    </button>
                  </td>
                  <td className="nowrap">
                    <button className="btn ghost small" onClick={() => void test(a)}>Тест</button>
                    <button className="btn danger small" onClick={() => void remove(a)}>Удалить</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      <div className="card" style={{ marginTop: 16 }}>
        <div className="card-title">
          <span>Последние запуски</span>
          <button className="btn ghost small" onClick={() => void reloadRuns().catch(() => {})}>Обновить</button>
        </div>
        {errRuns !== null && runs === null ? (
          <ErrorState error={errRuns} onRetry={() => void reloadRuns().catch(() => {})} />
        ) : runs === null ? (
          <Spinner />
        ) : runs.runs.length === 0 ? (
          <div className="muted small">Запусков пока не было</div>
        ) : (
          <table>
            <thead>
              <tr>
                <th>ID</th>
                <th>Сценарий</th>
                <th>Статус</th>
                <th>Ошибка</th>
                <th>Начало</th>
              </tr>
            </thead>
            <tbody>
              {runs.runs.map((r) => (
                <tr key={r.id}>
                  <td className="mono small">{r.automationId}</td>
                  <td className="small">{r.automationName || `#${r.automationId}`}</td>
                  <td>
                    <span className={`badge ${r.status === 'completed' ? 'green' : r.status === 'failed' ? 'red' : 'yellow'}`}>
                      {r.status === 'completed' ? 'успех' : r.status === 'failed' ? 'ошибка' : 'пропущен'}
                    </span>
                  </td>
                  <td className="small muted">{r.error || '—'}</td>
                  <td className="small muted">{fromNow(r.startedAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      {showForm && (
        <AutomationFormModal
          onClose={() => setShowForm(false)}
          onSaved={() => {
            setShowForm(false);
            void run().catch(() => {});
          }}
        />
      )}
    </div>
  );
}

function AutomationFormModal({ onClose, onSaved }: { onClose: () => void; onSaved: () => void }) {
  const toast = useToast();
  const { data: hosts } = useAsync(() => api.dockerHosts(), []);
  const { data: monHosts } = useAsync(() => api.monitoringHosts(), []);
  const { data: channels } = useAsync(() => api.channels(), []);

  const [name, setName] = useState('');
  const [enabled, setEnabled] = useState(true);
  const [triggerType, setTriggerType] = useState<'metric' | 'event' | 'device'>('metric');
  const [metric, setMetric] = useState('cpu.usage_percent');
  const [op, setOp] = useState('gt');
  const [threshold, setThreshold] = useState('90');
  const [hostId, setHostId] = useState('');
  // actions
  const [actionType, setActionType] = useState<AutomationAction['type']>('notify');
  const [channelId, setChannelId] = useState('');
  const [message, setMessage] = useState('');
  const [dockerHostId, setDockerHostId] = useState('');
  const [containerName, setContainerName] = useState('');
  const [webhookUrl, setWebhookUrl] = useState('');
  const [busy, setBusy] = useState(false);

  async function save() {
    setBusy(true);
    const actions: AutomationAction[] = [];
    if (actionType === 'notify') {
      actions.push({ type: 'notify', channelId: channelId ? Number(channelId) : undefined, message: message || undefined });
    } else if (actionType === 'docker_restart') {
      actions.push({
        type: 'docker_restart',
        hostId: dockerHostId ? Number(dockerHostId) : undefined,
        containerName: containerName || undefined,
      });
    } else if (actionType === 'create_alert') {
      actions.push({ type: 'create_alert', severity: 'warning', message: message || undefined });
    } else if (actionType === 'webhook') {
      actions.push({ type: 'webhook', url: webhookUrl || undefined, payload: { message } });
    }

    // The backend separates the *trigger* (WHEN: event | interval) from the
    // *condition* (WHAT: metric | device | event). Metric/device conditions are
    // evaluated on the interval trigger; event conditions on the event trigger.
    const trigger: Record<string, unknown> = triggerType === 'event'
      ? { type: 'event' }
      : { type: 'interval' };
    const condition: Record<string, unknown> = triggerType === 'metric'
      ? { type: 'metric', metric, op, threshold: Number(threshold), ...(hostId ? { hostId: Number(hostId) } : {}) }
      : { type: triggerType };

    try {
      await api.createAutomation({
        name,
        enabled,
        trigger,
        condition,
        actions,
        maxExecutionsPerHour: 10,
        cooldownSeconds: 60,
      });
      toast.ok('Сценарий создан');
      onSaved();
    } catch (err) {
      toast.err(err instanceof Error ? err.message : 'Ошибка');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      title="Новый сценарий"
      onClose={onClose}
      footer={
        <>
          <button className="btn ghost" onClick={onClose}>Отмена</button>
          <button disabled={busy || !name} onClick={() => void save()}>Сохранить</button>
        </>
      }
    >
      <label>Имя *</label>
      <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Перезапуск медиасервера" />
      <label><input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} /> Включить сразу</label>

      <h3>ЕСЛИ</h3>
      <select value={triggerType} onChange={(e) => setTriggerType(e.target.value as typeof triggerType)}>
        <option value="metric">Метрика</option>
        <option value="device">Устройство</option>
        <option value="event">Событие</option>
      </select>
      {triggerType === 'metric' && (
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
              </select>
            </div>
            <div>
              <label>Порог</label>
              <input value={threshold} onChange={(e) => setThreshold(e.target.value)} />
            </div>
          </div>
          <label>Хост мониторинга</label>
          <select value={hostId} onChange={(e) => setHostId(e.target.value)}>
            <option value="">Любой</option>
            {monHosts?.hosts.map((h) => (
              <option key={h.id} value={h.id}>{h.name}</option>
            ))}
          </select>
        </>
      )}

      <h3>ТО</h3>
      <select value={actionType} onChange={(e) => setActionType(e.target.value as AutomationAction['type'])}>
        <option value="notify">Уведомить</option>
        <option value="docker_restart">Перезапустить контейнер</option>
        <option value="create_alert">Создать оповещение</option>
        <option value="webhook">Отправить webhook</option>
      </select>
      {actionType === 'notify' && (
        <>
          <label>Канал</label>
          <select value={channelId} onChange={(e) => setChannelId(e.target.value)}>
            <option value="">Выберите канал</option>
            {channels?.channels.map((c) => (
              <option key={c.id} value={c.id}>{c.name} ({c.type})</option>
            ))}
          </select>
          <label>Сообщение</label>
          <input value={message} onChange={(e) => setMessage(e.target.value)} />
        </>
      )}
      {actionType === 'docker_restart' && (
        <>
          <label>Docker хост</label>
          <select value={dockerHostId} onChange={(e) => setDockerHostId(e.target.value)}>
            <option value="">Выберите хост</option>
            {hosts?.hosts.map((h) => (
              <option key={h.id} value={h.id}>{h.name}</option>
            ))}
          </select>
          <label>Контейнер</label>
          <input value={containerName} onChange={(e) => setContainerName(e.target.value)} placeholder="media-server" />
        </>
      )}
      {actionType === 'create_alert' && (
        <>
          <label>Сообщение</label>
          <input value={message} onChange={(e) => setMessage(e.target.value)} />
        </>
      )}
      {actionType === 'webhook' && (
        <>
          <label>URL</label>
          <input value={webhookUrl} onChange={(e) => setWebhookUrl(e.target.value)} />
          <label>Сообщение</label>
          <input value={message} onChange={(e) => setMessage(e.target.value)} />
        </>
      )}

      <div className="small muted" style={{ marginTop: 12 }}>
        Лимит: 10 запусков/час, кулдаун 60 секунд — защита от циклов.
      </div>
    </Modal>
  );
}
