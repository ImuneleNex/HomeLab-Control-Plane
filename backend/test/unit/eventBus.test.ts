import { describe, expect, it, vi, afterEach } from 'vitest';
import { createInMemoryBus, SelfDeliveryFilter, type DomainEvent } from '../../src/bus/eventBus.js';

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

/**
 * Regression: Redis pub/sub echoes every publish back to all subscribers,
 * including the publisher itself — local listeners used to see every event
 * twice (direct + via the Redis round trip). The SelfDeliveryFilter lets
 * RedisBus drop its own echoes while remote instances still receive them.
 */
describe('SelfDeliveryFilter (Redis echo suppression)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('recognises ids published locally and passes foreign ids through', () => {
    const filter = new SelfDeliveryFilter();
    filter.mark('evt-1');
    expect(filter.isEcho('evt-1')).toBe(true);
    // An event from ANOTHER instance must not be treated as an echo.
    expect(filter.isEcho('evt-2')).toBe(false);
    expect(filter.isEcho(undefined)).toBe(false);
    expect(filter.isEcho('')).toBe(false);
    expect(filter.isEcho(42)).toBe(false);
  });

  it('ids expire after the TTL (a re-published id is not suppressed forever)', () => {
    vi.useFakeTimers();
    const filter = new SelfDeliveryFilter(1_000);
    filter.mark('evt-1');
    expect(filter.isEcho('evt-1')).toBe(true);
    vi.advanceTimersByTime(1_500);
    expect(filter.isEcho('evt-1')).toBe(false);
  });

  it('stays bounded: oldest ids are evicted beyond the cap', () => {
    const filter = new SelfDeliveryFilter(60_000, 100);
    for (let i = 0; i < 250; i++) filter.mark(`evt-${i}`);
    expect(filter.size).toBe(100);
    // The oldest 150 ids were evicted; recent ones are still recognised.
    expect(filter.isEcho('evt-0')).toBe(false);
    expect(filter.isEcho('evt-149')).toBe(false);
    expect(filter.isEcho('evt-249')).toBe(true);
  });

  it('simulates two instances: publisher drops its echo, remote does not', () => {
    // Instance A publishes; the Redis round trip delivers the same event to
    // A's own subscriber and to B's. A's filter must drop A's echo, B has no
    // knowledge of the id and must deliver it.
    const a = new SelfDeliveryFilter();
    const b = new SelfDeliveryFilter();
    const eventId = 'shared-db-event-42'; // events carry the DB row id

    a.mark(eventId); // A publishes event 42
    // A's subscriber receives the direct delivery (already done) and the echo:
    expect(a.isEcho(eventId)).toBe(true); // echo dropped
    // B receives only the Redis delivery — never published it locally:
    expect(b.isEcho(eventId)).toBe(false); // delivered
  });
});
