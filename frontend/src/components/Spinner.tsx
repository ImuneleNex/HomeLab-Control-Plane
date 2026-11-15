export function Spinner({ label }: { label?: string }) {
  return (
    <div className="center" style={{ flexDirection: 'column', gap: 12 }}>
      <span className="spinner" />
      {label && <span className="muted small">{label}</span>}
    </div>
  );
}
