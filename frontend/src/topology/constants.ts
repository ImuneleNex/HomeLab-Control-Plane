import type { DeviceType } from '../api/types';

/** Human-readable Russian labels for every device category. */
export const TYPE_LABELS: Record<DeviceType, string> = {
  router: 'Маршрутизатор',
  switch: 'Коммутатор',
  firewall: 'Межсетевой экран',
  server: 'Сервер',
  nas: 'NAS',
  workstation: 'Рабочая станция',
  laptop: 'Ноутбук',
  smartphone: 'Смартфон',
  printer: 'Принтер',
  ap: 'Точка доступа',
  iot: 'IoT',
  camera: 'Камера',
  tv: 'Smart TV',
  speaker: 'Умная колонка',
  vm: 'Виртуальная машина',
  unknown: 'Неизвестное',
};

export const DEVICE_TYPES: DeviceType[] = [
  'router', 'switch', 'firewall', 'server', 'nas', 'workstation', 'laptop',
  'smartphone', 'printer', 'ap', 'iot', 'camera', 'tv', 'speaker', 'vm', 'unknown',
];

/** Node fill color per category (GitHub-dark palette). */
export const TYPE_COLORS: Record<DeviceType, string> = {
  router: '#f0883e',
  switch: '#d29922',
  firewall: '#ff7b72',
  server: '#3fb950',
  nas: '#58a6ff',
  workstation: '#bc8cff',
  laptop: '#a5d6ff',
  smartphone: '#79c0ff',
  printer: '#e6edf3',
  ap: '#39c5cf',
  iot: '#8b949e',
  camera: '#d2a8ff',
  tv: '#f0c674',
  speaker: '#c9e36a',
  vm: '#2ea043',
  unknown: '#8b949e',
};

/** Emoji glyph per category (no icon library dependency). */
export const TYPE_ICONS: Record<DeviceType, string> = {
  router: '📡',
  switch: '🔀',
  firewall: '🛡️',
  server: '🖥️',
  nas: '🗄️',
  workstation: '💻',
  laptop: '💼',
  smartphone: '📱',
  printer: '🖨️',
  ap: '📶',
  iot: '💡',
  camera: '📷',
  tv: '📺',
  speaker: '🔊',
  vm: '☁️',
  unknown: '❓',
};

export function typeColor(t: string): string {
  return TYPE_COLORS[(t as DeviceType)] ?? TYPE_COLORS.unknown!;
}

export function typeIcon(t: string): string {
  return TYPE_ICONS[(t as DeviceType)] ?? TYPE_ICONS.unknown!;
}

export function typeLabel(t: string): string {
  return TYPE_LABELS[(t as DeviceType)] ?? TYPE_LABELS.unknown!;
}

/** Status → color for node borders. */
export const STATUS_COLORS: Record<string, string> = {
  online: '#3fb950',
  offline: '#f85149',
  unknown: '#8b949e',
};

/** Human-readable link kind labels. */
export const KIND_LABELS: Record<string, string> = {
  manual: 'Ручная',
  lldp: 'LLDP',
  snmp: 'SNMP (FDB)',
};

export function kindLabel(kind: string): string {
  return KIND_LABELS[kind] ?? kind;
}

/** Export/import file extension for the topology JSON bundle. */
export const TOPOLOGY_EXPORT_MIME = 'application/json';
export const TOPOLOGY_EXPORT_EXT = 'hcp-topology.json';
