import { useEffect, useRef } from 'react';

/** Polls `fn` every `intervalMs` while `enabled` is true. */
export function usePolling(fn: () => void, intervalMs: number, enabled = true): void {
  // Keep the latest callback in a ref so an inline arrow function (new identity
  // on every render) does not re-trigger the effect — otherwise the poll would
  // fire on every render and flood the API.
  const fnRef = useRef(fn);
  fnRef.current = fn;

  useEffect(() => {
    if (!enabled) return;
    fnRef.current();
    const id = setInterval(() => fnRef.current(), intervalMs);
    return () => clearInterval(id);
  }, [intervalMs, enabled]);
}
