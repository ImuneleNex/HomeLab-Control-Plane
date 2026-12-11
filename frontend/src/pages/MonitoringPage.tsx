import { useEffect, useState } from 'react';
import { api } from '../api/client';
import { ErrorState } from '../components/ErrorState';
import { LineChart } from '../components/LineChart';
import { Modal } from '../components/Modal';
import { Spinner } from '../components/Spinner';
import { StatCard } from '../components/StatCard';
import { useToast } from '../components/Toast';
import { useAsync } from '../lib/useAsync';
import { usePolling } from '../lib/usePolling';
import { bytes, percent } from '../lib/format';
import type { HostOverview } from '../api/types';

const POLL = 15000;

export function MonitoringPage() {
  const toast = useToast();
  const { data, error: errData, run } = useAsync(() => api.overview(), []);
  const [selected, setSelected] = useState<number | null>(null);
  const [showAdd, setShowAdd] = useState(false);
  const [metric, setMetric] = useState<string>('cpu.usage_percent');

  usePolling(() => {
    void run().catch(() => {});
  }, POLL);

  useEffect(() => {
    if (data?.hosts.length && selected === null) setSelected(data.hosts[0]!.host.id);
  }, [data, selected]);

  const active = data?.hosts.find((h) => h.host.id === selected) ?? null;

  async function removeHost(id: number) {
    try {
      await api.deleteMonitoringHost(id);
      toast.ok('Хост удалён');
      if (selected === id) setSelected(null);
      await run().catch(() => {});
    } catch (err) {
      toast.err(err instanceof Error ? err.message : 'Ошибка');
    }
  }

  return (
    <div>
      <h1>Мониторинг</h1>

      <div className="btn-row" style={{ marginBottom: 16 }}>
        <button onClick={() => setShowAdd(true)}>Добавить хост</button>
        <button
          className="btn ghost"
          onClick={() => {
            void api.collectNow().then(() => toast.ok('Сбор метрик запущен')).catch((err) => toast.err(err.message));
          }}
        >
          Собрать сейчас
        </button>
      </div>

      {errData !== null && data === null ? (
        <ErrorState error={errData} onRetry={() => void run().catch(() => {})} />
      ) : data === null ? (
        <Spinner />
      ) : data.hosts.length === 0 ? (
        <div className="card muted">
          Хостов мониторинга нет. Добавьте хост с агентом (рекомендуется) или node_exporter.
        </div>
      ) : (
        <div className="grid cols-2">
          <div className="card">
            <div className="card-title">Хосты</div>
            <table>
              <thead>
                <tr>
                  <th>Имя</th>
                  <th>Тип</th>
                  <th>CPU</th>
                  <th>RAM</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {data.hosts.map((h) => (
                  <tr key={h.host.id} onClick={() => setSelected(h.host.id)} style={{ cursor: 'pointer' }}>
                    <td>
                      <span className={`badge ${h.host.status === 'ok' ? 'green' : h.host.status === 'degraded' ? 'red' : 'gray'}`}>•</span>{' '}
                      {h.host.name}
                    </td>
                    <td className="small muted">{h.host.hostType}</td>
                    <td>{percent(h.overview.cpu)}</td>
                    <td>{percent(h.overview.memUsagePercent)}</td>
                    <td className="nowrap">
                      <button
                        className="btn danger small"
                        onClick={(e) => {
                          e.stopPropagation();
                          void removeHost(h.host.id);
                        }}
                      >
                        Удалить
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {active ? (
            <HostDetail host={active} metric={metric} onMetricChange={setMetric} onChanged={() => void run().catch(() => {})} />
          ) : null}
        </div>
      )}

      {showAdd && (
        <AddHostModal
          onClose={() => setShowAdd(false)}
          onRefresh={() => void run().catch(() => {})}
          onSaved={() => {
            setShowAdd(false);
            void run().catch(() => {});
          }}
        />
      )}
    </div>
  );
}

function HostDetail({
  host,
  metric,
  onMetricChange,
  onChanged,
}: {
  host: HostOverview;
  metric: string;
  onMetricChange: (m: string) => void;
  onChanged: () => void;
}) {
  const toast = useToast();
  const [rotating, setRotating] = useState(false);
  const [rotatedToken, setRotatedToken] = useState<string | null>(null);
  const { data: names } = useAsync(() => api.metricNames(host.host.id), [host.host.id]);
  const { data: series, error: errSeries, run: reloadSeries } = useAsync(
    () => api.metricRange(host.host.id, metric, new Date(Date.now() - 60 * 60_000).toISOString(), new Date().toISOString(), 500),
    [host.host.id, metric],
  );

  async function rotateToken() {
    setRotating(true);
    try {
      const res = await api.rotateToken(host.host.id);
      setRotatedToken(res.agentToken ?? null);
      toast.ok('Токен повёрнут — скопируйте новый');
      onChanged();
    } catch (err) {
      toast.err(err instanceof Error ? err.message : 'Ошибка');
    } finally {
      setRotating(false);
    }
  }

  return (
    <div>
      <div className="card">
        <div className="card-title">
          <span>{host.host.name}</span>
          <span className={`badge ${host.host.status === 'ok' ? 'green' : host.host.status === 'degraded' ? 'red' : 'gray'}`}>
            {host.host.status === 'ok' ? 'ок' : host.host.status === 'degraded' ? 'ошибка' : 'нет данных'}
          </span>
        </div>
        {host.lastError && <div className="small" style={{ color: 'var(--red)', marginBottom: 8 }}>{host.lastError}</div>}
        <div className="grid cols-4">
          <StatCard label="CPU" value={percent(host.overview.cpu)} />
          <StatCard label="RAM" value={percent(host.overview.memUsagePercent)} sub={`${bytes(host.overview.memUsedBytes)} / ${bytes(host.overview.memTotalBytes)}`} />
          <StatCard label="Load 1m" value={host.overview.load1?.toFixed(2) ?? '—'} />
          <StatCard label="Сеть" value="—" sub={`RX ${bytes(host.overview.netRx ?? 0)}/с · TX ${bytes(host.overview.netTx ?? 0)}/с`} />
        </div>
      </div>

      <div className="card" style={{ marginTop: 16 }}>
        <div className="card-title">
          <span>Метрика: {metric}</span>
          <select
            value={metric}
            onChange={(e) => onMetricChange(e.target.value)}
            style={{ width: '100%', maxWidth: 260, minWidth: 140 }}
          >
            {(names?.names ?? []).map((n) => (
              <option key={n} value={n}>{n}</option>
            ))}
          </select>
        </div>
        {errSeries !== null && series === null ? (
          <ErrorState error={errSeries} onRetry={() => void reloadSeries().catch(() => {})} />
        ) : series === null ? (
          <Spinner />
        ) : series.points.length === 0 ? (
          <div className="muted small">Нет данных за последний час</div>
        ) : (
          <LineChart points={series.points.map((p) => ({ t: p.t, v: p.v }))} />
        )}
      </div>

      {host.host.hostType === 'agent' && (
        <div className="card" style={{ marginTop: 16 }}>
          <div className="card-title">Токен агента</div>
          <div className="small muted" style={{ marginBottom: 8 }}>
            Сервер хранит только хеш токена: сырой токен показывается один раз (при создании или повороте).
            Если токен утерян — поверните его и скопируйте новый.
          </div>
          <button className="btn ghost small" disabled={rotating} onClick={() => void rotateToken()}>
            {rotating ? 'Поворачиваем…' : 'Повернуть токен'}
          </button>
          {rotatedToken && (
            <pre className="mono" style={{ background: 'var(--bg)', padding: 12, borderRadius: 6, overflow: 'auto', marginTop: 8 }}>
              {rotatedToken}
            </pre>
          )}
        </div>
      )}

      <button className="btn ghost small" style={{ marginTop: 8 }} onClick={onChanged}>Обновить</button>
    </div>
  );
}

function AddHostModal({ onClose, onRefresh, onSaved }: { onClose: () => void; onRefresh: () => void; onSaved: () => void }) {
  const toast = useToast();
  const [name, setName] = useState('');
  const [address, setAddress] = useState('');
  const [hostType, setHostType] = useState<'agent' | 'node_exporter'>('agent');
  const [agentUrl, setAgentUrl] = useState('');
  const [intervalMs, setIntervalMs] = useState('15000');
  const [busy, setBusy] = useState(false);
  const [token, setToken] = useState<string | null>(null);

  async function save() {
    setBusy(true);
    try {
      const res = await api.createMonitoringHost({
        name,
        address,
        hostType,
        agentUrl: hostType === 'node_exporter' ? agentUrl || undefined : undefined,
        scrapeIntervalMs: Number(intervalMs),
      });
      toast.ok('Хост добавлен');
      if (res.host.agentToken) {
        // The raw agent token is shown EXACTLY once (the backend never returns
        // it again, and rotation does not re-issue it) — keep the modal open
        // so the user can copy it, and refresh the host list in the
        // background without closing.
        setToken(res.host.agentToken);
        onRefresh();
      } else {
        // node_exporter hosts have no token to show — close as before.
        onSaved();
      }
    } catch (err) {
      toast.err(err instanceof Error ? err.message : 'Ошибка');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      title="Добавить хост мониторинга"
      onClose={onClose}
      footer={
        <>
          <button className="btn ghost" onClick={onClose}>Закрыть</button>
          {!token && (
            <button disabled={busy || !name || !address} onClick={() => void save()}>Сохранить</button>
          )}
        </>
      }
    >
      {token ? (
        <div>
          <div className="small" style={{ marginBottom: 8 }}>
            Хост сохранён. Установите агент и запустите с этим токеном:
          </div>
          <pre className="mono" style={{ background: 'var(--bg)', padding: 12, borderRadius: 6, overflow: 'auto' }}>{token}</pre>
          <div className="small muted">
            AGENT_SERVER_URL=https://{window.location.host} AGENT_TOKEN=… node agent/dist/index.js
          </div>
          <div className="small" style={{ marginTop: 8, color: 'var(--red)' }}>
            Скопируйте токен: он больше не будет показан — при потере выполните поворот токена хоста.
          </div>
        </div>
      ) : (
        <>
          <label>Имя *</label>
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder="media-server" />
          <label>Адрес * (IP/имя хоста)</label>
          <input value={address} onChange={(e) => setAddress(e.target.value)} placeholder="192.168.1.10" />
          <label>Тип</label>
          <select value={hostType} onChange={(e) => setHostType(e.target.value as 'agent' | 'node_exporter')}>
            <option value="agent">Агент (рекомендуется)</option>
            <option value="node_exporter">node_exporter</option>
          </select>
          {hostType === 'node_exporter' && (
            <>
              <label>URL node_exporter</label>
              <input value={agentUrl} onChange={(e) => setAgentUrl(e.target.value)} placeholder="http://192.168.1.10:9100/metrics" />
            </>
          )}
          <label>Интервал (мс)</label>
          <input value={intervalMs} onChange={(e) => setIntervalMs(e.target.value)} />
        </>
      )}
    </Modal>
  );
}
