/**
 * Domain types for the alerting module. Split out of alerts.service.ts so
 * the service, its evaluator, channel delivery and mappers share one
 * definition.
 */

export type AlertSeverity = 'info' | 'warning' | 'critical';
export type AlertStatus = 'open' | 'acknowledged' | 'resolved';

export interface AlertRule {
  id: number;
  name: string;
  description: string;
  severity: AlertSeverity;
  condition: Record<string, unknown>;
  enabled: boolean;
  cooldownSeconds: number;
  throttleSeconds: number;
  createdAt: string;
  updatedAt: string;
}

export interface AlertRecord {
  id: number;
  ruleId: number | null;
  sourceType: string;
  /**
   * Polymorphic source id: numeric for device/managed_host/automation
   * sources, a string for docker container ids (hex — never numeric).
   */
  sourceId: number | string | null;
  message: string;
  severity: AlertSeverity;
  status: AlertStatus;
  firstOccurredAt: string;
  lastOccurredAt: string;
  acknowledgedAt: string | null;
  acknowledgedBy: number | null;
  resolvedAt: string | null;
  occurrenceCount: number;
  data: Record<string, unknown>;
}

export interface NotificationChannelRecord {
  id: number;
  name: string;
  type: 'telegram' | 'webhook';
  config: Record<string, unknown>;
  enabled: boolean;
}

export type ChannelType = 'telegram' | 'webhook';

export interface ChannelInput {
  name: string;
  type: ChannelType;
  config: Record<string, unknown>;
  enabled?: boolean;
}

/** P2.19: a readable notification-delivery record (was written, never read). */
export interface NotificationDelivery {
  id: number;
  alertId: number;
  channelId: number;
  channelName: string;
  channelType: string;
  status: 'sent' | 'failed';
  error: string;
  sentAt: string | null;
  alertMessage: string;
}

export interface ConditionResultItem {
  sourceType: string;
  sourceId: number | string | null;
  message: string;
  data: Record<string, unknown>;
}

export type ConditionResult = ConditionResultItem[];

/**
 * Minimal Docker client surface used by docker alert rules (P2: the real
 * dockerode `Docker` satisfies it structurally). Injectable for tests.
 */
export interface DockerClientLike {
  listContainers(options: { all: boolean }): Promise<Array<Record<string, unknown>>>;
}

export interface DockerClientsLike {
  clientFor(hostId: number): Promise<DockerClientLike>;
}
