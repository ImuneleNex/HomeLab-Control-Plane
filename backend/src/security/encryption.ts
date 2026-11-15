import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
} from 'node:crypto';
import { getConfig } from '../config.js';

/**
 * AES-256-GCM encryption for secrets at rest (Docker TLS keys, notification
 * channel tokens, agent tokens). Master key comes from ENCRYPTION_KEY.
 */

function masterKey(): Buffer {
  const hex = getConfig().ENCRYPTION_KEY;
  return Buffer.from(hex, 'hex');
}

const ALGO = 'aes-256-gcm';
const IV_LEN = 12;

export interface EncryptedPayload {
  /** base64(iv).base64(ciphertext).base64(tag) */
  enc: string;
}

export function encryptSecret(plaintext: string): string {
  const iv = randomBytes(IV_LEN);
  const cipher = createCipheriv(ALGO, masterKey(), iv);
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [iv.toString('base64'), ct.toString('base64'), tag.toString('base64')].join('.');
}

export function decryptSecret(payload: string): string {
  const parts = payload.split('.');
  if (parts.length !== 3) throw new Error('invalid encrypted payload');
  const [ivB64, ctB64, tagB64] = parts;
  const iv = Buffer.from(ivB64!, 'base64');
  const ct = Buffer.from(ctB64!, 'base64');
  const tag = Buffer.from(tagB64!, 'base64');
  const decipher = createDecipheriv(ALGO, masterKey(), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
}

/** Encrypt a JSON object, or return '' for empty input. */
export function encryptJson(value: unknown): string {
  if (value === undefined || value === null || value === '') return '';
  return encryptSecret(JSON.stringify(value));
}

export function decryptJson<T>(payload: string): T | null {
  if (!payload) return null;
  try {
    return JSON.parse(decryptSecret(payload)) as T;
  } catch {
    return null;
  }
}
