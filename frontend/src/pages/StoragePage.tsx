import { useEffect, useState } from 'react';
import { api } from '../api/client';
import { ErrorState } from '../components/ErrorState';
import { Spinner } from '../components/Spinner';
import { useAsync } from '../lib/useAsync';
import { bytes, percent } from '../lib/format';

export function StoragePage() {
  const { data, error: errData, run } = useAsync(() => api.storageSummary(), []);
  const [hostId, setHostId] = useState<number | null>(null);

  useEffect(() => {
    if (data?.hosts.length && hostId === null) setHostId(data.hosts[0]!.host.id);
  }, [data, hostId]);

  const active = data?.hosts.find((h) => h.host.id === hostId) ?? null;

  return (
    <div>
      <h1>Хранилище</h1>

      {errData !== null && data === null ? (
        <ErrorState error={errData} onRetry={() => void run().catch(() => {})} />
      ) : data === null ? (
        <Spinner />
      ) : data.hosts.length === 0 ? (
        <div className="card muted">Нет данных о хранилищах. Добавьте хост мониторинга с агентом.</div>
      ) : (
        <>
          <div className="card">
            <div className="card-title">
              <span>Сводка</span>
              <button className="btn ghost small" onClick={() => void run().catch(() => {})}>Обновить</button>
            </div>
            <table>
              <thead>
                <tr>
                  <th>Хост</th>
                  <th>Занято</th>
                  <th>Всего</th>
                  <th>%</th>
                  <th>Диски</th>
                  <th>SMART ошибки</th>
                </tr>
              </thead>
              <tbody>
                {data.hosts.map((h) => {
                  const pct = h.totalBytes > 0 ? (h.usedBytes / h.totalBytes) * 100 : 0;
                  return (
                    <tr key={h.host.id} onClick={() => setHostId(h.host.id)} style={{ cursor: 'pointer' }}>
                      <td>{h.host.name}</td>
                      <td>{bytes(h.usedBytes)}</td>
                      <td>{bytes(h.totalBytes)}</td>
                      <td>{percent(pct)}</td>
                      <td>{h.disks}</td>
                      <td>
                        <span className={`badge ${h.smartFailures > 0 ? 'red' : 'green'}`}>
                          {h.smartFailures > 0 ? `${h.smartFailures}` : 'нет'}
                        </span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          {active && <HostStorage hostId={active.host.id} name={active.host.name} />}
        </>
      )}
    </div>
  );
}

function HostStorage({ hostId, name }: { hostId: number; name: string }) {
  const { data: disks, error: errDisks } = useAsync(() => api.disks(hostId), [hostId]);
  const { data: fs, error: errFs } = useAsync(() => api.filesystems(hostId), [hostId]);

  return (
    <div className="grid cols-2" style={{ marginTop: 16 }}>
      <div className="card">
        <div className="card-title">Файловые системы · {name}</div>
        {errFs !== null && fs === null ? (
          <ErrorState error={errFs} />
        ) : fs === null ? (
          <Spinner />
        ) : fs.filesystems.length === 0 ? (
          <div className="muted small">Нет данных</div>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Точка монтирования</th>
                <th>Устройство</th>
                <th>Занято</th>
                <th>Всего</th>
                <th>%</th>
              </tr>
            </thead>
            <tbody>
              {fs.filesystems.map((f) => {
                const pct = f.totalBytes > 0 ? (f.usedBytes / f.totalBytes) * 100 : 0;
                return (
                  <tr key={f.id}>
                    <td className="mono small">{f.mountPoint}</td>
                    <td className="mono small muted">{f.device}</td>
                    <td>{bytes(f.usedBytes)}</td>
                    <td>{bytes(f.totalBytes)}</td>
                    <td>
                      <span className={`badge ${pct > 90 ? 'red' : pct > 75 ? 'yellow' : 'gray'}`}>{percent(pct)}</span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>

      <div className="card">
        <div className="card-title">Диски (SMART)</div>
        {errDisks !== null && disks === null ? (
          <ErrorState error={errDisks} />
        ) : disks === null ? (
          <Spinner />
        ) : disks.disks.length === 0 ? (
          <div className="muted small">
            SMART не настроен. Включите SMARTCTL_ENABLED=true у агента и установите smartmontools.
          </div>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Устройство</th>
                <th>Модель</th>
                <th>Объём</th>
                <th>SMART</th>
              </tr>
            </thead>
            <tbody>
              {disks.disks.map((d) => (
                <tr key={d.id}>
                  <td className="mono small">{d.device}</td>
                  <td className="small">{d.model || '—'}</td>
                  <td className="small">{bytes(d.sizeBytes)}</td>
                  <td>
                    <span className={`badge ${d.smartOk === true ? 'green' : d.smartOk === false ? 'red' : 'gray'}`}>
                      {d.smartOk === true ? 'OK' : d.smartOk === false ? 'FAIL' : '—'}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
