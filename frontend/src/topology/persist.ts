/**
 * Layout persistence helpers (P1-3).
 *
 * The drag bug: `onNodesChangeHandler` read `nodes` from the render closure
 * while the state had not been updated yet, so the pre-drag position was sent
 * to the server. The fix is to take the FINAL position straight from the
 * `position` changes (the last event per node carries the drag-end
 * coordinates), and to debounce the save with a helper that can be unit-tested
 * with fake timers.
 */

export interface NodePosition {
  id: number;
  x: number;
  y: number;
}

/** A minimal shape of a xyflow NodeChange, enough for the pure helpers. */
export interface PositionChange {
  type: string;
  id?: string;
  position?: { x: number; y: number };
  dragging?: boolean;
}

/**
 * Extract the final position per moved node from a batch of node changes.
 * The LAST position event for a node wins — during a drag xyflow emits many
 * position events, and the final one carries the drag-end coordinates. Nodes
 * that are still dragging (dragging: true) are excluded so an in-flight drag
 * never persists a half-way position.
 */
export function collectFinalPositions(
  changes: PositionChange[],
  parseId: (flowId: string) => number,
): NodePosition[] {
  const byId = new Map<string, { id: number; x: number; y: number }>();
  for (const c of changes) {
    if (c.type !== 'position' || !c.position) continue;
    if (c.dragging === true) continue;
    if (!c.id) continue;
    // Last position event for this node wins.
    byId.set(c.id, {
      id: parseId(c.id),
      x: Math.round(c.position.x),
      y: Math.round(c.position.y),
    });
  }
  return [...byId.values()];
}

export interface DebouncedSaver<T> {
  /** Schedule a save with the given payload; resets any pending timer. */
  schedule(payload: T): void;
  /** Run the pending save immediately (used on unmount/flush). */
  flush(): void;
  /** Cancel any pending save without running it. */
  cancel(): void;
}

/**
 * Create a debounced saver that coalesces rapid updates (e.g. one save per
 * drag) into a single call after `delayMs` of quiet time. `flush()` runs the
 * pending payload immediately.
 */
export function createDebouncedSaver<T>(
  save: (payload: T) => void,
  delayMs: number,
): DebouncedSaver<T> {
  let timer: number | null = null;
  let pending: T | null = null;

  const clear = () => {
    if (timer !== null) {
      window.clearTimeout(timer);
      timer = null;
    }
  };

  return {
    schedule(payload: T) {
      pending = payload;
      clear();
      timer = window.setTimeout(() => {
        timer = null;
        const p = pending;
        pending = null;
        if (p !== null) save(p);
      }, delayMs);
    },
    flush() {
      clear();
      const p = pending;
      pending = null;
      if (p !== null) save(p);
    },
    cancel() {
      clear();
      pending = null;
    },
  };
}
