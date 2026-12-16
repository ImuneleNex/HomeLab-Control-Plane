import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { createTestApp, registerUser, type TestApp, type TestUser } from '../helpers/testApp.js';

describe('websocket hub auth (P1.7)', () => {
  let t: TestApp;
  let user: TestUser;

  beforeAll(async () => {
    t = await createTestApp();
    user = await registerUser(t.app, 'wsuser');
  });

  afterAll(async () => {
    await t.close();
  });

  it('authenticates via the first auth message', async () => {
    const ws = await t.app.injectWS('/api/ws');
    const connected = new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timed out waiting for ws.connected')), 5000);
      ws.on('message', (data) => {
        clearTimeout(timer);
        resolve(data.toString());
      });
    });
    await new Promise((r) => setTimeout(r, 50));
    ws.send(JSON.stringify({ type: 'auth', token: user.accessToken }));
    const msg = await connected;
    expect((JSON.parse(msg) as { type: string }).type).toBe('ws.connected');
    ws.close();
  });

  it('rejects a connection that never sends a valid auth message', async () => {
    const ws = await t.app.injectWS('/api/ws');
    const closed = new Promise<number>((resolve) => ws.on('close', (code) => resolve(code)));
    await new Promise((r) => setTimeout(r, 50));
    ws.send(JSON.stringify({ type: 'ping' }));
    const code = await closed;
    expect(code).toBe(4401);
  });

  it('rejects an invalid token in the auth message', async () => {
    const ws = await t.app.injectWS('/api/ws');
    const closed = new Promise<number>((resolve) => ws.on('close', (code) => resolve(code)));
    await new Promise((r) => setTimeout(r, 50));
    ws.send(JSON.stringify({ type: 'auth', token: 'not.a.jwt' }));
    const code = await closed;
    expect(code).toBe(4401);
  });

  it('ignores access tokens passed in the URL query', async () => {
    const ws = await t.app.injectWS(`/api/ws?token=${encodeURIComponent(user.accessToken)}`);
    const closed = new Promise<number>((resolve) => ws.on('close', (code) => resolve(code)));
    await new Promise((r) => setTimeout(r, 50));
    ws.send(JSON.stringify({ type: 'ping' }));
    const code = await closed;
    expect(code).toBe(4401);
  });

  it('only broadcasts events the connected role may read', async () => {
    const ws = await t.app.injectWS('/api/ws');
    const connected = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timed out waiting for ws.connected')), 5000);
      ws.on('message', (data) => {
        if ((JSON.parse(data.toString()) as { type: string }).type === 'ws.connected') {
          clearTimeout(timer);
          resolve();
        }
      });
    });
    await new Promise((r) => setTimeout(r, 50));
    ws.send(JSON.stringify({ type: 'auth', token: user.accessToken }));
    await connected;

    const received: string[] = [];
    ws.on('message', (data) => received.push(data.toString()));
    await new Promise((r) => setTimeout(r, 50));

    const base = { severity: 'info' as const, sourceId: 1 };
    t.bus.publish({ ...base, type: 'audit.recorded', sourceType: 'system-x', message: 'admin only' });
    t.bus.publish({ ...base, type: 'device.updated', sourceType: 'device', message: 'allowed event' });

    const deadline = Date.now() + 2000;
    while (!received.some((m) => m.includes('allowed event')) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(received.some((m) => m.includes('allowed event'))).toBe(true);
    expect(received.some((m) => m.includes('admin only'))).toBe(false);
    ws.close();
  });
});
