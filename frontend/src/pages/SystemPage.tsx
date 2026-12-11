import { api } from '../api/client';
import { ErrorState } from '../components/ErrorState';
import { StatCard } from '../components/StatCard';
import { Spinner } from '../components/Spinner';
import { useAsync } from '../lib/useAsync';
import { usePolling } from '../lib/usePolling';
import { duration } from '../lib/format';

const POLL = 30000;

export function SystemPage() {
  const { data: status, error: errStatus, run: reloadStatus } = useAsync(() => api.systemStatus(), []);
  const { data: info, error: errInfo } = useAsync(() => api.systemInfo(), []);
  const { data: caps } = useAsync(() => api.systemCapabilities(), []);

  usePolling(() => {
    void reloadStatus().catch(() => {});
  }, POLL);

  return (
    <div>
      <h1>Система</h1>

      {errStatus !== null && status === null ? (
        <ErrorState error={errStatus} onRetry={() => void reloadStatus().catch(() => {})} />
      ) : errInfo !== null && info === null ? (
        <ErrorState error={errInfo} />
      ) : status === null || info === null ? (
        <Spinner />
      ) : (
        <>
          <div className="grid cols-4">
            <StatCard label="Статус" value={status.status} sub={info.name} tone="green" />
            <StatCard label="Версия" value={info.version} sub={`Node ${info.node}`} tone="blue" />
            <StatCard label="Платформа" value={info.platform} sub={info.arch} tone="purple" />
            <StatCard label="Аптайм" value={duration(info.uptime)} sub={`БД: ${info.dbDriver}${info.redis ? ' · Redis' : ''}`} tone="yellow" />
          </div>

          <div className="grid cols-4" style={{ marginTop: 16 }}>
            <StatCard label="Пользователи" value={status.counts.users} />
            <StatCard label="Устройства" value={status.counts.devices} />
            <StatCard label="Docker хосты" value={status.counts.dockerHosts} />
            <StatCard label="Хосты мониторинга" value={status.counts.managedHosts} />
            <StatCard label="Открытые оповещения" value={status.counts.openAlerts} tone={status.counts.openAlerts > 0 ? 'red' : 'green'} />
            <StatCard label="Событий всего" value={status.counts.events} />
          </div>

          <div className="card" style={{ marginTop: 16 }}>
            <div className="card-title">Возможности</div>
            {caps === null ? (
              <Spinner />
            ) : (
              <table>
                <thead>
                  <tr>
                    <th>Модуль</th>
                    <th>Статус</th>
                  </tr>
                </thead>
                <tbody>
                  <tr>
                    <td>Discovery (ping/arp/reverse DNS)</td>
                    <td><Enabled v={caps.discovery.ping && caps.discovery.arp && caps.discovery.reverseDns} /></td>
                  </tr>
                  <tr>
                    <td>Discovery SNMP</td>
                    <td><Enabled v={caps.discovery.snmp} /></td>
                  </tr>
                  <tr>
                    <td>Docker</td>
                    <td><Enabled v={caps.docker} /></td>
                  </tr>
                  <tr>
                    <td>Мониторинг (агент)</td>
                    <td><Enabled v={caps.monitoring.agent} /></td>
                  </tr>
                  <tr>
                    <td>Мониторинг (node_exporter)</td>
                    <td><Enabled v={caps.monitoring.nodeExporter} /></td>
                  </tr>
                  <tr>
                    <td>Оповещения Telegram</td>
                    <td><Enabled v={caps.alerting.telegram} /></td>
                  </tr>
                  <tr>
                    <td>Оповещения Webhook</td>
                    <td><Enabled v={caps.alerting.webhook} /></td>
                  </tr>
                  <tr>
                    <td>Автоматизация</td>
                    <td><Enabled v={caps.automation} /></td>
                  </tr>
                </tbody>
              </table>
            )}
          </div>
        </>
      )}
    </div>
  );
}

function Enabled({ v }: { v: boolean }) {
  return <span className={`badge ${v ? 'green' : 'gray'}`}>{v ? 'включено' : 'выключено'}</span>;
}
