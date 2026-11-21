import { useCallback, useEffect, useState } from 'react';
import { api } from '../api/client';
import { useToast } from '../components/Toast';
import { Spinner } from '../components/Spinner';
import { bytes, date, percent } from '../lib/format';
import type { NodeDetail, TopologyInterface } from '../api/types';
import { kindLabel, typeIcon, typeLabel } from './constants';

interface Props {
  nodeId: number;
  label: string;
  onClose: () => void;
  onChanged: () => void;
  /** Opens the node action menu (touch alternative to right-click). */
  onMenu?: () => void;
}

/** Side panel with full node details: device card, interfaces, links, history. */
export function DetailPanel({ nodeId, label, onClose, onChanged, onMenu }: Props) {
  const toast = useToast();
  const [detail, setDetail] = useState<NodeDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => {
    api
      .topologyNodeDetail(nodeId)
      .then((d) => {
        setDetail(d);
        setError(null);
      })
      .catch((err) => setError(err instanceof Error ? err.message : 'Ошибка загрузки'));
  }, [nodeId]);

  useEffect(() => {
    load();
  }, [load]);

  const saveInterface = async (i: TopologyInterface) => {
    setBusy(true);
    try {
      await api.updateTopologyInterface(i.id, { status: i.status === 'up' ? 'down' : 'up' });
      toast.ok('Статус интерфейса обновлён');
      load();
      onChanged();
    } catch (err) {
      toast.err(err instanceof Error ? err.message : 'Ошибка');
    } finally {
      setBusy(false);
    }
  };

  if (error) {
    return (
      <aside className="topo-detail">
        <div className="topo-detail-head">
          <span className="topo-detail-title">Ошибка</span>
          <span className="topo-detail-actions">
            {onMenu && (
              <button className="btn ghost small" aria-label="Действия с узлом" onClick={onMenu}>⋯</button>
            )}
            <button className="btn ghost small" aria-label="Закрыть" onClick={onClose}>✕</button>
          </span>
        </div>
        <div className="muted">{error}</div>
      </aside>
    );
  }
  if (!detail) {
    return (
      <aside className="topo-detail">
        <div className="topo-detail-head">
          <span className="topo-detail-title">{label}</span>
          <span className="topo-detail-actions">
            {onMenu && (
              <button className="btn ghost small" aria-label="Действия с узлом" onClick={onMenu}>⋯</button>
            )}
            <button className="btn ghost small" aria-label="Закрыть" onClick={onClose}>✕</button>
          </span>
        </div>
        <Spinner label="Загрузка…" />
      </aside>
    );
  }

  const d = detail.node.device;
  const m = detail.metrics;

  return (
    <aside className="topo-detail">
      <div className="topo-detail-head">
        <span className="topo-detail-title">
          {typeIcon(detail.node.nodeType)} {label}
        </span>
        <span className="topo-detail-actions">
          {onMenu && (
            <button className="btn ghost small" aria-label="Действия с узлом" onClick={onMenu}>⋯</button>
          )}
          <button className="btn ghost small" aria-label="Закрыть" onClick={onClose}>✕</button>
        </span>
      </div>

      {d && (
        <div className="card" style={{ padding: 12 }}>
          <div className="card-title">Устройство</div>
          <div className="kv">
            <span>Тип</span><span>{typeLabel(d.deviceType)}</span>
            <span>IP</span><span className="mono">{d.ip || '—'}</span>
            <span>MAC</span><span className="mono">{d.mac || '—'}</span>
            <span>Вендор</span><span>{d.vendor || '—'}</span>
            <span>Модель</span><span>{d.model || '—'}</span>
            <span>ОС</span><span>{d.os || '—'}</span>
            <span>Подсеть</span><span className="mono">{d.subnet || '—'}</span>
            <span>Статус</span>
            <span>
              <span className={`badge ${d.status === 'online' ? 'green' : d.status === 'offline' ? 'red' : 'yellow'}`}>
                {d.status === 'online' ? 'онлайн' : d.status === 'offline' ? 'офлайн' : 'неизвестно'}
              </span>
            </span>
          </div>
          {d.typeSource !== 'manual' && d.typeSource !== 'unknown' && (
            <div className="small muted" style={{ marginTop: 8 }}>
              Классификация: {d.typeSource} · уверенность {percent(d.typeConfidence * 100, 0)}
            </div>
          )}
        </div>
      )}

      {m && (
        <div className="card" style={{ padding: 12, marginTop: 8 }}>
          <div className="card-title">Метрики</div>
          <div className="kv">
            <span>CPU</span><span>{percent(m.cpu)}</span>
            <span>Память</span><span>{percent(m.memUsagePercent)} ({m.memUsedBytes != null && m.memTotalBytes ? `${bytes(m.memUsedBytes)} / ${bytes(m.memTotalBytes)}` : '—'})</span>
            <span>Сеть RX</span><span>{m.netRxBytesPerSec != null ? `${bytes(m.netRxBytesPerSec)}/с` : '—'}</span>
            <span>Сеть TX</span><span>{m.netTxBytesPerSec != null ? `${bytes(m.netTxBytesPerSec)}/с` : '—'}</span>
            <span>Аптайм</span><span>{m.uptimeSeconds != null ? `${Math.floor(m.uptimeSeconds / 3600)} ч` : '—'}</span>
            <span>Темп.</span><span>{m.tempCelsius != null ? `${Math.round(m.tempCelsius)}°C` : '—'}</span>
          </div>
        </div>
      )}

      <div className="card" style={{ padding: 12, marginTop: 8 }}>
        <div className="card-title">Интерфейсы ({detail.interfaces.length})</div>
        {detail.interfaces.length === 0 ? (
          <div className="small muted">Интерфейсов не найдено</div>
        ) : (
          <table className="topo-table">
            <thead>
              <tr><th>Имя</th><th>MAC</th><th>IP</th><th>Скор.</th><th>VLAN</th><th>Статус</th></tr>
            </thead>
            <tbody>
              {detail.interfaces.map((i) => (
                <tr key={i.id}>
                  <td>{i.name}</td>
                  <td className="mono small">{i.mac || '—'}</td>
                  <td className="mono small">{i.ip || '—'}</td>
                  <td className="small">{i.speedMbps != null ? `${i.speedMbps} Мб` : '—'}</td>
                  <td className="small">{i.vlanId ?? '—'}</td>
                  <td>
                    <button
                      className={`btn tiny ${i.status === 'up' ? 'green' : 'red'}`}
                      disabled={busy}
                      onClick={() => void saveInterface(i)}
                      title="Переключить статус"
                    >
                      {i.status}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      <div className="card" style={{ padding: 12, marginTop: 8 }}>
        <div className="card-title">Связи ({detail.connections.length})</div>
        {detail.connections.length === 0 ? (
          <div className="small muted">Связей нет</div>
        ) : (
          <ul className="topo-links">
            {detail.connections.map((c) => (
              <li key={c.edge.id}>
                <span className="topo-link-peer">{c.peer.label}</span>
                <span className="small muted">
                  {c.edge.sourceInterface || c.edge.targetInterface
                    ? ` · ${c.edge.sourceInterface || '—'} ↔ ${c.edge.targetInterface || '—'}`
                    : ''}
                  {c.edge.speedMbps != null ? ` · ${c.edge.speedMbps} Мб` : ''}
                </span>
                <span className={`badge ${c.edge.kind === 'manual' ? 'yellow' : 'blue'}`}>
                  {kindLabel(c.edge.kind)}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="card" style={{ padding: 12, marginTop: 8 }}>
        <div className="card-title">История</div>
        {detail.history.length === 0 ? (
          <div className="small muted">Изменений нет</div>
        ) : (
          <ul className="topo-history">
            {detail.history.slice(0, 20).map((h) => (
              <li key={h.id}>
                <span className="mono small">{h.field}</span>
                <span className="small muted">: {h.oldValue || '∅'} → {h.newValue || '∅'}</span>
                <span className="small muted"> · {date(h.changedAt)}</span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </aside>
  );
}
