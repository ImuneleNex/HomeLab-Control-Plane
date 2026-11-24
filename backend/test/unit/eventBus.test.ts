import { describe, expect, it } from 'vitest';
import { createInMemoryBus, type DomainEvent } from '../../src/bus/eventBus.js';

/**
 * P2.30: an event must carry ONE id for everyone. The Redis bus mints a
 * single id and relies on InMemoryBus.publish preserving a supplied id —
 * otherwise local listeners, the Redis payload and remote receivers would all
 * see different ids for the same event.
 */
describe('event bus ids (P2.30)', () => {
  it('preserves a caller-supplied id end-to-end', async () => {
    const bus = createInMemoryBus();
    const seen: DomainEvent[] = [];
    const off = bus.subscribe((e) => seen.push(e));
    bus.publish({ id: 'evt-1', type: 'test', severity: 'info', sourceType: 'x', sourceId: 1, message: 'm' });
    off();
    await bus.close();
    expect(seen).toHaveLength(1);
    expect(seen[0]!.id).toBe('evt-1');
  });

  it('mints an id when the caller does not supply one', async () => {
    const bus = createInMemoryBus();
    const seen: DomainEvent[] = [];
    const off = bus.subscribe((e) => seen.push(e));
    bus.publish({ type: 'test', severity: 'info', sourceType: 'x', sourceId: 1, message: 'm' });
    off();
    await bus.close();
    expect(seen[0]!.id).toBeTruthy();
  });

  it('every subscriber sees the same single id', async () => {
    const bus = createInMemoryBus();
    const ids: string[] = [];
    const off1 = bus.subscribe((e) => ids.push(e.id!));
    const off2 = bus.subscribe((e) => ids.push(e.id!));
    bus.publish({ type: 'test', severity: 'info', sourceType: 'x', sourceId: 1, message: 'm' });
    off1();
    off2();
    await bus.close();
    expect(ids).toHaveLength(2);
    expect(ids[0]).toBe(ids[1]);
  });
});
