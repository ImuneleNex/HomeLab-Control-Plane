import { useRef, useState } from 'react';
import { useToast } from '../components/Toast';
import { DEVICE_TYPES, TYPE_LABELS } from './constants';
import type { ExportFormat } from './export';

export interface TopologyFilters {
  types: string[]; // empty = all
  statuses: string[]; // empty = all
  search: string;
  subnet: string;
  groupId: number | null;
}

export const DEFAULT_FILTERS: TopologyFilters = {
  types: [],
  statuses: [],
  search: '',
  subnet: '',
  groupId: null,
};

export const STATUS_OPTIONS = [
  { value: 'online', label: 'Онлайн' },
  { value: 'offline', label: 'Офлайн' },
  { value: 'unknown', label: 'Неизвестно' },
];

interface Props {
  filters: TopologyFilters;
  onFilters: (f: TopologyFilters) => void;
  subnets: string[];
  groups: Array<{ id: number; name: string }>;
  canWrite: boolean;
  layoutBusy: boolean;
  discovering: boolean;
  importing: boolean;
  hiddenCount: number;
  onShowHidden: () => void;
  onLayout: (kind: 'hierarchical' | 'force' | 'circular' | 'manual') => void;
  onDiscover: () => void;
  onExport: (format: ExportFormat) => void;
  onImport: (text: string) => void;
}

function toggle(list: string[], value: string): string[] {
  return list.includes(value) ? list.filter((v) => v !== value) : [...list, value];
}

/** Top toolbar: filters, layout actions, discovery, export/import. */
export function Toolbar({
  filters,
  onFilters,
  subnets,
  groups,
  canWrite,
  layoutBusy,
  discovering,
  importing,
  hiddenCount,
  onShowHidden,
  onLayout,
  onDiscover,
  onExport,
  onImport,
}: Props) {
  const toast = useToast();
  const fileRef = useRef<HTMLInputElement>(null);

  // On phones the filter/layout/export rows collapse behind a «Фильтры» toggle
  // (CSS shows the button and hides the rows unless `topo-filters-open`).
  const [filtersOpen, setFiltersOpen] = useState(false);
  const activeFilterCount =
    (filters.types.length > 0 ? 1 : 0) +
    (filters.statuses.length > 0 ? 1 : 0) +
    (filters.subnet ? 1 : 0) +
    (filters.groupId !== null ? 1 : 0) +
    (filters.search.trim() ? 1 : 0);

  const pickImport = (file: File | undefined) => {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      // The page owns the import flow (validation + batch POST) and shows the
      // success/error toasts itself — just forward the text here.
      const text = String(reader.result ?? '');
      onImport(text);
    };
    reader.onerror = () => toast.err('Не удалось прочитать файл');
    reader.readAsText(file);
  };

  return (
    <div className={`topo-toolbar${filtersOpen ? ' topo-filters-open' : ''}`}>
      <div className="topo-toolbar-row">
        <input
          className="topo-search"
          placeholder="Поиск по имени / IP…"
          value={filters.search}
          onChange={(e) => onFilters({ ...filters, search: e.target.value })}
        />
        <button
          type="button"
          className="topo-filters-toggle btn ghost"
          aria-expanded={filtersOpen}
          aria-controls="topo-filters-panel"
          onClick={() => setFiltersOpen((o) => !o)}
        >
          Фильтры{activeFilterCount > 0 ? ` (${activeFilterCount})` : ''}
        </button>
        {canWrite && (
          <button
            className="btn ghost small"
            onClick={onDiscover}
            disabled={discovering}
            title="Обнаружить связи по LLDP и Bridge MIB (SNMP)"
          >
            {discovering ? '⏳ Поиск…' : '🔍 Связи (LLDP)'}
          </button>
        )}
        {hiddenCount > 0 && (
          <button className="btn ghost small" onClick={onShowHidden} title="Скрытые узлы устройств">
            🙈 Скрытые ({hiddenCount})
          </button>
        )}
      </div>

      <div id="topo-filters-panel" className="topo-toolbar-collapsible">
        <div className="topo-toolbar-row">
          <select
            value={filters.subnet}
            onChange={(e) => onFilters({ ...filters, subnet: e.target.value })}
            title="Фильтр по подсети"
          >
            <option value="">Все подсети</option>
            {subnets.map((s) => (
              <option key={s} value={s}>{s}</option>
            ))}
          </select>
          <select
            value={filters.groupId ?? ''}
            onChange={(e) => onFilters({ ...filters, groupId: e.target.value ? Number(e.target.value) : null })}
            title="Фильтр по группе"
          >
            <option value="">Все группы</option>
            {groups.map((g) => (
              <option key={g.id} value={g.id}>{g.name}</option>
            ))}
          </select>
        </div>
        <div className="topo-toolbar-row topo-filter-row">
          <span className="topo-filter-label">Тип:</span>
          {DEVICE_TYPES.map((t) => (
            <button
              key={t}
              className={`topo-chip${filters.types.includes(t) ? ' active' : ''}`}
              onClick={() => onFilters({ ...filters, types: toggle(filters.types, t) })}
            >
              {TYPE_LABELS[t]}
            </button>
          ))}
          <span className="topo-filter-label" style={{ marginLeft: 8 }}>Статус:</span>
          {STATUS_OPTIONS.map((s) => (
            <button
              key={s.value}
              className={`topo-chip${filters.statuses.includes(s.value) ? ' active' : ''}`}
              onClick={() => onFilters({ ...filters, statuses: toggle(filters.statuses, s.value) })}
            >
              {s.label}
            </button>
          ))}
        </div>

        <div className="topo-toolbar-row topo-actions">
          <span className="topo-filter-label">Раскладка:</span>
          {/* P4.4: auto layouts persist positions — hidden for viewers; the
              manual toggle stays (viewers can rearrange locally, same as drag). */}
          {(['hierarchical', 'force', 'circular', 'manual'] as const)
            .filter((kind) => canWrite || kind === 'manual')
            .map((kind) => (
              <button key={kind} className="btn tiny ghost" disabled={layoutBusy} onClick={() => onLayout(kind)}>
                {kind === 'hierarchical' ? 'Иерархич.' : kind === 'force' ? 'Силовая' : kind === 'circular' ? 'Круговая' : 'Ручная'}
              </button>
            ))}
          <span className="topo-divider" />
          <button className="btn tiny ghost" onClick={() => onExport('png')}>PNG</button>
          <button className="btn tiny ghost" onClick={() => onExport('svg')}>SVG</button>
          <button className="btn tiny ghost" onClick={() => onExport('json')}>JSON</button>
          <button className="btn tiny ghost" onClick={() => onExport('graphml')}>GraphML</button>
          {canWrite && (
            <button className="btn tiny" disabled={importing} onClick={() => fileRef.current?.click()}>
              {importing ? 'Импорт…' : 'Импорт JSON'}
            </button>
          )}
          <input
            ref={fileRef}
            type="file"
            accept="application/json"
            style={{ display: 'none' }}
            onChange={(e) => {
              pickImport(e.target.files?.[0]);
              e.target.value = '';
            }}
          />
        </div>
      </div>
    </div>
  );
}
