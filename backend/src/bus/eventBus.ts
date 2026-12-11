import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { getConfig } from '../config.js';
import { logger } from '../logger.js';

export type Severity = 'info' | 'warning' | 'critical';

export interface DomainEvent {
  id?: string;
  type: string;
  severity: Severity;
  sourceType: string;
  sourceId: string | number;
  message: string;
  data?: Record<string, unknown>;
  createdAt: string;
}

/**
 * Pub/Sub event bus. In-process by default; optionally backed by Redis so
 * multiple backend instances share events.
 */
export interface EventBus {
  /**
   * P2.30: an optional `id` may be supplied by the caller. When present it is
   * preserved end-to-end — the Redis bus relies on this to ship the SAME id
   * locally and over the wire (previously two different ids were generated).
   */
  publish(event: Omit<DomainEvent, 'createdAt'> & { createdAt?: string }): void;
  subscribe(fn: (event: DomainEvent) => void): () => void;
  close(): Promise<void>;
}

class InMemoryBus implements EventBus {
  private emitter = new EventEmitter();
  private seq = 0;

  publish(event: Parameters<EventBus['publish']>[0]): void {
    const full: DomainEvent = {
      ...event,
      // P2.30: keep a caller-supplied id (the Redis bus generates one and
      // passes it through) — only mint a fresh id when none is given.
      id: event.id ?? `${Date.now().toString(36)}-${(this.seq++).toString(36)}`,
      createdAt: event.createdAt ?? new Date().toISOString(),
    };
    this.emitter.emit('event', full);
  }

  subscribe(fn: (event: DomainEvent) => void): () => void {
    this.emitter.on('event', fn);
    return () => this.emitter.off('event', fn);
  }

  async close(): Promise<void> {
    this.emitter.removeAllListeners();
  }
}

/**
 * Redis pub/sub echoes every publish back to ALL subscribers of the channel,
 * including the subscriber of the instance that published it. Without a
 * filter, local listeners (WS hub, automation engine, alert evaluator) saw
 * every event TWICE: once directly from `publish()` and once via the Redis
 * round trip. `SelfDeliveryFilter` remembers the ids this instance published
 * and drops the matching echoes; other instances (which never published the
 * id) still receive it.
 */
export class SelfDeliveryFilter {
  private seen = new Map<string, number>(); // id → publishedAt (ms)
  constructor(
    private readonly ttlMs = 60_000,
    private readonly maxEntries = 5_000,
  ) {}

  /** Record an id published by THIS instance. */
  mark(id: string): void {
    this.seen.set(id, Date.now());
    // Map iterates in insertion order — drop the oldest entries beyond the cap.
    if (this.seen.size > this.maxEntries) {
      for (const key of this.seen.keys()) {
        if (this.seen.size <= this.maxEntries) break;
        this.seen.delete(key);
      }
    }
  }

  /** True when `id` was published locally (an echo to drop). */
  isEcho(id: unknown): boolean {
    if (typeof id !== 'string' || !id) return false;
    const at = this.seen.get(id);
    if (at === undefined) return false;
    if (Date.now() - at > this.ttlMs) {
      this.seen.delete(id);
      return false;
    }
    return true;
  }

  get size(): number {
    return this.seen.size;
  }

  clear(): void {
    this.seen.clear();
  }
}

/** Redis-backed bus (multi-instance). Lazy so the `redis` dep is only needed when REDIS_URL is set. */
class RedisBus implements EventBus {
  private pub: import('redis').RedisClientType | null = null;
  private sub: import('redis').RedisClientType | null = null;
  private local = new InMemoryBus();
  private channel = 'homelab:events';
  private listeners = 0;
  private selfDelivery = new SelfDeliveryFilter();

  async init(url: string): Promise<void> {
    const redis = await import('redis');
    this.pub = redis.createClient({ url });
    this.sub = redis.createClient({ url });
    await Promise.all([this.pub.connect(), this.sub.connect()]);
    await this.sub.subscribe(this.channel, (message) => {
      try {
        const parsed = JSON.parse(message);
        // Drop our own events echoed back by Redis (they were already
        // delivered locally in publish()).
        if (this.selfDelivery.isEcho(parsed?.id)) return;
        this.local.publish(parsed);
      } catch {
        /* ignore malformed */
      }
    });
  }

  publish(event: Parameters<EventBus['publish']>[0]): void {
    // P2.30: mint ONE id per event (UUID — unique across instances) and ship
    // the same full event locally and over Redis. Receivers keep the id they
    // receive (InMemoryBus.publish preserves a supplied id), so every instance
    // agrees on the id. Previously the local bus minted its own id and the
    // Redis payload carried a different one (receivers minted yet another).
    const full: DomainEvent = {
      ...event,
      id: event.id ?? randomUUID(),
      createdAt: event.createdAt ?? new Date().toISOString(),
    };
    // Remember the id BEFORE publishing so the Redis echo is recognisable.
    this.selfDelivery.mark(full.id!);
    this.local.publish(full);
    this.pub?.publish(this.channel, JSON.stringify(full)).catch(() => undefined);
  }

  subscribe(fn: (event: DomainEvent) => void): () => void {
    this.listeners++;
    const off = this.local.subscribe(fn);
    return () => {
      this.listeners--;
      off();
    };
  }

  async close(): Promise<void> {
    await this.pub?.quit();
    await this.sub?.quit();
    await this.local.close();
  }
}

let instance: EventBus | null = null;

export async function getEventBus(): Promise<EventBus> {
  if (instance) return instance;
  const cfg = getConfig();
  if (cfg.REDIS_URL) {
    const bus = new RedisBus();
    await bus.init(cfg.REDIS_URL);
    instance = bus;
    logger.info('event bus: redis');
  } else {
    instance = new InMemoryBus();
    logger.info('event bus: in-memory');
  }
  return instance;
}

/** Fresh in-memory bus for tests / isolated contexts. */
export function createInMemoryBus(): EventBus {
  return new InMemoryBus();
}
