import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import {
  collectFinalPositions,
  createDebouncedSaver,
  type PositionChange,
} from './persist';

const parseId = (flowId: string) => Number(flowId.replace('n-', ''));

describe('collectFinalPositions (P1-3)', () => {
  it('takes the LAST position event for a node', () => {
    const changes: PositionChange[] = [
      { type: 'position', id: 'n-2', position: { x: 100, y: 100 }, dragging: true },
      { type: 'position', id: 'n-2', position: { x: 200, y: 50 }, dragging: true },
      { type: 'position', id: 'n-2', position: { x: 345.644, y: 82.233 }, dragging: false },
    ];
    expect(collectFinalPositions(changes, parseId)).toEqual([{ id: 2, x: 346, y: 82 }]);
  });

  it('never persists a half-way drag position (dragging: true excluded)', () => {
    const changes: PositionChange[] = [
      { type: 'position', id: 'n-5', position: { x: 10, y: 10 }, dragging: true },
    ];
    expect(collectFinalPositions(changes, parseId)).toEqual([]);
  });

  it('collects several moved nodes from one batch (multi-select)', () => {
    const changes: PositionChange[] = [
      { type: 'position', id: 'n-1', position: { x: 10, y: 20 }, dragging: false },
      { type: 'position', id: 'n-2', position: { x: 30, y: 40 }, dragging: false },
      { type: 'position', id: 'n-3', position: { x: 50, y: 60 }, dragging: false },
    ];
    const positions = collectFinalPositions(changes, parseId);
    expect(positions).toHaveLength(3);
    expect(positions.find((p) => p.id === 2)).toEqual({ id: 2, x: 30, y: 40 });
  });

  it('ignores non-position changes and events without an id', () => {
    const changes: PositionChange[] = [
      { type: 'remove', id: 'n-1' },
      { type: 'position', position: { x: 1, y: 2 } }, // no id
      { type: 'dimensions', id: 'n-9', position: { x: 3, y: 4 } }, // not 'position'
    ];
    expect(collectFinalPositions(changes, parseId)).toEqual([]);
  });
});

describe('createDebouncedSaver', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('saves the payload after the delay', () => {
    const save = vi.fn();
    const saver = createDebouncedSaver(save, 800);
    saver.schedule([{ id: 1, x: 5, y: 6 }]);
    expect(save).not.toHaveBeenCalled();
    vi.advanceTimersByTime(799);
    expect(save).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(save).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledWith([{ id: 1, x: 5, y: 6 }]);
  });

  it('coalesces rapid schedules into a single save with the LAST payload', () => {
    const save = vi.fn();
    const saver = createDebouncedSaver(save, 800);
    saver.schedule([{ id: 1, x: 0, y: 0 }]);
    vi.advanceTimersByTime(400);
    saver.schedule([{ id: 1, x: 100, y: 100 }]);
    vi.advanceTimersByTime(400);
    saver.schedule([{ id: 1, x: 200, y: 200 }]);
    vi.advanceTimersByTime(800);
    expect(save).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledWith([{ id: 1, x: 200, y: 200 }]);
  });

  it('flush runs the pending payload immediately', () => {
    const save = vi.fn();
    const saver = createDebouncedSaver(save, 800);
    saver.schedule([{ id: 3, x: 9, y: 9 }]);
    saver.flush();
    expect(save).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledWith([{ id: 3, x: 9, y: 9 }]);
  });

  it('cancel drops the pending payload', () => {
    const save = vi.fn();
    const saver = createDebouncedSaver(save, 800);
    saver.schedule([{ id: 3, x: 9, y: 9 }]);
    saver.cancel();
    vi.advanceTimersByTime(5000);
    expect(save).not.toHaveBeenCalled();
  });
});
