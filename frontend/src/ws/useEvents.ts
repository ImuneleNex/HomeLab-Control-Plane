import { useCallback, useEffect, useRef, useState } from 'react';
import { getAccessToken } from '../api/client';
import type { DomainEvent } from '../api/types';

export interface UseEventsResult {
  connected: boolean;
  lastEvent: DomainEvent | null;
  subscribe(listener: (e: DomainEvent) => void): () => void;
}

/**
 * Subscribes to real-time events over the WebSocket hub.
 * Reconnects with backoff while the token is valid.
 */
export function useEvents(): UseEventsResult {
  const [connected, setConnected] = useState(false);
  const [lastEvent, setLastEvent] = useState<DomainEvent | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const listenersRef = useRef<Set<(e: DomainEvent) => void>>(new Set());

  useEffect(() => {
    let closed = false;
    let retryMs = 1000;

    const connect = (): void => {
      const token = getAccessToken();
      if (!token) return;
      const proto = window.location.protocol === 'https:' ? 'wss' : 'ws';
      const ws = new WebSocket(`${proto}://${window.location.host}/api/ws?token=${encodeURIComponent(token)}`);
      wsRef.current = ws;

      ws.onopen = () => {
        setConnected(true);
        retryMs = 1000;
      };
      ws.onclose = () => {
        setConnected(false);
        if (closed) return;
        setTimeout(connect, retryMs);
        retryMs = Math.min(retryMs * 2, 15000);
      };
      ws.onmessage = (msg) => {
        try {
          const event = JSON.parse(msg.data as string) as DomainEvent;
          setLastEvent(event);
          listenersRef.current.forEach((fn) => fn(event));
        } catch {
          // ignore malformed frames
        }
      };
    };

    connect();
    return () => {
      closed = true;
      wsRef.current?.close();
    };
  }, []);

  const subscribe = useCallback((listener: (e: DomainEvent) => void): (() => void) => {
    listenersRef.current.add(listener);
    return () => {
      listenersRef.current.delete(listener);
    };
  }, []);

  return { connected, lastEvent, subscribe };
}
