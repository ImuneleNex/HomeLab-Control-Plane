import { useEffect, useState } from 'react';
import { api } from '../api/client';
import { ErrorState } from '../components/ErrorState';
import { Modal } from '../components/Modal';
import { Spinner } from '../components/Spinner';
import { useToast } from '../components/Toast';
import { useAsync } from '../lib/useAsync';
import { statusClass } from '../lib/format';
import type { DockerContainer, DockerHost } from '../api/types';

export function DockerPage() {
  const toast = useToast();
  const { data, error: errData, run } = useAsync(() => api.dockerHosts(), []);
  const [hostId, setHostId] = useState<number | null>(null);
  const [showAdd, setShowAdd] = useState(false);

  useEffect(() => {
    if (data?.hosts.length && hostId === null) setHostId(data.hosts[0]!.id);
  }, [data, hostId]);

  async function removeHost(id: number) {
    try {
      await api.deleteDockerHost(id);
      toast.ok('Docker хост удалён');
      if (hostId === id) setHostId(null);
      await run().catch(() => {});
    } catch (err) {
      toast.err(err instanceof Error ? err.message : 'Ошибка');
    }
  }

  const activeHost = data?.hosts.find((h) => h.id === hostId) ?? null;

  return (
    <div>
      <h1>Docker</h1>

      <div className="btn-row" style={{ marginBottom: 16 }}>
        <button onClick={() => setShowAdd(true)}>Добавить Docker хост</button>
      </div>

      {errData !== null && data === null ? (
        <ErrorState error={errData} onRetry={() => void run().catch(() => {})} />
      ) : data === null ? (
        <Spinner />
      ) : data.hosts.length === 0 ? (
        <div className="card muted">
          Docker хосты не настроены. Добавьте хост — поддерживаются TCP, TLS и локальный сокет.
        </div>
      ) : (
        <div className="grid cols-2">
          <div className="card">
            <div className="card-title">Хосты</div>
            <table>
              <thead>
                <tr>
                  <th>Имя</th>
                  <th>Адрес</th>
                  <th>Статус</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {data.hosts.map((h) => (
                  <tr
                    key={h.id}
                    onClick={() => setHostId(h.id)}
                    style={{ cursor: 'pointer' }}
                  >
                    <td>{h.name}</td>
                    <td className="mono small">{h.host}</td>
                    <td>
                      <span className={`badge ${h.lastError ? 'red' : h.lastOkAt ? 'green' : 'gray'}`}>
                        {h.lastError ? 'ошибка' : h.lastOkAt ? 'ок' : 'не проверен'}
                      </span>
                    </td>
                    <td className="nowrap">
                      <button
                        className="btn danger small"
                        onClick={(e) => {
                          e.stopPropagation();
                          void removeHost(h.id);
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

          {activeHost ? <HostPanel host={activeHost} /> : null}
        </div>
      )}

      {showAdd && (
        <DockerHostFormModal
          onClose={() => setShowAdd(false)}
          onSaved={(id) => {
            setShowAdd(false);
            setHostId(id);
            void run().catch(() => {});
          }}
        />
      )}
    </div>
  );
}

function HostPanel({ host }: { host: DockerHost }) {
  const { data, error, run } = useAsync(
    () => api.containers(host.id),
    [host.id],
  );
  const [logsFor, setLogsFor] = useState<DockerContainer | null>(null);

  if (error !== null && data === null) {
    return <ErrorState error={error} onRetry={() => void run().catch(() => {})} />;
  }
  if (data === null) return <Spinner />;

  return (
    <div>
      <div className="card">
        <div className="card-title">
          <span>Контейнеры · {host.name}</span>
          <button className="btn ghost small" onClick={() => void run().catch(() => {})}>Обновить</button>
        </div>
        <table>
          <thead>
            <tr>
              <th>Имя</th>
              <th>Образ</th>
              <th>Статус</th>
              <th>Порты</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {data.containers.map((c) => (
              <tr key={c.id}>
                <td className="nowrap">{c.name}</td>
                <td className="mono small">{c.image}</td>
                <td>
                  <span className={`badge ${statusClass(c.state)}`}>{c.status}</span>
                </td>
                <td className="small muted">
                  {c.ports.filter((p) => p.public > 0).map((p) => `${p.ip || '0.0.0.0'}:${p.public}→${p.private}`).join(', ') || '—'}
                </td>
                <td className="nowrap">
                  <button className="btn ghost small" onClick={() => setLogsFor(c)}>Логи</button>
                  <ActionButtons hostId={host.id} container={c} onDone={() => void run().catch(() => {})} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {logsFor && (
        <LogsModal hostId={host.id} container={logsFor} onClose={() => setLogsFor(null)} />
      )}
    </div>
  );
}

function ActionButtons({ hostId, container, onDone }: { hostId: number; container: DockerContainer; onDone: () => void }) {
  const toast = useToast();
  const running = container.state === 'running';
  const paused = container.state === 'paused';

  async function act(action: 'start' | 'stop' | 'restart' | 'pause' | 'unpause') {
    try {
      await api.containerAction(hostId, container.id, action);
      toast.ok(`Контейнер ${container.name}: ${action}`);
      onDone();
    } catch (err) {
      toast.err(err instanceof Error ? err.message : 'Ошибка');
    }
  }

  return (
    <>
      {!running && !paused && (
        <button className="btn ghost small" onClick={() => void act('start')}>▶</button>
      )}
      {running && !paused && (
        <>
          <button className="btn ghost small" onClick={() => void act('pause')}>⏸</button>
          <button className="btn ghost small" onClick={() => void act('stop')}>⏹</button>
          <button className="btn ghost small" onClick={() => void act('restart')}>⟳</button>
        </>
      )}
      {paused && <button className="btn ghost small" onClick={() => void act('unpause')}>▶</button>}
    </>
  );
}

function LogsModal({ hostId, container, onClose }: { hostId: number; container: DockerContainer; onClose: () => void }) {
  const { data, error } = useAsync(() => api.containerLogs(hostId, container.id, 500), [hostId, container.id]);
  return (
    <Modal title={`Логи: ${container.name}`} onClose={onClose}>
      {error !== null && data === null ? (
        <ErrorState error={error} />
      ) : data === null ? (
        <Spinner />
      ) : (
        <pre className="mono" style={{ maxHeight: 400, overflow: 'auto', whiteSpace: 'pre-wrap', wordBreak: 'break-all' }}>
          {data.logs || 'Пусто'}
        </pre>
      )}
    </Modal>
  );
}

function DockerHostFormModal({ onClose, onSaved }: { onClose: () => void; onSaved: (id: number) => void }) {
  const toast = useToast();
  const [name, setName] = useState('');
  const [host, setHost] = useState('');
  const [port, setPort] = useState('2375');
  const [protocol, setProtocol] = useState<'tcp' | 'tls' | 'socket'>('tcp');
  // P1.5: verify the TLS certificate chain by default; uncheck for self-signed.
  const [rejectUnauthorized, setRejectUnauthorized] = useState(true);
  const [busy, setBusy] = useState(false);

  async function save() {
    setBusy(true);
    try {
      const res = await api.createDockerHost({
        name,
        host,
        port: Number(port),
        protocol,
        ...(protocol === 'tls' ? { tlsRejectUnauthorized: rejectUnauthorized } : {}),
      });
      toast.ok('Docker хост добавлен');
      onSaved(res.host.id);
    } catch (err) {
      toast.err(err instanceof Error ? err.message : 'Ошибка');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      title="Добавить Docker хост"
      onClose={onClose}
      footer={
        <>
          <button className="btn ghost" onClick={onClose}>Отмена</button>
          <button disabled={busy || !name || !host} onClick={() => void save()}>Сохранить</button>
        </>
      }
    >
      <label>Имя *</label>
      <input value={name} onChange={(e) => setName(e.target.value)} placeholder="home-server" />
      <label>Хост * (IP или имя)</label>
      <input value={host} onChange={(e) => setHost(e.target.value)} placeholder="192.168.1.10" />
      <div className="form-row">
        <div>
          <label>Порт</label>
          <input value={port} onChange={(e) => setPort(e.target.value)} />
        </div>
        <div>
          <label>Протокол</label>
          <select value={protocol} onChange={(e) => setProtocol(e.target.value as 'tcp' | 'tls' | 'socket')}>
            <option value="tcp">TCP</option>
            <option value="tls">TLS</option>
            <option value="socket">Сокет</option>
          </select>
        </div>
      </div>
      {protocol === 'tls' && (
        <label style={{ display: 'block', marginTop: 8 }}>
          <input
            type="checkbox"
            checked={rejectUnauthorized}
            onChange={(e) => setRejectUnauthorized(e.target.checked)}
          />{' '}
          Проверять сертификат (TLS)
        </label>
      )}
      <div className="small muted" style={{ marginTop: 12 }}>
        Для TLS укажите CA, сертификат и ключ после добавления хоста. Отключите
        проверку сертификата только для самоподписанных сертификатов.
      </div>
    </Modal>
  );
}
