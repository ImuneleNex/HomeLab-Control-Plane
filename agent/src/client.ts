import type { MetricSample, StorageSnapshot } from './metrics.js';
import type { AgentConfig } from './config.js';

export interface AgentPayload {
  hostname: string;
  platform: string;
  arch: string;
  agentVersion: string;
  metrics: MetricSample[];
  storage?: StorageSnapshot;
}

export interface AgentResponse {
  ok: boolean;
  intervalMs?: number;
  serverTime?: string;
}

/** Small promise-based HTTP client with retries, used to talk to the backend. */
export class ApiClient {
  constructor(private cfg: AgentConfig) {}

  private async request(path: string, body: unknown): Promise<AgentResponse> {
    let lastError: Error | undefined;
    for (let attempt = 0; attempt <= this.cfg.retries; attempt++) {
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), this.cfg.timeoutMs);
        try {
          const res = await fetch(`${this.cfg.serverUrl}${path}`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${this.cfg.token}`,
            },
            body: JSON.stringify(body),
            signal: controller.signal,
          });
          if (!res.ok) {
            const text = await res.text().catch(() => '');
            throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`);
          }
          return (await res.json()) as AgentResponse;
        } finally {
          clearTimeout(timer);
        }
      } catch (err) {
        lastError = err instanceof Error ? err : new Error(String(err));
        if (attempt < this.cfg.retries) {
          await delay(1000 * (attempt + 1));
        }
      }
    }
    throw lastError ?? new Error('request failed');
  }

  /** POST a metrics snapshot. */
  async postMetrics(payload: AgentPayload): Promise<AgentResponse> {
    return this.request('/api/agent/metrics', payload);
  }

  /** POST a control-plane event (e.g. agent started / degraded). */
  async postEvent(severity: 'info' | 'warning' | 'critical', message: string, data?: Record<string, unknown>): Promise<void> {
    await this.request('/api/agent/events', { type: 'agent.event', severity, message, data });
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
