import { useState } from 'react';
import { api } from '../api/client';
import { ErrorState } from '../components/ErrorState';
import { Modal } from '../components/Modal';
import { Spinner } from '../components/Spinner';
import { useToast } from '../components/Toast';
import { useAsync } from '../lib/useAsync';
import { usePolling } from '../lib/usePolling';
import { fromNow, statusClass } from '../lib/format';
import type { Device, DeviceType } from '../api/types';

const DEVICE_TYPES: DeviceType[] = [
  'router', 'switch', 'firewall', 'server', 'nas', 'workstation',
  'laptop', 'smartphone', 'printer', 'ap', 'iot', 'camera', 'tv', 'speaker',
  'vm', 'unknown',
];

const POLL = 20000;

export function DevicesPage() {
  const toast = useToast();
  const { data, error: errData, run } = useAsync(() => api.devices({ limit: 500 }), []);
  const { data: caps, run: reloadCaps } = useAsync(() => api.discoveryCapabilities(), []);
  const [showForm, setShowForm] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [runs, setRuns] = useState<Awaited<ReturnType<typeof api.discoveryRuns>>['runs']>([]);

  usePolling(() => {
    void run().catch(() => {});
    void reloadCaps().catch(() => {});
    void api
      .discoveryRuns(10)
      .then((r) => setRuns(r.runs))
      .catch(() => {});
  }, POLL);

  async function startScan() {
    setScanning(true);
    try {
      await api.startScan();
      toast.ok('Сканирование сети запущено');
      await run().catch(() => {});
    } catch (err) {
      toast.err(err instanceof Error ? err.message : 'Ошибка');
    } finally {
      setScanning(false);
    }
  }

  return (
    <div>
      <h1>Устройства</h1>

      <div className="btn-row" style={{ marginBottom: 16 }}>
        <button onClick={() => setShowForm(true)}>Добавить устройство</button>
        <button
          className="btn ghost"
          onClick={startScan}
          // Disable only when capabilities LOADED and say ping is unavailable.
          // A failed caps fetch must not lock the button forever — the scan
          // endpoint reports its own errors.
          disabled={scanning || (caps !== null && !caps.ping)}
        >
          {scanning ? 'Сканирование…' : 'Сканировать сеть'}
        </button>
      </div>

      {runs.length > 0 && (
        <div className="card" style={{ marginBottom: 16 }}>
          <div className="card-title">Последние сканирования</div>
          <table>
            <thead>
              <tr>
                <th>Подсеть</th>
                <th>Статус</th>
                <th>Найдено</th>
                <th>Ошибка</th>
                <th>Начато</th>
              </tr>
            </thead>
            <tbody>
              {runs.map((r) => (
                <tr key={r.id}>
                  <td className="mono">{r.subnet}</td>
                  <td>
                    <span className={`badge ${r.status === 'completed' ? 'green' : r.status === 'failed' ? 'red' : 'yellow'}`}>
                      {r.status === 'completed' ? 'завершено' : r.status === 'failed' ? 'ошибка' : 'идёт'}
                    </span>
                  </td>
                  <td>{r.foundCount}</td>
                  <td className="small muted">{r.error || '—'}</td>
                  <td className="small muted">{fromNow(r.startedAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {errData !== null && data === null ? (
        <ErrorState error={errData} onRetry={() => void run().catch(() => {})} />
      ) : data === null ? (
        <Spinner label="Загрузка устройств…" />
      ) : data.devices.length === 0 ? (
        <div className="card muted">
          Устройств пока нет. Добавьте вручную или запустите сканирование сети.
        </div>
      ) : (
        <div className="card">
          <table>
            <thead>
              <tr>
                <th>Имя</th>
                <th>IP</th>
                <th>MAC</th>
                <th>Вендор</th>
                <th>Тип</th>
                <th>Статус</th>
                <th>Последний раз</th>
              </tr>
            </thead>
            <tbody>
              {data.devices.map((d) => (
                <DeviceRow key={d.id} device={d} onChanged={() => void run().catch(() => {})} />
              ))}
            </tbody>
          </table>
        </div>
      )}

      {showForm && (
        <DeviceFormModal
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

function DeviceRow({ device, onChanged }: { device: Device; onChanged: () => void }) {
  const toast = useToast();
  const [confirming, setConfirming] = useState(false);
  const [busyType, setBusyType] = useState(false);

  async function remove() {
    try {
      await api.deleteDevice(device.id);
      toast.ok(`Устройство «${device.name}» удалено`);
      onChanged();
    } catch (err) {
      toast.err(err instanceof Error ? err.message : 'Ошибка');
    }
  }

  async function changeType(next: DeviceType) {
    if (next === device.deviceType) return;
    setBusyType(true);
    try {
      await api.updateDevice(device.id, { deviceType: next });
      toast.ok(`Тип устройства обновлён: ${next}`);
      onChanged();
    } catch (err) {
      toast.err(err instanceof Error ? err.message : 'Ошибка');
    } finally {
      setBusyType(false);
    }
  }

  return (
    <tr>
      <td>{device.name || device.hostname || '—'}</td>
      <td className="mono">{device.ip}</td>
      <td className="mono muted">{device.mac || '—'}</td>
      <td className="small">{device.vendor || '—'}</td>
      <td className="small">
        <select
          className="device-type-select"
          value={device.deviceType}
          disabled={busyType}
          title="Сменить тип устройства"
          onChange={(e) => void changeType(e.target.value as DeviceType)}
        >
          {DEVICE_TYPES.map((t) => (
            <option key={t} value={t}>{t}</option>
          ))}
        </select>
      </td>
      <td>
        <span className={`badge ${statusClass(device.status)}`}>
          {device.status === 'online' ? 'онлайн' : device.status === 'offline' ? 'офлайн' : 'неизвестно'}
        </span>
      </td>
      <td className="small muted">{fromNow(device.lastSeenAt)}</td>
      <td className="nowrap">
        {confirming ? (
          <span className="btn-row">
            <button className="btn danger small" onClick={() => void remove()}>Да</button>
            <button className="btn ghost small" onClick={() => setConfirming(false)}>Нет</button>
          </span>
        ) : (
          <button className="btn ghost small" onClick={() => setConfirming(true)}>Удалить</button>
        )}
      </td>
    </tr>
  );
}

function DeviceFormModal({ onClose, onSaved }: { onClose: () => void; onSaved: () => void }) {
  const toast = useToast();
  const [name, setName] = useState('');
  const [ip, setIp] = useState('');
  const [mac, setMac] = useState('');
  const [deviceType, setDeviceType] = useState<DeviceType>('unknown');
  const [busy, setBusy] = useState(false);

  async function save() {
    setBusy(true);
    try {
      await api.createDevice({
        name: name || undefined,
        ip,
        mac: mac || undefined,
        deviceType,
      });
      toast.ok('Устройство добавлено');
      onSaved();
    } catch (err) {
      toast.err(err instanceof Error ? err.message : 'Ошибка');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      title="Добавить устройство"
      onClose={onClose}
      footer={
        <>
          <button className="btn ghost" onClick={onClose}>Отмена</button>
          <button disabled={busy || !ip} onClick={() => void save()}>Сохранить</button>
        </>
      }
    >
      <label>Имя</label>
      <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Например: NAS" />
      <label>IP-адрес *</label>
      <input value={ip} onChange={(e) => setIp(e.target.value)} placeholder="192.168.1.50" />
      <label>MAC (для определения вендора)</label>
      <input value={mac} onChange={(e) => setMac(e.target.value)} placeholder="DC:A6:32:11:22:33" />
      <label>Тип</label>
      <select value={deviceType} onChange={(e) => setDeviceType(e.target.value as DeviceType)}>
        {DEVICE_TYPES.map((t) => (
          <option key={t} value={t}>{t}</option>
        ))}
      </select>
    </Modal>
  );
}
