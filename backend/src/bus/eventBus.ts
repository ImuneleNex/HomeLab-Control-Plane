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

/** Redis-backed bus (multi-instance). Lazy so the `redis` dep is only needed when REDIS_URL is set. */
class RedisBus implements EventBus {
  private pub: import('redis').RedisClientType | null = null;
  private sub: import('redis').RedisClientType | null = null;
  private local = new InMemoryBus();
  private channel = 'homelab:events';
  private listeners = 0;

  async init(url: string): Promise<void> {
    const redis = await import('redis');
    this.pub = redis.createClient({ url });
    this.sub = redis.createClient({ url });
    await Promise.all([this.pub.connect(), this.sub.connect()]);
    await this.sub.subscribe(this.channel, (message) => {
      try {
        this.local.publish(JSON.parse(message));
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
