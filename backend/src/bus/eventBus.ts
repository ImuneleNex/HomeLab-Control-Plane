import { EventEmitter } from 'node:events';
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
  publish(event: Omit<DomainEvent, 'id' | 'createdAt'> & { createdAt?: string }): void;
  subscribe(fn: (event: DomainEvent) => void): () => void;
  close(): Promise<void>;
}

class InMemoryBus implements EventBus {
  private emitter = new EventEmitter();
  private seq = 0;

  publish(event: Parameters<EventBus['publish']>[0]): void {
    const full: DomainEvent = {
      ...event,
      id: `${Date.now().toString(36)}-${(this.seq++).toString(36)}`,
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
    this.local.publish(event);
    const full: DomainEvent = {
      ...event,
      createdAt: event.createdAt ?? new Date().toISOString(),
    };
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
