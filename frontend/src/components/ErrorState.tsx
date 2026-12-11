/**
 * Load-failure surface for useAsync-driven pages.
 *
 * Pages used to render an eternal <Spinner/> whenever the primary fetch
 * failed — useAsync exposes `error`, but no page read it, so a backend
 * restart looked like a hanging page: no explanation, no retry (pages
 * without polling never recovered at all).
 */
export function ErrorState({
  error,
  onRetry,
  label = 'Ошибка загрузки',
}: {
  error: string;
  onRetry?: () => void;
  label?: string;
}) {
  return (
    <div className="card" style={{ borderColor: 'var(--red)' }}>
      <div style={{ color: 'var(--red)', marginBottom: onRetry ? 10 : 0 }}>
        <strong>{label}:</strong> {error}
      </div>
      {onRetry && (
        <button className="btn ghost small" onClick={onRetry}>
          Повторить
        </button>
      )}
    </div>
  );
}
