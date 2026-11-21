import { useId } from 'react';

/**
 * Tiny dependency-free SVG line chart for metric series.
 */
export function LineChart({
  points,
  height = 120,
  color = '#58a6ff',
  unit,
}: {
  points: Array<{ t: string; v: number }>;
  height?: number;
  color?: string;
  unit?: string;
}) {
  const gradId = useId();
  const width = 600;
  if (points.length < 2) {
    return (
      <div className="muted small" style={{ height, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
        Недостаточно данных
      </div>
    );
  }
  const values = points.map((p) => p.v);
  const min = Math.min(...values);
  const max = Math.max(...values);
  const span = max - min || 1;
  const pad = 8;
  const stepX = (width - pad * 2) / (points.length - 1);
  const path = points
    .map((p, i) => {
      const x = pad + i * stepX;
      const y = height - pad - ((p.v - min) / span) * (height - pad * 2);
      return `${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(' ');
  const area = `${path} L${(width - pad).toFixed(1)},${height - pad} L${pad},${height - pad} Z`;

  const last = points[points.length - 1]!.v;
  return (
    <div style={{ minWidth: 0, maxWidth: '100%' }}>
      <svg viewBox={`0 0 ${width} ${height}`} className="spark" style={{ width: '100%', height, maxWidth: '100%', display: 'block' }}>
        <defs>
          <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={color} stopOpacity="0.35" />
            <stop offset="100%" stopColor={color} stopOpacity="0.02" />
          </linearGradient>
        </defs>
        <path d={area} fill={`url(#${gradId})`} />
        <path d={path} fill="none" stroke={color} strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" />
        <circle
          cx={width - pad}
          cy={height - pad - ((last - min) / span) * (height - pad * 2)}
          r="3"
          fill={color}
        />
      </svg>
      <div className="small muted" style={{ display: 'flex', justifyContent: 'space-between' }}>
        <span>{formatTime(points[0]!.t)}</span>
        <span>
          {last.toFixed(last >= 100 ? 0 : 1)} {unit ?? ''}
        </span>
      </div>
    </div>
  );
}

function formatTime(iso: string): string {
  return new Date(iso).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}
