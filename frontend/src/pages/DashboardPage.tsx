import { Link } from 'react-router-dom';
import { api } from '../api/client';
import { ErrorState } from '../components/ErrorState';
import { StatCard } from '../components/StatCard';
import { Spinner } from '../components/Spinner';
import { useAsync } from '../lib/useAsync';
import { usePolling } from '../lib/usePolling';
import { percent, duration, severityClass, fromNow } from '../lib/format';

const POLL = 15000;

export function DashboardPage() {
  const { data: status, run: reloadStatus } = useAsync(() => api.systemStatus(), []);
  const { data: overview, error: errOverview, run: reloadOverview } = useAsync(() => api.overview(), []);
  const { data: deviceStats, run: reloadDevices } = useAsync(() => api.deviceStats(), []);
  const { data: alerts, error: errAlerts, run: reloadAlerts } = useAsync(() => api.alerts({ status: 'open', limit: 50 }), []);
  const { data: events, error: errEvents, run: reloadEvents } = useAsync(() => api.events(30), []);

  usePolling(() => {
    void reloadStatus().catch(() => {});
    void reloadOverview().catch(() => {});
    void reloadDevices().catch(() => {});
    void reloadAlerts().catch(() => {});
    void reloadEvents().catch(() => {});
  }, POLL);

  return (
    <div>
      <h1>Дашборд</h1>

      <div className="grid cols-4">
        <StatCard label="Устройства" value={deviceStats?.total ?? '—'} sub={`${deviceStats?.online ?? 0} онлайн · ${deviceStats?.offline ?? 0} офлайн`} tone="blue" />
        <StatCard label="Хосты мониторинга" value={status?.counts.managedHosts ?? '—'} sub="agent / node_exporter" tone="purple" />
        <StatCard label="Docker хосты" value={status?.counts.dockerHosts ?? '—'} sub="подключено" tone="green" />
        <StatCard label="Открытые оповещения" value={alerts?.alerts.length ?? '—'} tone={alerts && alerts.alerts.length > 0 ? 'red' : 'green'} />
      </div>

      <div className="grid cols-2" style={{ marginTop: 16 }}>
        <div className="card">
          <div className="card-title">Хосты мониторинга</div>
          {errOverview !== null && overview === null ? (
            <ErrorState error={errOverview} onRetry={() => void reloadOverview().catch(() => {})} />
          ) : overview === null ? (
            <Spinner />
          ) : overview.hosts.length === 0 ? (
            <div className="muted small">
              Нет хостов мониторинга. Добавьте хост на странице «Мониторинг».
            </div>
          ) : (
            <table>
              <thead>
                <tr>
                  <th>Хост</th>
                  <th>Статус</th>
                  <th>CPU</th>
                  <th>RAM</th>
                  <th>Диски</th>
                  <th>Аптайм</th>
                </tr>
              </thead>
              <tbody>
                {overview.hosts.map((h) => (
                  <tr key={h.host.id}>
                    <td>
                      <Link to={`/monitoring?host=${h.host.id}`}>{h.host.name}</Link>
                    </td>
                    <td>
                      <span className={`badge ${h.host.status === 'ok' ? 'green' : h.host.status === 'degraded' ? 'red' : 'gray'}`}>
                        {h.host.status === 'ok' ? 'ок' : h.host.status === 'degraded' ? 'ошибка' : 'нет данных'}
                      </span>
                    </td>
                    <td>{percent(h.overview.cpu)}</td>
                    <td>{percent(h.overview.memUsagePercent)}</td>
                    <td>
                      {h.overview.disks && Object.keys(h.overview.disks).length > 0
                        ? Object.entries(h.overview.disks)
                            .map(([, v]) => percent(v))
                            .join(' · ')
                        : '—'}
                    </td>
                    <td>{duration(h.overview.uptimeSeconds)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>

        <div className="card">
          <div className="card-title">Последние оповещения</div>
          {errAlerts !== null && alerts === null ? (
            <ErrorState error={errAlerts} onRetry={() => void reloadAlerts().catch(() => {})} />
          ) : alerts === null ? (
            <Spinner />
          ) : alerts.alerts.length === 0 ? (
            <div className="muted small">Нет открытых оповещений. Отлично!</div>
          ) : (
            <table>
              <thead>
                <tr>
                  <th>Severity</th>
                  <th>Сообщение</th>
                  <th>Когда</th>
                </tr>
              </thead>
              <tbody>
                {alerts.alerts.slice(0, 8).map((a) => (
                  <tr key={a.id}>
                    <td>
                      <span className={`badge ${severityClass(a.severity)}`}>{a.severity}</span>
                    </td>
                    <td className="small">{a.message}</td>
                    <td className="small muted nowrap">{fromNow(a.createdAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>

      <div className="card" style={{ marginTop: 16 }}>
        <div className="card-title">
          <span>События</span>
          <span className="small muted">в реальном времени</span>
        </div>
        <div className="small">
          {errEvents !== null && events === null ? (
            <ErrorState error={errEvents} onRetry={() => void reloadEvents().catch(() => {})} />
          ) : events === null ? (
            <Spinner />
          ) : events.events.length === 0 ? (
            <div className="muted">Пока нет событий</div>
          ) : (
            <table>
              <thead>
                <tr>
                  <th>Тип</th>
                  <th>Severity</th>
                  <th>Сообщение</th>
                  <th>Когда</th>
                </tr>
              </thead>
              <tbody>
                {events.events.map((e) => (
                  <tr key={e.id}>
                    <td className="nowrap mono">{e.type}</td>
                    <td>
                      <span className={`badge ${severityClass(e.severity)}`}>{e.severity}</span>
                    </td>
                    <td>{e.message}</td>
                    <td className="muted nowrap">{fromNow(e.createdAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>
    </div>
  );
}
