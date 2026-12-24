import { encryptSecret, decryptSecret } from '../../security/encryption.js';
import { assertSafeUrlShape, safeFetch, type SafeFetchInit } from '../../security/ssrf.js';
import type { AlertSeverity, ChannelInput, NotificationChannelRecord } from './alerts.types.js';

/**
 * Notification channel delivery (telegram / webhook) and channel-config
 * validation. Split out of alerts.service.ts.
 */

/** P2.16: fetch with a bounded timeout so stuck notification targets fail fast. */
const NOTIFY_TIMEOUT_MS = 5000;

async function notifyFetch(url: string, init: SafeFetchInit): Promise<Response> {
  return safeFetch(url, { ...init, signal: AbortSignal.timeout(NOTIFY_TIMEOUT_MS) });
}

export function validateChannel(channel: ChannelInput): void {
  if (!channel.name?.trim()) throw Object.assign(new Error('channel name required'), { statusCode: 400 });
  if (channel.type === 'telegram' && (!channel.config['botToken'] || !channel.config['chatId'])) {
    throw Object.assign(new Error('telegram channel requires botToken and chatId'), { statusCode: 400 });
  }
  if (channel.type === 'webhook') {
    const url = String(channel.config['url'] ?? '');
    const check = assertSafeUrlShape(url);
    if (!check.ok) throw Object.assign(new Error(`invalid webhook url: ${check.reason}`), { statusCode: 400 });
  }
}

export function decryptConfig(enc: string): Record<string, unknown> {
  if (!enc) return {};
  try {
    return JSON.parse(decryptSecret(enc));
  } catch {
    return {};
  }
}

/** Encrypt a channel config for storage at rest. */
export function encryptConfig(config: Record<string, unknown>): string {
  return encryptSecret(JSON.stringify(config));
}

/**
 * Send one message through a channel. Throws on delivery failure so the
 * caller can record a 'failed' notification row.
 */
export async function deliverToChannel(
  channel: NotificationChannelRecord,
  payload: { title: string; severity: AlertSeverity; message: string; data?: unknown },
): Promise<void> {
  if (channel.type === 'telegram') {
    const token = String(channel.config['botToken'] ?? '');
    const chatId = String(channel.config['chatId'] ?? '');
    if (!token || !chatId) throw new Error('telegram channel missing botToken/chatId');
    const text = `⚠️ *${payload.title}*\n${payload.message}`;
    // Build the URL safely: encoding the token prevents an `@`/`/` in the
    // stored secret from changing the host (SSRF via botToken).
    const telegramUrl = `https://api.telegram.org/bot${encodeURIComponent(token)}/sendMessage`;
    // P2.16: an unresponsive Telegram API must not hang the alert pipeline.
    const res = await notifyFetch(telegramUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text, parse_mode: 'Markdown' }),
    });
    if (!res.ok) throw new Error(`telegram API HTTP ${res.status}`);
    return;
  }
  if (channel.type === 'webhook') {
    const url = String(channel.config['url'] ?? '');
    // P2.16: same hard timeout for webhooks — a dead receiver is recorded as
    // 'failed' instead of blocking alert evaluation forever. safeFetch
    // re-validates the URL, pins DNS and rejects redirects.
    const res = await notifyFetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: payload.title, severity: payload.severity, message: payload.message, data: payload.data }),
    });
    if (!res.ok) throw new Error(`webhook returned HTTP ${res.status}`);
    return;
  }
  throw new Error(`unsupported channel type: ${channel.type}`);
}
